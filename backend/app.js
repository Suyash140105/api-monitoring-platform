import express from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { prisma as defaultPrisma } from "./prisma.js";
import { createEmailService } from "./emailService.js";
import { validateMonitorUrl } from "./ssrfProtection.js";
import { createRateLimiter } from "./rateLimiter.js";
import {
  MonitoringEngine,
  executeCheckWithRetry,
  resolveCheckConfig,
} from "./monitoringEngine.js";
import { AiIncidentAnalyst, getAiConfig } from "./aiService.js";
import { createAiIncidentRouter } from "./aiRoutes.js";
import {
  validateMonitorInput,
  validateRegisterInput,
  validateLoginInput,
  parsePositiveInt,
  resolveAllowedOrigins,
  parseTrustProxy,
} from "./securityUtils.js";

function formatMonitor(monitor) {
  const recentLogs = [...(monitor.checkLogs || [])].reverse();
  const history = recentLogs.map((log) => ({
    time: new Date(log.createdAt).toLocaleTimeString(),
    latency: log.latency ?? 0,
  }));

  const uptime = monitor.totalChecks > 0
    ? ((monitor.successChecks / monitor.totalChecks) * 100).toFixed(2)
    : (monitor.status === "Healthy" ? "100.00" : "0.00");

  return {
    id: monitor.id,
    userId: monitor.userId,
    name: monitor.name,
    url: monitor.url,
    interval: monitor.interval,
    isPaused: monitor.isPaused,
    status: monitor.status,
    responseTime: monitor.responseTime,
    statusCode: monitor.statusCode,
    lastChecked: monitor.lastChecked ? monitor.lastChecked.toISOString() : null,
    totalChecks: monitor.totalChecks,
    successChecks: monitor.successChecks,
    uptime,
    history,
  };
}

function formatIncident(incident) {
  return {
    id: incident.id,
    monitorId: incident.monitorId,
    monitorName: incident.monitor?.name || "Unknown",
    startedAt: incident.startedAt ? incident.startedAt.toISOString() : null,
    resolvedAt: incident.resolvedAt ? incident.resolvedAt.toISOString() : null,
    status: incident.status,
  };
}

function formatNotification(notification) {
  return {
    id: notification.id,
    userId: notification.userId,
    monitorId: notification.monitorId,
    incidentId: notification.incidentId,
    type: notification.type,
    title: notification.title,
    message: notification.message,
    isRead: notification.isRead,
    createdAt: notification.createdAt ? notification.createdAt.toISOString() : null,
  };
}

