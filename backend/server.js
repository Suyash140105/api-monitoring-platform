import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { prisma } from "./prisma.js";
import { sendOutageAlert, sendRecoveryAlert } from "./emailService.js";
import { validateMonitorUrl, safeHttpRequest } from "./ssrfProtection.js";
import { createRateLimiter } from "./rateLimiter.js";
import {
  validateMonitorInput,
  validateRegisterInput,
  validateLoginInput,
  parsePositiveInt,
  resolveAllowedOrigins,
  parseTrustProxy,
} from "./securityUtils.js";

// Explicitly load .env file if available without overwriting existing environment variables
if (typeof process.loadEnvFile === "function") {
  try {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    process.loadEnvFile(path.resolve(__dirname, ".env"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn("Warning: Could not load .env file:", error.message);
    }
  }
}

// Load and validate JWT secret (must be at least 32 bytes for HS256 security)
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || !JWT_SECRET.trim() || Buffer.byteLength(JWT_SECRET.trim(), "utf8") < 32) {
  console.error("FATAL: JWT_SECRET environment variable is required and must be at least 32 bytes");
  process.exit(1);
}

const app = express();

// Disable technology disclosure header
app.disable("x-powered-by");

// Reverse proxy trust configuration
const trustProxyResolution = parseTrustProxy(process.env.TRUST_PROXY);
if (!trustProxyResolution.isValid) {
  console.error(`FATAL: ${trustProxyResolution.error}`);
  process.exit(1);
}
app.set("trust proxy", trustProxyResolution.trustProxy);

// CORS configuration with environment-aware origin validation
const originsResolution = resolveAllowedOrigins(process.env);
if (!originsResolution.isValid) {
  console.error(`FATAL: ${originsResolution.error}`);
  process.exit(1);
}
const allowedOrigins = originsResolution.origins;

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

// Payload size limit to prevent request body flooding
app.use(express.json({ limit: "100kb" }));

// Rate limiters
const apiLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300,
  message: "Too many requests, please try again later.",
});

const authLimiter = createRateLimiter({
  windowMs: 60 * 1000, // 1 minute
  max: 5,
  message: "Too many login attempts. Please try again after 1 minute.",
});

const registerLimiter = createRateLimiter({
  windowMs: 60 * 1000, // 1 minute
  max: 10,
  message: "Too many registration attempts. Please try again later.",
});

const monitorWriteLimiter = createRateLimiter({
  windowMs: 60 * 1000, // 1 minute
  max: 30,
  message: "Too many monitor operations. Please try again later.",
});

// Apply general API rate limiter to all /api/ endpoints
app.use("/api/", apiLimiter);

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

/**
 * Performs monitor health check preventing SSRF, DNS rebinding, and redirect attacks.
 */
async function checkMonitor(url) {
  try {
    const result = await safeHttpRequest(url, { timeoutMs: 10000 });
    return result;
  } catch (error) {
    console.warn(`[MonitorCheck] Health check failed for ${url}:`, error.message);
    return {
      status: "Down",
      responseTime: null,
      statusCode: null,
      lastChecked: new Date().toISOString(),
    };
  }
}

