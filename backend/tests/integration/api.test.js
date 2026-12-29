import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import { AiIncidentAnalyst } from "../../aiService.js";
import { createMockPrisma } from "../helpers/mockPrisma.js";

const TEST_JWT_SECRET = "pulsemonitor_vitest_jwt_secret_key_at_least_32_bytes";

const VALID_AI_RESPONSE = {
  classification: "HTTP_5XX",
  severity: "HIGH",
  summary: "Service returned HTTP 503.",
  probableCause: "Hypothesis: upstream outage.",
  recommendations: ["Inspect server logs"],
  confidence: 0.8,
};

function setupTestContext({
  envOverrides = {},
  isShuttingDown = () => false,
  aiProviderFn = async () => VALID_AI_RESPONSE,
  aiApiKey = "mock-gemini-key",
  validateUrl,
  httpRequestFn,
  rateLimits = {},
} = {}) {
  const prisma = createMockPrisma();
  const aiAnalyst = new AiIncidentAnalyst({
    prisma,
    providerFn: aiApiKey ? aiProviderFn : null,
    getConfig: () => ({
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: aiApiKey,
      timeoutMs: 1000,
    }),
  });

  const defaultValidateUrl = vi.fn(async (url) => {
    const parsed = new URL(url);
    if (["localhost", "127.0.0.1", "169.254.169.254"].includes(parsed.hostname)) {
      return { isValid: false, error: `Invalid URL: Destination Forbidden hostname: ${parsed.hostname}` };
    }
    return { isValid: true, parsedUrl: parsed };
  });

  const defaultHttpRequest = vi.fn(async () => ({
    status: "Healthy",
    statusCode: 200,
    responseTime: 42,
    lastChecked: new Date().toISOString(),
  }));

  const env = {
    NODE_ENV: "test",
    JWT_SECRET: TEST_JWT_SECRET,
    JWT_EXPIRES_IN: "7d",
    BCRYPT_SALT_ROUNDS: "4",
    ALLOWED_ORIGINS: "https://pulsemonitor.vercel.app",
    TRUST_PROXY: "0",
    ...envOverrides,
  };

  const ctx = createApp({
    env,
    prisma,
    aiAnalyst,
    validateUrl: validateUrl || defaultValidateUrl,
    httpRequestFn: httpRequestFn || defaultHttpRequest,
    emailService: {
      sendOutageAlert: vi.fn().mockResolvedValue({ success: true }),
      sendRecoveryAlert: vi.fn().mockResolvedValue({ success: true }),
    },
    isShuttingDown,
    rateLimits,
  });

  return {
    ...ctx,
    prisma,
    validateUrl: validateUrl || defaultValidateUrl,
    httpRequestFn: httpRequestFn || defaultHttpRequest,
  };
}

async function registerAndLogin(app, { name = "User", email = "user@example.com", password = "StrongPassword123!" } = {}) {
  const reg = await request(app).post("/api/auth/register").send({ name, email, password });
  const login = await request(app).post("/api/auth/login").send({ email, password });
  return { user: reg.body.user, token: login.body.token };
}