function parsePositiveIntConfig(val, fallback) {
  const parsed = parseInt(val, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Creates the configured Express application without starting the HTTP server
 * or background scheduler timer. Allows deterministic testing via Supertest.
 */
export function createApp({
  env = process.env,
  prisma = defaultPrisma,
  emailService,
  validateUrl = validateMonitorUrl,
  httpRequestFn,
  aiAnalyst: injectedAiAnalyst,
  monitoringEngine: injectedMonitoringEngine,
  isShuttingDown = () => false,
  rateLimits = {},
} = {}) {
  const resolvedEmailService = emailService || createEmailService(env);
  // Load and validate JWT secret (must be at least 32 bytes for HS256 security)
  const JWT_SECRET = env.JWT_SECRET;
  if (!JWT_SECRET || !JWT_SECRET.trim() || Buffer.byteLength(JWT_SECRET.trim(), "utf8") < 32) {
    throw new Error("JWT_SECRET environment variable is required and must be at least 32 bytes");
  }

  // Reverse proxy trust configuration
  const trustProxyResolution = parseTrustProxy(env.TRUST_PROXY);
  if (!trustProxyResolution.isValid) {
    throw new Error(trustProxyResolution.error);
  }

  // CORS configuration with environment-aware origin validation
  const originsResolution = resolveAllowedOrigins(env);
  if (!originsResolution.isValid) {
    throw new Error(originsResolution.error);
  }
  const allowedOrigins = originsResolution.origins;

  const app = express();

  // Disable technology disclosure header
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxyResolution.trustProxy);

  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow server-to-server or curl requests with no origin
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        const corsErr = new Error("CORS origin not allowed");
        corsErr.status = 403;
        return callback(corsErr, false);
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
    })
  );

  // Liveness probe: mounted before rate limiters so orchestrators never receive 429s.
  // Intentionally avoids DB queries so serverless Postgres (Neon) can scale to zero.
  app.get("/api/health", (request, response) => {
    if (isShuttingDown()) {
      return response.status(503).json({
        status: "shutting_down",
      });
    }
    response.json({
      status: "ok",
    });
  });

  // Readiness probe: mounted before rate limiters; verifies process is not draining and PostgreSQL responds.
  app.get("/api/ready", async (request, response) => {
    if (isShuttingDown()) {
      return response.status(503).json({
        status: "shutting_down",
        database: "unknown",
      });
    }

    try {
      if (typeof prisma?.$queryRaw !== "function") {
        throw new Error("Database readiness check unavailable");
      }
      await prisma.$queryRaw`SELECT 1`;
      return response.status(200).json({
        status: "ready",
        database: "connected",
      });
    } catch {
      return response.status(503).json({
        status: "unavailable",
        database: "disconnected",
      });
    }
  });

  // Track active HTTP request lifecycles and reject new non-probe requests during shutdown.
  const activeRequests = new Set();
  app.use((request, response, next) => {
    if (isShuttingDown()) {
      response.setHeader("Connection", "close");
      return response.status(503).json({
        error: "Server is shutting down",
      });
    }

    let settled = false;
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const markDone = () => {
      if (settled) return;
      settled = true;
      activeRequests.delete(donePromise);
      response.removeListener("finish", markDone);
      response.removeListener("close", markDone);
      resolveDone();
    };
    activeRequests.add(donePromise);
    response.once("finish", markDone);
    response.once("close", markDone);
    next();
  });

  const activeHandlers = new Set();
  function trackAsync(handler) {
    return (request, response, next) => {
      const p = Promise.resolve()
        .then(() => handler(request, response, next))
        .catch(next);
      activeHandlers.add(p);
      p.finally(() => {
        activeHandlers.delete(p);
      });
    };
  }

  async function waitForActiveRequests({ timeoutMs = 5000 } = {}) {
    const getPending = () => [
      ...Array.from(activeRequests),
      ...Array.from(activeHandlers),
    ];
    if (getPending().length === 0) {
      return { drained: true, remaining: 0 };
    }

    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });

    while (getPending().length > 0) {
      const outcome = await Promise.race([
        Promise.allSettled(getPending()).then(() => "settled"),
        timeoutPromise,
      ]);
      if (outcome === "timeout") {
        break;
      }
    }
    if (timer) clearTimeout(timer);

    const remaining = getPending().length;
    return { drained: remaining === 0, remaining };
  }

  // Payload size limit to prevent request body flooding
  app.use(express.json({ limit: "100kb" }));

  // Rate limiters
  const apiLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 300,
    message: "Too many requests, please try again later.",
    ...rateLimits.api,
  });

  const authLimiter = createRateLimiter({
    windowMs: 60 * 1000, // 1 minute
    max: 5,
    message: "Too many login attempts. Please try again after 1 minute.",
    ...rateLimits.auth,
  });

  const registerLimiter = createRateLimiter({
    windowMs: 60 * 1000, // 1 minute
    max: 10,
    message: "Too many registration attempts. Please try again later.",
    ...rateLimits.register,
  });

  const monitorWriteLimiter = createRateLimiter({
    windowMs: 60 * 1000, // 1 minute
    max: 30,
    message: "Too many monitor operations. Please try again later.",
    ...rateLimits.monitorWrite,
  });

  const aiAnalysisLimiter = createRateLimiter({
    windowMs: 60 * 1000, // 1 minute
    max: 10,
    message: "Too many AI analysis requests. Please try again later.",
    keyGenerator: (req) =>
      req.user?.id ? `user:${req.user.id}` : req.ip || req.socket?.remoteAddress || "unknown",
    ...rateLimits.aiAnalysis,
  });

  // Apply general API rate limiter to all /api/ endpoints (health/ready are already mounted above)
  app.use("/api/", apiLimiter);

  /**
   * Performs monitor health check with bounded retry policy, SSRF protection,
   * and accurate latency measurement.
   */
  async function checkMonitor(url, options = {}) {
    const checkConfig = resolveCheckConfig({
      env,
      timeoutMs: options.timeoutMs,
      retryDelayMs: options.retryDelayMs,
      totalBudgetMs: options.totalBudgetMs,
    });
    return executeCheckWithRetry(url, {
      ...checkConfig,
      ...(httpRequestFn ? { httpRequestFn } : {}),
      ...options,
    });
  }

  const aiAnalyst =
    injectedAiAnalyst ||
    new AiIncidentAnalyst({
      prisma,
      getConfig: () => getAiConfig(env),
    });

  // Monitoring Engine initialization (uses the same env-resolved timeout/retry config)
  const engineConcurrency = parsePositiveIntConfig(env.MAX_CONCURRENT_CHECKS, 5);
  const engineMaxQueue = parsePositiveIntConfig(env.MAX_QUEUE_SIZE, 100);
  const engineDbBatch = parsePositiveIntConfig(env.DB_BATCH_SIZE, 50);

  const monitoringEngine = injectedMonitoringEngine || new MonitoringEngine({
    concurrency: engineConcurrency,
    maxQueueSize: engineMaxQueue,
    dbBatchSize: engineDbBatch,
    checkIntervalMs: 10000,
    env,
    httpRequestFn,
    prisma,
    emailService: resolvedEmailService,
    aiService: aiAnalyst,
  });

  // Authentication Routes
  app.post("/api/auth/register", registerLimiter, trackAsync(async (request, response, next) => {
    try {
      const validation = validateRegisterInput(request.body);
      if (!validation.isValid) {
        return response.status(400).json({
          error: validation.error,
        });
      }

      const { name, email, password } = validation.data;

      const existingUser = await prisma.user.findUnique({
        where: { email },
      });

      if (existingUser) {
        return response.status(409).json({
          error: "Email already registered",
        });
      }

      const saltRounds = Number(env.BCRYPT_SALT_ROUNDS) || 10;
      const passwordHash = await bcrypt.hash(password, saltRounds);

      const user = await prisma.user.create({
        data: {
          name,
          email,
          passwordHash,
        },
      });

      response.status(201).json({
        message: "User registered successfully",
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          createdAt: user.createdAt.toISOString(),
        },
      });
    } catch (error) {
      next(error);
    }
  }));

  app.post("/api/auth/login", authLimiter, async (request, response, next) => {
    try {
      const validation = validateLoginInput(request.body);
      if (!validation.isValid) {
        return response.status(400).json({
          error: validation.error,
        });
      }

      const { email, password } = validation.data;

      const user = await prisma.user.findUnique({
        where: { email },
      });

      if (!user) {
        return response.status(401).json({
          error: "Invalid email or password",
        });
      }

      const isMatch = await bcrypt.compare(password, user.passwordHash);
      if (!isMatch) {
        return response.status(401).json({
          error: "Invalid email or password",
        });
      }

      const expiresIn = env.JWT_EXPIRES_IN || "7d";
      // Pin HMAC SHA-256 algorithm to prevent algorithm switching attacks
      const token = jwt.sign(
        { userId: user.id, email: user.email },
        JWT_SECRET,
        { expiresIn, algorithm: "HS256" }
      );

      response.json({
        message: "Login successful",
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          createdAt: user.createdAt.toISOString(),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // Authentication Middleware
  async function requireAuth(request, response, next) {
    try {
      const authHeader = request.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return response.status(401).json({
          error: "Authentication token required",
        });
      }

      const token = authHeader.split(" ")[1];
      if (!token) {
        return response.status(401).json({
          error: "Authentication token required",
        });
      }

      // Pin HMAC SHA-256 algorithm to reject "none" or asymmetric algorithms
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });

      if (!decoded || typeof decoded.userId !== "number") {
        return response.status(401).json({
          error: "Invalid or expired token",
        });
      }

      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, name: true, email: true },
      });

      if (!user) {
        return response.status(401).json({
          error: "User not found or invalid token",
        });
      }

      request.user = user;
      next();
    } catch {
      return response.status(401).json({
        error: "Invalid or expired token",
      });
    }
  }

  // Protected Monitor Routes
  app.post("/api/monitors", requireAuth, monitorWriteLimiter, trackAsync(async (request, response, next) => {
    try {
      const validation = validateMonitorInput(request.body);
      if (!validation.isValid) {
        return response.status(400).json({
          error: validation.error,
        });
      }

      const { name, url, interval } = validation.data;
      const userId = request.user.id;

      // Validate URL destination against SSRF
      const ssrfCheck = await validateUrl(url);
      if (!ssrfCheck.isValid) {
        return response.status(400).json({
          error: ssrfCheck.error,
        });
      }

      const result = await checkMonitor(url);
      const isHealthy = result.status === "Healthy";

      const monitor = await prisma.monitor.create({
        data: {
          userId,
          name,
          url,
          interval,
          isPaused: false,
          status: isHealthy ? "Healthy" : "Down",
          responseTime: result.responseTime,
          statusCode: result.statusCode,
          lastChecked: result.lastChecked ? new Date(result.lastChecked) : new Date(),
          totalChecks: 1,
          successChecks: isHealthy ? 1 : 0,
          checkLogs: {
            create: {
              latency: result.responseTime,
              statusCode: result.statusCode,
              status: isHealthy ? "Healthy" : "Down",
            },
          },
        },
        include: {
          checkLogs: {
            take: 20,
            orderBy: { createdAt: "desc" },
          },
        },
      });

      response.status(201).json(formatMonitor(monitor));
    } catch (error) {
      next(error);
    }
  }));

  app.delete("/api/monitors/:id", requireAuth, monitorWriteLimiter, trackAsync(async (request, response, next) => {
    try {
      const id = parsePositiveInt(request.params.id);
      if (!id) {
        return response.status(400).json({ error: "Invalid monitor ID" });
      }

      const existing = await prisma.monitor.findFirst({
        where: {
          id,
          userId: request.user.id,
        },
      });

      if (!existing) {
        return response.status(404).json({
          error: "Monitor not found",
        });
      }

      await prisma.monitor.delete({
        where: { id: existing.id },
      });

      response.json({
        message: "Monitor deleted successfully",
      });
    } catch (error) {
      next(error);
    }
  }));

  app.put("/api/monitors/:id", requireAuth, monitorWriteLimiter, trackAsync(async (request, response, next) => {
    try {
      const id = parsePositiveInt(request.params.id);
      if (!id) {
        return response.status(400).json({ error: "Invalid monitor ID" });
      }

      const existing = await prisma.monitor.findFirst({
        where: {
          id,
          userId: request.user.id,
        },
      });

      if (!existing) {
        return response.status(404).json({
          error: "Monitor not found",
        });
      }

      const validation = validateMonitorInput(request.body);
      if (!validation.isValid) {
        return response.status(400).json({
          error: validation.error,
        });
      }

      const { name, url, interval } = validation.data;

      // Validate URL destination against SSRF
      const ssrfCheck = await validateUrl(url);
      if (!ssrfCheck.isValid) {
        return response.status(400).json({
          error: ssrfCheck.error,
        });
      }

      const updated = await prisma.monitor.update({
        where: { id: existing.id },
        data: {
          name,
          url,
          interval,
        },
        include: {
          checkLogs: {
            take: 20,
            orderBy: { createdAt: "desc" },
          },
        },
      });

      response.json(formatMonitor(updated));
    } catch (error) {
      next(error);
    }
  }));

  app.patch("/api/monitors/:id/pause", requireAuth, monitorWriteLimiter, trackAsync(async (request, response, next) => {
    try {
      const id = parsePositiveInt(request.params.id);
      if (!id) {
        return response.status(400).json({ error: "Invalid monitor ID" });
      }

      const existing = await prisma.monitor.findFirst({
        where: {
          id,
          userId: request.user.id,
        },
      });

      if (!existing) {
        return response.status(404).json({
          error: "Monitor not found",
        });
      }

      const updated = await prisma.monitor.update({
        where: { id: existing.id },
        data: {
          isPaused: !existing.isPaused,
        },
        include: {
          checkLogs: {
            take: 20,
            orderBy: { createdAt: "desc" },
          },
        },
      });

      response.json(formatMonitor(updated));
    } catch (error) {
      next(error);
    }
  }));

  app.get("/api/monitors", requireAuth, async (request, response, next) => {
    try {
      const monitors = await prisma.monitor.findMany({
        where: { userId: request.user.id },
        orderBy: { id: "asc" },
        include: {
          checkLogs: {
            take: 20,
            orderBy: { createdAt: "desc" },
          },
        },
      });
      response.json(monitors.map(formatMonitor));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/incidents", requireAuth, async (request, response, next) => {
    try {
      const incidents = await prisma.incident.findMany({
        where: {
          monitor: {
            userId: request.user.id,
          },
        },
        orderBy: { startedAt: "desc" },
        include: {
          monitor: {
            select: { name: true },
          },
        },
      });
      response.json(incidents.map(formatIncident));
    } catch (error) {
      next(error);
    }
  });

  app.use(
    "/api/incidents",
    createAiIncidentRouter({
      requireAuth,
      aiAnalyst,
      analysisLimiter: aiAnalysisLimiter,
    })
  );

  app.get("/api/analytics", requireAuth, async (request, response, next) => {
    try {
      const userId = request.user.id;

      // Fetch user's monitors with recent checkLogs
      const monitors = await prisma.monitor.findMany({
        where: { userId },
        orderBy: { id: "asc" },
        include: {
          checkLogs: {
            orderBy: { createdAt: "desc" },
            take: 30,
          },
        },
      });

      const totalMonitors = monitors.length;
      let totalChecks = 0;
      let successChecks = 0;

      for (const m of monitors) {
        totalChecks += m.totalChecks;
        successChecks += m.successChecks;
      }

      const failedChecks = totalChecks - successChecks;

      // Overall uptime percentage across all checks
      const overallUptime =
        totalChecks > 0
          ? Number(((successChecks / totalChecks) * 100).toFixed(2))
          : (totalMonitors > 0 && monitors.every((m) => m.status === "Healthy") ? 100 : 0);

      // Global average response time from database CheckLog
      const avgResponseAgg = await prisma.checkLog.aggregate({
        where: {
          monitor: { userId },
          latency: { not: null },
        },
        _avg: {
          latency: true,
        },
      });

      const avgResponseTime = avgResponseAgg._avg.latency
        ? Math.round(avgResponseAgg._avg.latency)
        : 0;

      // Monitor performance list
      const monitorPerformance = monitors.map((m) => {
        const validLogs = m.checkLogs.filter(
          (l) => l.latency !== null && l.latency !== undefined
        );
        const monitorAvgLatency =
          validLogs.length > 0
            ? Math.round(
                validLogs.reduce((acc, curr) => acc + curr.latency, 0) /
                  validLogs.length
              )
            : (m.responseTime ?? 0);

        const monitorUptime =
          m.totalChecks > 0
            ? ((m.successChecks / m.totalChecks) * 100).toFixed(2)
            : (m.status === "Healthy" ? "100.00" : "0.00");

        return {
          id: m.id,
          name: m.name,
          url: m.url,
          status: m.status,
          isPaused: m.isPaused,
          uptime: monitorUptime,
          avgResponseTime: monitorAvgLatency,
          totalChecks: m.totalChecks,
          successChecks: m.successChecks,
          failedChecks: m.totalChecks - m.successChecks,
          lastChecked: m.lastChecked ? m.lastChecked.toISOString() : null,
        };
      });

      // Recent latency time series across user's monitors (limit 40)
      const recentLogs = await prisma.checkLog.findMany({
        where: {
          monitor: { userId },
        },
        orderBy: { createdAt: "desc" },
        take: 40,
        include: {
          monitor: {
            select: { name: true },
          },
        },
      });

      // Chronological order for chart display
      const latencySeries = recentLogs.reverse().map((log) => ({
        id: log.id,
        monitorId: log.monitorId,
        monitorName: log.monitor?.name || "Unknown",
        time: new Date(log.createdAt).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }),
        timestamp: log.createdAt.toISOString(),
        latency: log.latency,
        statusCode: log.statusCode,
        status: log.status,
      }));

      response.json({
        overview: {
          totalMonitors,
          overallUptime,
          totalChecks,
          successChecks,
          failedChecks,
          avgResponseTime,
        },
        latencySeries,
        monitorPerformance,
      });
    } catch (error) {
      next(error);
    }
  });

  // Notifications API
  app.get("/api/notifications", requireAuth, async (request, response, next) => {
    try {
      const notifications = await prisma.notification.findMany({
        where: { userId: request.user.id },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
      response.json(notifications.map(formatNotification));
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/notifications/read-all", requireAuth, async (request, response, next) => {
    try {
      await prisma.notification.updateMany({
        where: {
          userId: request.user.id,
          isRead: false,
        },
        data: {
          isRead: true,
        },
      });
      response.json({ message: "All notifications marked as read" });
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/notifications/:id/read", requireAuth, async (request, response, next) => {
    try {
      const id = parsePositiveInt(request.params.id);
      if (!id) {
        return response.status(400).json({ error: "Invalid notification ID" });
      }

      const notification = await prisma.notification.findFirst({
        where: {
          id,
          userId: request.user.id,
        },
      });

      if (!notification) {
        return response.status(404).json({ error: "Notification not found" });
      }

      const updated = await prisma.notification.update({
        where: { id: notification.id },
        data: { isRead: true },
      });

      response.json(formatNotification(updated));
    } catch (error) {
      next(error);
    }
  });

  // 404 Route Not Found Handler
  app.use((request, response) => {
    response.status(404).json({
      error: "Route not found",
    });
  });

  // Centralized Error Handling Middleware (Safe, non-disclosing)
  app.use((error, request, response, next) => {
    if (error.message === "CORS origin not allowed") {
      return response.status(403).json({
        error: "Not allowed by CORS",
      });
    }

    // Handle invalid JSON body syntax from express.json()
    if (error instanceof SyntaxError && error.status === 400 && "body" in error) {
      return response.status(400).json({
        error: "Invalid JSON payload",
      });
    }

    console.error("Unhandled error:", error.message || error);

    const statusCode =
      Number.isInteger(error.status) && error.status >= 400 && error.status < 600
        ? error.status
        : (Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 600
          ? error.statusCode
          : 500);

    // Never expose sensitive stack traces, DB credentials, or connection details
    const errorMessage =
      statusCode >= 500
        ? "Internal server error"
        : (typeof error.message === "string" && !error.message.includes("\n") && error.message.length < 200
          ? error.message
          : "An error occurred");

    response.status(statusCode).json({
      error: errorMessage,
    });
  });

  return {
    app,
    monitoringEngine,
    aiAnalyst,
    checkMonitor,
    waitForActiveRequests,
    limiters: {
      apiLimiter,
      authLimiter,
      registerLimiter,
      monitorWriteLimiter,
      aiAnalysisLimiter,
    },
  };
}