async function checkAllMonitors() {
  const monitors = await prisma.monitor.findMany({
    where: { isPaused: false },
    include: {
      user: {
        select: { id: true, email: true, name: true },
      },
    },
  });

  const now = Date.now();

  for (const monitor of monitors) {
    const intervalMinutes = Number(monitor.interval) || 1;
    const intervalMs = intervalMinutes * 60 * 1000;
    const lastCheckedMs = monitor.lastChecked
      ? new Date(monitor.lastChecked).getTime()
      : 0;

    if (monitor.lastChecked && now - lastCheckedMs < intervalMs) {
      continue;
    }

    const result = await checkMonitor(monitor.url);

    const previousStatus = monitor.status;
    const currentStatus = result.status;
    console.log(
      "STATUS CHECK:",
      monitor.name,
      "Previous:",
      previousStatus,
      "Current:",
      currentStatus
    );

    if (previousStatus === "Healthy" && currentStatus === "Down") {
      const existingOpenIncident = await prisma.incident.findFirst({
        where: {
          monitorId: monitor.id,
          status: "Open",
        },
      });

      if (!existingOpenIncident) {
        console.log(`Incident started: ${monitor.name}`);
        const newIncident = await prisma.incident.create({
          data: {
            monitorId: monitor.id,
            startedAt: new Date(),
            status: "Open",
          },
        });

        await prisma.notification.create({
          data: {
            userId: monitor.userId,
            monitorId: monitor.id,
            incidentId: newIncident.id,
            type: "INCIDENT_OPENED",
            title: "Monitor Down",
            message: `${monitor.name} is down.`,
          },
        });

        // Trigger outage email asynchronously (safe, non-blocking)
        if (monitor.user?.email) {
          sendOutageAlert({
            to: monitor.user.email,
            monitorName: monitor.name,
            monitorUrl: monitor.url,
            startedAt: newIncident.startedAt,
          }).catch((err) =>
            console.error("[EmailService] Error dispatching outage alert:", err)
          );
        }
      }
    }

    if (previousStatus === "Down" && currentStatus === "Healthy") {
      console.log(`Incident resolved: ${monitor.name}`);

      const openIncident = await prisma.incident.findFirst({
        where: {
          monitorId: monitor.id,
          status: "Open",
        },
        orderBy: { startedAt: "desc" },
      });

      if (openIncident) {
        const resolvedIncident = await prisma.incident.update({
          where: { id: openIncident.id },
          data: {
            resolvedAt: new Date(),
            status: "Resolved",
          },
        });

        await prisma.notification.create({
          data: {
            userId: monitor.userId,
            monitorId: monitor.id,
            incidentId: openIncident.id,
            type: "INCIDENT_RESOLVED",
            title: "Monitor Recovered",
            message: `${monitor.name} has recovered.`,
          },
        });

        // Trigger recovery email asynchronously (safe, non-blocking)
        if (monitor.user?.email) {
          sendRecoveryAlert({
            to: monitor.user.email,
            monitorName: monitor.name,
            monitorUrl: monitor.url,
            startedAt: openIncident.startedAt,
            resolvedAt: resolvedIncident.resolvedAt,
          }).catch((err) =>
            console.error("[EmailService] Error dispatching recovery alert:", err)
          );
        }
      }
    }

    const isHealthy = currentStatus === "Healthy";
    await prisma.monitor.update({
      where: { id: monitor.id },
      data: {
        status: isHealthy ? "Healthy" : "Down",
        responseTime: result.responseTime,
        statusCode: result.statusCode,
        lastChecked: result.lastChecked ? new Date(result.lastChecked) : new Date(),
        totalChecks: { increment: 1 },
        successChecks: isHealthy ? { increment: 1 } : undefined,
        checkLogs: {
          create: {
            latency: result.responseTime,
            statusCode: result.statusCode,
            status: isHealthy ? "Healthy" : "Down",
          },
        },
      },
    });
  }

  console.log("All monitors checked");
}

// Authentication Routes
app.post("/api/auth/register", registerLimiter, async (request, response, next) => {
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

    const saltRounds = Number(process.env.BCRYPT_SALT_ROUNDS) || 10;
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
});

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

    const expiresIn = process.env.JWT_EXPIRES_IN || "7d";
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
app.post("/api/monitors", requireAuth, monitorWriteLimiter, async (request, response, next) => {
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
    const ssrfCheck = await validateMonitorUrl(url);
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
});

app.delete("/api/monitors/:id", requireAuth, monitorWriteLimiter, async (request, response, next) => {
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
});

app.put("/api/monitors/:id", requireAuth, monitorWriteLimiter, async (request, response, next) => {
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
    const ssrfCheck = await validateMonitorUrl(url);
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
});

app.patch("/api/monitors/:id/pause", requireAuth, async (request, response, next) => {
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
});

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

app.get("/api/health", (request, response) => {
  response.json({
    status: "ok",
  });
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

const PORT = process.env.PORT || 3000;
export const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

let isChecking = false;
export const monitorInterval = setInterval(async () => {
  if (isChecking) return;
  isChecking = true;
  try {
    await checkAllMonitors();
  } catch (error) {
    console.error("Error in background monitoring loop:", error.message || error);
  } finally {
    isChecking = false;
  }
}, 10000);

export { app };