describe("PulseMonitor API Integration (Supertest)", () => {
  describe("createApp startup configuration validation", () => {
    it("throws on missing/short JWT_SECRET, TRUST_PROXY=true, or missing prod ALLOWED_ORIGINS", () => {
      expect(() => createApp({ env: { JWT_SECRET: "short" } })).toThrow(/JWT_SECRET/);
      expect(() =>
        createApp({ env: { JWT_SECRET: TEST_JWT_SECRET, TRUST_PROXY: "true" } })
      ).toThrow(/trust proxy/i);
      expect(() =>
        createApp({ env: { NODE_ENV: "production", JWT_SECRET: TEST_JWT_SECRET } })
      ).toThrow(/ALLOWED_ORIGINS/);
    });
  });

  describe("Authentication & JWT enforcement", () => {
    let ctx;
    beforeEach(() => {
      ctx = setupTestContext();
    });

    it("registers, blocks duplicates, logs in, and never exposes passwordHash", async () => {
      const reg = await request(ctx.app)
        .post("/api/auth/register")
        .send({ name: "Alice", email: "Alice@Example.com", password: "StrongPassword123!" });
      expect(reg.status).toBe(201);
      expect(reg.body.user.email).toBe("alice@example.com");
      expect(reg.body.user.passwordHash).toBeUndefined();

      const dup = await request(ctx.app)
        .post("/api/auth/register")
        .send({ name: "Alice 2", email: "alice@example.com", password: "StrongPassword123!" });
      expect(dup.status).toBe(409);

      const badUser = await request(ctx.app)
        .post("/api/auth/login")
        .send({ email: "ghost@example.com", password: "StrongPassword123!" });
      expect(badUser.status).toBe(401);
      expect(badUser.body.error).toBe("Invalid email or password");

      const badPass = await request(ctx.app)
        .post("/api/auth/login")
        .send({ email: "alice@example.com", password: "WrongPassword!" });
      expect(badPass.status).toBe(401);
      expect(badPass.body.error).toBe("Invalid email or password");

      const ok = await request(ctx.app)
        .post("/api/auth/login")
        .send({ email: "alice@example.com", password: "StrongPassword123!" });
      expect(ok.status).toBe(200);
      expect(ok.body.token).toBeTruthy();
      expect(ok.body.user.passwordHash).toBeUndefined();
      const decoded = jwt.verify(ok.body.token, TEST_JWT_SECRET, { algorithms: ["HS256"] });
      expect(decoded.userId).toBe(reg.body.user.id);
    });

    it("rejects missing, malformed, wrong-secret, alg:none, expired, and orphaned-user JWTs", async () => {
      const wrongSecret = jwt.sign({ userId: 1 }, "wrong_secret_key_that_is_at_least_32_bytes_long", {
        algorithm: "HS256",
      });
      const noneToken =
        "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJ1c2VySWQiOjF9.";
      const expired = jwt.sign({ userId: 1 }, TEST_JWT_SECRET, {
        algorithm: "HS256",
        expiresIn: "-10s",
      });
      const missingUser = jwt.sign({ userId: 99999 }, TEST_JWT_SECRET, {
        algorithm: "HS256",
      });

      const noAuth = await request(ctx.app).get("/api/monitors");
      expect(noAuth.status).toBe(401);

      for (const token of ["not-a-jwt", wrongSecret, noneToken, expired, missingUser]) {
        const res = await request(ctx.app)
          .get("/api/monitors")
          .set("Authorization", `Bearer ${token}`);
        expect(res.status).toBe(401);
      }
    });

    it("throttles excessive login attempts with 429 and Retry-After header", async () => {
      let lastRes = null;
      for (let i = 0; i < 6; i++) {
        lastRes = await request(ctx.app)
          .post("/api/auth/login")
          .send({ email: "ratelimit@example.com", password: "wrong" });
      }
      expect(lastRes.status).toBe(429);
      expect(lastRes.headers["retry-after"]).toBeTruthy();
      expect(lastRes.body.error).toContain("Too many");
    });
  });

  describe("Monitor CRUD, SSRF rejection, cross-user isolation & pause rate limit", () => {
    it("supports full CRUD lifecycle and blocks cross-user mutations", async () => {
      const ctx = setupTestContext();
      const u1 = await registerAndLogin(ctx.app, { email: "u1@example.com" });
      const u2 = await registerAndLogin(ctx.app, { email: "u2@example.com" });

      const empty = await request(ctx.app)
        .get("/api/monitors")
        .set("Authorization", `Bearer ${u1.token}`);
      expect(empty.status).toBe(200);
      expect(empty.body).toEqual([]);

      // Validation & SSRF rejections
      expect(
        (
          await request(ctx.app)
            .post("/api/monitors")
            .set("Authorization", `Bearer ${u1.token}`)
            .send({ url: "https://api.example.com", interval: 5 })
        ).status
      ).toBe(400);

      expect(
        (
          await request(ctx.app)
            .post("/api/monitors")
            .set("Authorization", `Bearer ${u1.token}`)
            .send({ name: "Bad Interval", url: "https://api.example.com", interval: 3 })
        ).status
      ).toBe(400);

      const ssrf = await request(ctx.app)
        .post("/api/monitors")
        .set("Authorization", `Bearer ${u1.token}`)
        .send({ name: "Internal", url: "http://127.0.0.1:5432", interval: 5 });
      expect(ssrf.status).toBe(400);
      expect(ssrf.body.error).toMatch(/Forbidden/i);

      // Create valid monitor
      const created = await request(ctx.app)
        .post("/api/monitors")
        .set("Authorization", `Bearer ${u1.token}`)
        .send({ name: "Prod API", url: "https://api.example.com/health", interval: 5 });
      expect(created.status).toBe(201);
      expect(created.body.status).toBe("Healthy");
      expect(created.body.totalChecks).toBe(1);
      expect(created.body.uptime).toBe("100.00");
      expect(created.body.history).toHaveLength(1);

      const monId = created.body.id;

      // Cross-user isolation
      const u2List = await request(ctx.app)
        .get("/api/monitors")
        .set("Authorization", `Bearer ${u2.token}`);
      expect(u2List.body).toEqual([]);

      expect(
        (
          await request(ctx.app)
            .put(`/api/monitors/${monId}`)
            .set("Authorization", `Bearer ${u2.token}`)
            .send({ name: "Hack", url: "https://api.example.com", interval: 1 })
        ).status
      ).toBe(404);
      expect(
        (
          await request(ctx.app)
            .patch(`/api/monitors/${monId}/pause`)
            .set("Authorization", `Bearer ${u2.token}`)
        ).status
      ).toBe(404);
      expect(
        (
          await request(ctx.app)
            .delete(`/api/monitors/${monId}`)
            .set("Authorization", `Bearer ${u2.token}`)
        ).status
      ).toBe(404);

      // Update
      const updated = await request(ctx.app)
        .put(`/api/monitors/${monId}`)
        .set("Authorization", `Bearer ${u1.token}`)
        .send({ name: "Gateway API", url: "https://api.example.com/v2", interval: 15 });
      expect(updated.status).toBe(200);
      expect(updated.body.name).toBe("Gateway API");
      expect(updated.body.interval).toBe(15);

      // Pause & resume
      const paused = await request(ctx.app)
        .patch(`/api/monitors/${monId}/pause`)
        .set("Authorization", `Bearer ${u1.token}`);
      expect(paused.status).toBe(200);
      expect(paused.body.isPaused).toBe(true);

      const resumed = await request(ctx.app)
        .patch(`/api/monitors/${monId}/pause`)
        .set("Authorization", `Bearer ${u1.token}`);
      expect(resumed.status).toBe(200);
      expect(resumed.body.isPaused).toBe(false);

      // Invalid IDs & delete
      expect(
        (
          await request(ctx.app)
            .patch("/api/monitors/bad-id/pause")
            .set("Authorization", `Bearer ${u1.token}`)
        ).status
      ).toBe(400);
      expect(
        (
          await request(ctx.app)
            .delete(`/api/monitors/${monId}`)
            .set("Authorization", `Bearer ${u1.token}`)
        ).status
      ).toBe(200);
      expect(
        (
          await request(ctx.app)
            .get("/api/monitors")
            .set("Authorization", `Bearer ${u1.token}`)
        ).body
      ).toEqual([]);
    });

    it("enforces monitorWriteLimiter on PATCH /api/monitors/:id/pause", async () => {
      const ctx = setupTestContext({
        rateLimits: { monitorWrite: { max: 2, windowMs: 60_000 } },
      });
      const u1 = await registerAndLogin(ctx.app, { email: "pauselimit@example.com" });
      const created = await request(ctx.app)
        .post("/api/monitors")
        .set("Authorization", `Bearer ${u1.token}`)
        .send({ name: "API", url: "https://api.example.com", interval: 5 });
      expect(created.status).toBe(201); // write #1

      const pause1 = await request(ctx.app)
        .patch(`/api/monitors/${created.body.id}/pause`)
        .set("Authorization", `Bearer ${u1.token}`);
      expect(pause1.status).toBe(200); // write #2

      const pause2 = await request(ctx.app)
        .patch(`/api/monitors/${created.body.id}/pause`)
        .set("Authorization", `Bearer ${u1.token}`);
      expect(pause2.status).toBe(429);
      expect(pause2.body.error).toContain("Too many monitor operations");
    });
  });

  describe("Incidents, AI Analyst routes, Analytics & Notifications", () => {
    it("isolates incidents, analytics, and notifications across users", async () => {
      const ctx = setupTestContext();
      const u1 = await registerAndLogin(ctx.app, { email: "data1@example.com" });
      const u2 = await registerAndLogin(ctx.app, { email: "data2@example.com" });
      const uZero = await registerAndLogin(ctx.app, { email: "zero@example.com" });

      const m1 = (
        await request(ctx.app)
          .post("/api/monitors")
          .set("Authorization", `Bearer ${u1.token}`)
          .send({ name: "Service A", url: "https://a.example.com", interval: 5 })
      ).body;
      const m2 = (
        await request(ctx.app)
          .post("/api/monitors")
          .set("Authorization", `Bearer ${u2.token}`)
          .send({ name: "Service B", url: "https://b.example.com", interval: 5 })
      ).body;

      const inc1 = await ctx.prisma.incident.create({
        data: { monitorId: m1.id, status: "Open", startedAt: new Date(Date.now() - 60_000) },
      });
      await ctx.prisma.incident.create({
        data: {
          monitorId: m1.id,
          status: "Resolved",
          startedAt: new Date(Date.now() - 180_000),
          resolvedAt: new Date(Date.now() - 120_000),
        },
      });
      const inc2 = await ctx.prisma.incident.create({
        data: { monitorId: m2.id, status: "Open", startedAt: new Date() },
      });

      // Incidents auth & ordering
      expect((await request(ctx.app).get("/api/incidents")).status).toBe(401);
      const u1Inc = await request(ctx.app)
        .get("/api/incidents")
        .set("Authorization", `Bearer ${u1.token}`);
      expect(u1Inc.status).toBe(200);
      expect(u1Inc.body).toHaveLength(2);
      expect(u1Inc.body[0].monitorName).toBe("Service A");
      expect(u1Inc.body[0].status).toBe("Open");

      const u2Inc = await request(ctx.app)
        .get("/api/incidents")
        .set("Authorization", `Bearer ${u2.token}`);
      expect(u2Inc.body).toHaveLength(1);
      expect(u2Inc.body[0].id).toBe(inc2.id);

      // AI Analysis endpoints
      expect(
        (
          await request(ctx.app)
            .get(`/api/incidents/${inc1.id}/analysis`)
            .set("Authorization", `Bearer ${u1.token}`)
        ).status
      ).toBe(404);
      expect(
        (
          await request(ctx.app)
            .post(`/api/incidents/${inc1.id}/analysis`)
            .set("Authorization", `Bearer ${u2.token}`)
        ).status
      ).toBe(404);
      expect(
        (
          await request(ctx.app)
            .post("/api/incidents/bad/analysis")
            .set("Authorization", `Bearer ${u1.token}`)
        ).status
      ).toBe(400);

      const aiCreate = await request(ctx.app)
        .post(`/api/incidents/${inc1.id}/analysis`)
        .set("Authorization", `Bearer ${u1.token}`);
      expect(aiCreate.status).toBe(201);
      expect(aiCreate.body.classification).toBe("HTTP_5XX");

      const aiCached = await request(ctx.app)
        .post(`/api/incidents/${inc1.id}/analysis`)
        .set("Authorization", `Bearer ${u1.token}`);
      expect(aiCached.status).toBe(200);

      const aiRegen = await request(ctx.app)
        .post(`/api/incidents/${inc1.id}/analysis/regenerate`)
        .set("Authorization", `Bearer ${u1.token}`);
      expect(aiRegen.status).toBe(200);

      // Analytics (zero monitors vs populated with null latency)
      const zeroAnalytics = await request(ctx.app)
        .get("/api/analytics")
        .set("Authorization", `Bearer ${uZero.token}`);
      expect(zeroAnalytics.status).toBe(200);
      expect(zeroAnalytics.body.overview).toEqual({
        totalMonitors: 0,
        overallUptime: 0,
        totalChecks: 0,
        successChecks: 0,
        failedChecks: 0,
        avgResponseTime: 0,
      });

      await ctx.prisma.checkLog.createMany({
        data: [
          { monitorId: m1.id, latency: 100, statusCode: 200, status: "Healthy" },
          { monitorId: m1.id, latency: 200, statusCode: 200, status: "Healthy" },
          { monitorId: m1.id, latency: null, statusCode: 500, status: "Down" },
        ],
      });
      await ctx.prisma.monitor.update({
        where: { id: m1.id },
        data: { totalChecks: 10, successChecks: 8 },
      });

      const u1Analytics = await request(ctx.app)
        .get("/api/analytics")
        .set("Authorization", `Bearer ${u1.token}`);
      expect(u1Analytics.status).toBe(200);
      expect(u1Analytics.body.overview.overallUptime).toBe(80);
      expect(u1Analytics.body.overview.failedChecks).toBe(2);
      // Average of initial 42 + 100 + 200 = 342/3 = 114 (excludes null latency)
      expect(u1Analytics.body.overview.avgResponseTime).toBe(114);
      expect(u1Analytics.body.monitorPerformance).toHaveLength(1);
      expect(u1Analytics.body.latencySeries.every((l) => l.monitorName === "Service A")).toBe(true);

      // Notifications
      const n1 = await ctx.prisma.notification.create({
        data: {
          userId: u1.user.id,
          monitorId: m1.id,
          incidentId: inc1.id,
          type: "INCIDENT_OPENED",
          title: "Down",
          message: "Service A down",
          isRead: false,
        },
      });
      await ctx.prisma.notification.create({
        data: {
          userId: u1.user.id,
          monitorId: m1.id,
          type: "INCIDENT_RESOLVED",
          title: "Up",
          message: "Service A up",
          isRead: false,
        },
      });
      await ctx.prisma.notification.create({
        data: {
          userId: u2.user.id,
          monitorId: m2.id,
          type: "INCIDENT_OPENED",
          title: "Down",
          message: "Service B down",
          isRead: false,
        },
      });

      expect(
        (
          await request(ctx.app)
            .patch(`/api/notifications/${n1.id}/read`)
            .set("Authorization", `Bearer ${u2.token}`)
        ).status
      ).toBe(404);
      expect(
        (
          await request(ctx.app)
            .patch(`/api/notifications/${n1.id}/read`)
            .set("Authorization", `Bearer ${u1.token}`)
        ).body.isRead
      ).toBe(true);

      const readAll = await request(ctx.app)
        .patch("/api/notifications/read-all")
        .set("Authorization", `Bearer ${u1.token}`);
      expect(readAll.status).toBe(200);

      const u1Notifs = await request(ctx.app)
        .get("/api/notifications")
        .set("Authorization", `Bearer ${u1.token}`);
      expect(u1Notifs.body.every((n) => n.isRead === true)).toBe(true);

      const u2Notifs = await request(ctx.app)
        .get("/api/notifications")
        .set("Authorization", `Bearer ${u2.token}`);
      expect(u2Notifs.body[0].isRead).toBe(false);
    });
  });

  describe("Health, Readiness, CORS & Error Handling", () => {
    it("reports liveness (/api/health) and readiness (/api/ready) across healthy, DB-down, and shutting-down states", async () => {
      let shuttingDown = false;
      const ctx = setupTestContext({ isShuttingDown: () => shuttingDown });

      const health = await request(ctx.app).get("/api/health");
      expect(health.status).toBe(200);
      expect(health.body).toEqual({ status: "ok" });
      expect(health.headers["x-powered-by"]).toBeUndefined();

      const readyOk = await request(ctx.app).get("/api/ready");
      expect(readyOk.status).toBe(200);
      expect(readyOk.body).toEqual({ status: "ready", database: "connected" });

      ctx.prisma.__state.healthyDb = false;
      const readyDbDown = await request(ctx.app).get("/api/ready");
      expect(readyDbDown.status).toBe(503);
      expect(readyDbDown.body).toEqual({ status: "unavailable", database: "disconnected" });

      shuttingDown = true;
      const healthDrain = await request(ctx.app).get("/api/health");
      expect(healthDrain.status).toBe(503);
      expect(healthDrain.body).toEqual({ status: "shutting_down" });

      const readyDrain = await request(ctx.app).get("/api/ready");
      expect(readyDrain.status).toBe(503);
      expect(readyDrain.body).toEqual({ status: "shutting_down", database: "unknown" });

      const apiDrain = await request(ctx.app).get("/api/monitors");
      expect(apiDrain.status).toBe(503);
      expect(apiDrain.headers.connection).toBe("close");
      expect(apiDrain.body.error).toBe("Server is shutting down");
    });

    it("exempts /api/health and /api/ready from apiLimiter even after quota exhaustion", async () => {
      const ctx = setupTestContext({
        rateLimits: { api: { max: 2, windowMs: 60_000 } },
      });

      expect((await request(ctx.app).get("/api/nonexistent")).status).toBe(404);
      expect((await request(ctx.app).get("/api/nonexistent")).status).toBe(404);
      expect((await request(ctx.app).get("/api/nonexistent")).status).toBe(429);

      expect((await request(ctx.app).get("/api/health")).status).toBe(200);
      expect((await request(ctx.app).get("/api/ready")).status).toBe(200);
    });

    it("uses injected env for default Gemini configuration instead of global process.env", async () => {
      vi.stubEnv("GEMINI_API_KEY", "global-host-key-should-not-leak");
      try {
        const prisma = createMockPrisma();
        const ctx = createApp({
          env: {
            NODE_ENV: "test",
            JWT_SECRET: TEST_JWT_SECRET,
            BCRYPT_SALT_ROUNDS: "4",
            ALLOWED_ORIGINS: "https://pulsemonitor.vercel.app",
            GEMINI_API_KEY: "",
          },
          prisma,
          validateUrl: async (url) => ({ isValid: true, parsedUrl: new URL(url) }),
          httpRequestFn: async () => ({
            status: "Healthy",
            statusCode: 200,
            responseTime: 10,
            lastChecked: new Date().toISOString(),
          }),
        });
        const u1 = await registerAndLogin(ctx.app, { email: "envai@example.com" });
        const mon = (
          await request(ctx.app)
            .post("/api/monitors")
            .set("Authorization", `Bearer ${u1.token}`)
            .send({ name: "API", url: "https://api.example.com", interval: 5 })
        ).body;
        const inc = await prisma.incident.create({
          data: { monitorId: mon.id, status: "Open" },
        });
        const res = await request(ctx.app)
          .post(`/api/incidents/${inc.id}/analysis`)
          .set("Authorization", `Bearer ${u1.token}`);
        expect(res.status).toBe(503);
        expect(res.body.code).toBe("AI_NOT_CONFIGURED");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("waits for in-flight async route handlers via waitForActiveRequests", async () => {
      let releaseProbe;
      const probeGate = new Promise((resolve) => {
        releaseProbe = resolve;
      });
      let resolveProbeStarted;
      const probeStarted = new Promise((resolve) => {
        resolveProbeStarted = resolve;
      });

      const ctx = setupTestContext({
        httpRequestFn: async () => {
          resolveProbeStarted();
          await probeGate;
          return {
            status: "Healthy",
            statusCode: 200,
            responseTime: 20,
            lastChecked: new Date().toISOString(),
          };
        },
      });
      const u1 = await registerAndLogin(ctx.app, { email: "drain@example.com" });

      const inFlightReq = request(ctx.app)
        .post("/api/monitors")
        .set("Authorization", `Bearer ${u1.token}`)
        .send({ name: "Slow Create", url: "https://api.example.com", interval: 5 })
        .then((r) => r);

      await probeStarted;
      let drainResolved = false;
      const drainPromise = ctx.waitForActiveRequests({ timeoutMs: 2000 }).then((r) => {
        drainResolved = true;
        return r;
      });

      // Verify drain waits while handler is still running
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(drainResolved).toBe(false);

      releaseProbe();
      const [reqRes, drainRes] = await Promise.all([inFlightReq, drainPromise]);
      expect(reqRes.status).toBe(201);
      expect(drainRes.drained).toBe(true);
    });

    it("enforces CORS allowlist, maps malformed JSON to 400, and returns safe 404", async () => {
      const ctx = setupTestContext();

      const allowed = await request(ctx.app)
        .get("/api/health")
        .set("Origin", "https://pulsemonitor.vercel.app");
      expect(allowed.status).toBe(200);
      expect(allowed.headers["access-control-allow-origin"]).toBe("https://pulsemonitor.vercel.app");

      const blocked = await request(ctx.app)
        .get("/api/health")
        .set("Origin", "https://evil.example.com");
      expect(blocked.status).toBe(403);
      expect(blocked.body.error).toBe("Not allowed by CORS");

      const badJson = await request(ctx.app)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send('{"name": "broken');
      expect(badJson.status).toBe(400);
      expect(badJson.body.error).toBe("Invalid JSON payload");

      const notFound = await request(ctx.app).get("/api/does-not-exist");
      expect(notFound.status).toBe(404);
      expect(notFound.body.error).toBe("Route not found");
    });

    it("returns 503 on AI analysis endpoints when provider is not configured", async () => {
      const ctx = setupTestContext({ aiApiKey: null });
      const u1 = await registerAndLogin(ctx.app, { email: "noai@example.com" });
      const mon = (
        await request(ctx.app)
          .post("/api/monitors")
          .set("Authorization", `Bearer ${u1.token}`)
          .send({ name: "API", url: "https://api.example.com", interval: 5 })
      ).body;
      const inc = await ctx.prisma.incident.create({
        data: { monitorId: mon.id, status: "Open" },
      });

      const res = await request(ctx.app)
        .post(`/api/incidents/${inc.id}/analysis`)
        .set("Authorization", `Bearer ${u1.token}`);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe("AI_NOT_CONFIGURED");
    });
  });
});
