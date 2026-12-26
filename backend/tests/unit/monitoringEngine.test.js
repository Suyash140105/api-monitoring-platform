import http from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  MonitoringEngine,
  executeCheckWithRetry,
  isTransientError,
  resolveCheckConfig,
  shouldCheckMonitor,
} from "../../monitoringEngine.js";
import { createMockPrisma } from "../helpers/mockPrisma.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("monitoringEngine", () => {
  describe("isTransientError", () => {
    it("classifies network and timeout failures as transient", () => {
      for (const code of [
        "ECONNREFUSED",
        "ECONNRESET",
        "ETIMEDOUT",
        "ENOTFOUND",
        "EPIPE",
        "EAI_AGAIN",
        "UND_ERR_SOCKET",
        "UND_ERR_CONNECT_TIMEOUT",
      ]) {
        expect(isTransientError({ code }), code).toBe(true);
      }
      expect(isTransientError(new Error("Request timed out after 5000ms"))).toBe(true);
      expect(isTransientError({ cause: { code: "ECONNRESET" } })).toBe(true);
    });

    it("never classifies SSRF, protocol, HTTP, abort, or shutdown errors as transient", () => {
      expect(isTransientError(new Error("Forbidden: loopback blocked"))).toBe(false);
      expect(isTransientError(new Error("private IP"))).toBe(false);
      expect(isTransientError(new Error("Invalid URL"))).toBe(false);
      expect(isTransientError(new Error("HTTP 500 Internal Server Error"))).toBe(false);
      const abortErr = new Error("The operation was aborted");
      abortErr.name = "AbortError";
      expect(isTransientError(abortErr)).toBe(false);
      expect(isTransientError(new Error("Monitoring engine stopped"))).toBe(false);
      expect(isTransientError(null)).toBe(false);
    });
  });

  describe("resolveCheckConfig", () => {
    it("applies MONITOR_TIMEOUT_MS and MONITOR_RETRY_DELAY_MS from env with safe bounds", () => {
      expect(resolveCheckConfig({ env: {} })).toEqual({
        totalBudgetMs: 15000,
        attemptTimeoutMs: 7000,
        retryDelayMs: 1000,
      });

      expect(
        resolveCheckConfig({
          env: { MONITOR_TIMEOUT_MS: "3500", MONITOR_RETRY_DELAY_MS: "250" },
        })
      ).toEqual({
        totalBudgetMs: 15000,
        attemptTimeoutMs: 3500,
        retryDelayMs: 250,
      });

      expect(
        resolveCheckConfig({
          env: { MONITOR_TIMEOUT_MS: "20000", MONITOR_RETRY_DELAY_MS: "500" },
        })
      ).toEqual({
        totalBudgetMs: 20000,
        attemptTimeoutMs: 7000,
        retryDelayMs: 500,
      });

      expect(
        resolveCheckConfig({
          env: { MONITOR_TIMEOUT_MS: "-10", MONITOR_RETRY_DELAY_MS: "abc" },
        })
      ).toEqual({
        totalBudgetMs: 15000,
        attemptTimeoutMs: 7000,
        retryDelayMs: 1000,
      });
    });
  });

  describe("shouldCheckMonitor", () => {
    it("evaluates due intervals and paused state accurately", () => {
      const base = Date.now();
      expect(shouldCheckMonitor(null, base)).toBe(false);
      expect(shouldCheckMonitor({ interval: 1, isPaused: false, lastChecked: null }, base)).toBe(true);

      const m = { interval: 1, isPaused: false, lastChecked: new Date(base).toISOString() };
      expect(shouldCheckMonitor(m, base + 10_000)).toBe(false);
      expect(shouldCheckMonitor(m, base + 59_000)).toBe(false);
      expect(shouldCheckMonitor(m, base + 60_000)).toBe(true);

      expect(shouldCheckMonitor({ ...m, isPaused: true }, base + 120_000)).toBe(false);
      expect(shouldCheckMonitor({ ...m, interval: 5 }, base + 4 * 60_000)).toBe(false);
      expect(shouldCheckMonitor({ ...m, interval: 5 }, base + 5 * 60_000)).toBe(true);
    });
  });

  describe("executeCheckWithRetry", () => {
    it("returns immediately on first-attempt success", async () => {
      const fn = vi.fn().mockResolvedValue({
        status: "Healthy",
        statusCode: 200,
        responseTime: 40,
        lastChecked: new Date().toISOString(),
      });
      const res = await executeCheckWithRetry("https://api.example.com", { httpRequestFn: fn });
      expect(res.status).toBe("Healthy");
      expect(res.attempts).toBe(1);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it("retries transient error once and caps persistent failures at 2 attempts", async () => {
      let calls = 0;
      const transientThenOk = vi.fn(async () => {
        calls++;
        if (calls === 1) {
          const err = new Error("socket reset");
          err.code = "ECONNRESET";
          throw err;
        }
        return { status: "Healthy", statusCode: 200, responseTime: 85, lastChecked: new Date().toISOString() };
      });
      const ok = await executeCheckWithRetry("https://api.example.com", {
        httpRequestFn: transientThenOk,
        retryDelayMs: 10,
      });
      expect(ok.status).toBe("Healthy");
      expect(ok.attempts).toBe(2);
      expect(ok.responseTime).toBe(85);

      const alwaysFail = vi.fn(async () => {
        const err = new Error("refused");
        err.code = "ECONNREFUSED";
        throw err;
      });
      const down = await executeCheckWithRetry("https://api.example.com", {
        httpRequestFn: alwaysFail,
        retryDelayMs: 10,
      });
      expect(down.status).toBe("Down");
      expect(down.attempts).toBe(2);
      expect(down.responseTime).toBeNull();
    });

    it("does not retry SSRF rejections, HTTP errors, or aborts and enforces caller timeout immutability", async () => {
      const ssrfFn = vi.fn().mockRejectedValue(new Error("Forbidden destination: loopback"));
      const ssrfRes = await executeCheckWithRetry("http://127.0.0.1", {
        httpRequestFn: ssrfFn,
        retryDelayMs: 10,
      });
      expect(ssrfRes.status).toBe("Down");
      expect(ssrfRes.attempts).toBe(1);

      const http500Fn = vi.fn().mockResolvedValue({
        status: "Down",
        statusCode: 500,
        responseTime: 30,
        lastChecked: new Date().toISOString(),
      });
      const res500 = await executeCheckWithRetry("https://api.example.com", {
        httpRequestFn: http500Fn,
      });
      expect(res500.status).toBe("Down");
      expect(res500.attempts).toBe(1);

      const seenTimeouts = [];
      const inspectFn = vi.fn(async (_url, opts) => {
        seenTimeouts.push(opts.timeoutMs);
        return { status: "Healthy", statusCode: 200, responseTime: 10, lastChecked: new Date().toISOString() };
      });
      await executeCheckWithRetry("https://api.example.com", {
        httpRequestFn: inspectFn,
        attemptTimeoutMs: 1200,
        totalBudgetMs: 3000,
        httpOptions: { timeoutMs: 999999 },
      });
      expect(seenTimeouts[0]).toBe(1200);
    });

    it("skips retry when remaining total budget cannot accommodate backoff sleep", async () => {
      const fn = vi.fn(async () => {
        const err = new Error("ETIMEDOUT");
        err.code = "ETIMEDOUT";
        throw err;
      });
      const res = await executeCheckWithRetry("https://api.example.com", {
        httpRequestFn: fn,
        totalBudgetMs: 50,
        attemptTimeoutMs: 50,
        retryDelayMs: 100,
      });
      expect(res.status).toBe("Down");
      expect(res.attempts).toBe(1);
    });
  });

  describe("MonitoringEngine orchestration", () => {
    it("passes env-configured timeout and retry delay into scheduled monitor checks", async () => {
      const prisma = createMockPrisma();
      const user = await prisma.user.create({
        data: { name: "Owner", email: "o@example.com", passwordHash: "h" },
      });
      const monitor = await prisma.monitor.create({
        data: { userId: user.id, name: "Svc", url: "https://api.example.com", interval: 1 },
      });

      let calls = 0;
      const recordedTimeouts = [];
      const mockHttp = vi.fn(async (_url, opts) => {
        recordedTimeouts.push(opts.timeoutMs);
        calls++;
        if (calls === 1) {
          const err = new Error("reset");
          err.code = "ECONNRESET";
          throw err;
        }
        return { status: "Healthy", statusCode: 200, responseTime: 12, lastChecked: new Date().toISOString() };
      });

      const engine = new MonitoringEngine({
        env: { MONITOR_TIMEOUT_MS: "2345", MONITOR_RETRY_DELAY_MS: "15" },
        prisma,
        httpRequestFn: mockHttp,
        emailService: {},
      });

      const start = Date.now();
      const res = await engine.processMonitorCheck({ ...monitor, user });
      const elapsed = Date.now() - start;

      expect(res.status).toBe("Healthy");
      expect(res.attempts).toBe(2);
      expect(recordedTimeouts[0]).toBe(2345);
      expect(elapsed).toBeLessThan(500);
    });

    it("enforces bounded worker concurrency and deduplicates active monitors", async () => {
      const prisma = createMockPrisma();
      const user = await prisma.user.create({
        data: { name: "Owner", email: "c@example.com", passwordHash: "h" },
      });
      for (let i = 0; i < 6; i++) {
        await prisma.monitor.create({
          data: { userId: user.id, name: `M${i}`, url: `https://m${i}.example.com`, interval: 1 },
        });
      }

      let inFlight = 0;
      let peak = 0;
      const mockHttp = vi.fn(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await sleep(30);
        inFlight--;
        return { status: "Healthy", statusCode: 200, responseTime: 30, lastChecked: new Date().toISOString() };
      });

      const engine = new MonitoringEngine({
        concurrency: 2,
        maxQueueSize: 10,
        dbBatchSize: 50,
        prisma,
        httpRequestFn: mockHttp,
        emailService: {},
      });

      await engine.tick();
      await engine.tick(); // duplicate tick while active should not double-schedule

      while (engine.getStatus().activeChecks > 0 || engine.getStatus().queuedChecks > 0) {
        await sleep(10);
      }
      await engine.stop({ gracePeriodMs: 2000 });

      expect(peak).toBeLessThanOrEqual(2);
      expect(mockHttp).toHaveBeenCalledTimes(6);
    });

    it("bounds work queue and paginates fairly across ticks", async () => {
      const prisma = createMockPrisma();
      const user = await prisma.user.create({
        data: { name: "Owner", email: "p@example.com", passwordHash: "h" },
      });
      for (let i = 0; i < 5; i++) {
        await prisma.monitor.create({
          data: { userId: user.id, name: `M${i}`, url: `https://m${i}.example.com`, interval: 1 },
        });
      }

      const checkedUrls = [];
      const engine = new MonitoringEngine({
        concurrency: 1,
        maxQueueSize: 2,
        dbBatchSize: 2,
        prisma,
        httpRequestFn: async (url) => {
          checkedUrls.push(url);
          await sleep(10);
          return { status: "Healthy", statusCode: 200, responseTime: 10, lastChecked: new Date().toISOString() };
        },
        emailService: {},
      });

      await engine.tick();
      expect(engine.getStatus().lastEvaluatedMonitorId).toBe(2);
      await engine.stop({ gracePeriodMs: 1000 });

      // Reset shutdown state on fresh tick isn't needed; verify wrap-around cursor reset with new engine
      const engine2 = new MonitoringEngine({
        concurrency: 5,
        dbBatchSize: 3,
        prisma,
        httpRequestFn: async () => ({
          status: "Healthy",
          statusCode: 200,
          responseTime: 5,
          lastChecked: new Date().toISOString(),
        }),
        emailService: {},
      });
      await engine2.tick();
      expect(engine2.getStatus().lastEvaluatedMonitorId).toBe(3);
      await engine2.tick();
      expect(engine2.getStatus().lastEvaluatedMonitorId).toBe(5);
      await engine2.tick(); // wraps around
      expect(engine2.getStatus().lastEvaluatedMonitorId).toBeLessThanOrEqual(3);
      await engine2.stop({ gracePeriodMs: 1000 });
      expect(checkedUrls.length).toBeGreaterThanOrEqual(1);
    });

    it("opens and resolves incidents atomically and triggers post-commit email and AI hooks", async () => {
      const prisma = createMockPrisma();
      const user = await prisma.user.create({
        data: { name: "Owner", email: "inc@example.com", passwordHash: "h" },
      });
      const monitor = await prisma.monitor.create({
        data: {
          userId: user.id,
          name: "Payments",
          url: "https://pay.example.com",
          interval: 1,
          status: "Healthy",
        },
      });

      let nextStatus = "Down";
      const sendOutageAlert = vi.fn().mockResolvedValue({ success: true });
      const sendRecoveryAlert = vi.fn().mockResolvedValue({ success: true });
      const analyzeIncidentInBackground = vi.fn().mockResolvedValue({ skipped: false });

      const engine = new MonitoringEngine({
        prisma,
        httpRequestFn: async () => ({
          status: nextStatus,
          statusCode: nextStatus === "Healthy" ? 200 : 503,
          responseTime: 50,
          lastChecked: new Date().toISOString(),
        }),
        emailService: { sendOutageAlert, sendRecoveryAlert },
        aiService: { analyzeIncidentInBackground },
      });

      // Healthy -> Down opens incident, notification, outage email, AI analysis
      await engine.processMonitorCheck({ ...monitor, user, status: "Healthy" });
      let incidents = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
      expect(incidents).toHaveLength(1);
      expect(incidents[0].status).toBe("Open");
      expect(sendOutageAlert).toHaveBeenCalledTimes(1);
      expect(analyzeIncidentInBackground).toHaveBeenCalledWith(incidents[0].id);

      // Repeated Down does not duplicate Open incident
      await engine.processMonitorCheck({ ...monitor, user, status: "Down" });
      incidents = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
      expect(incidents).toHaveLength(1);

      // Down -> Healthy resolves incident, sends recovery email
      nextStatus = "Healthy";
      await engine.processMonitorCheck({ ...monitor, user, status: "Down" });
      incidents = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
      expect(incidents[0].status).toBe("Resolved");
      expect(incidents[0].resolvedAt).not.toBeNull();
      expect(sendRecoveryAlert).toHaveBeenCalledTimes(1);
    });

    it("rolls back incident, notification, and skips email when CheckLog persistence fails", async () => {
      const prisma = createMockPrisma();
      const user = await prisma.user.create({
        data: { name: "Owner", email: "rb@example.com", passwordHash: "h" },
      });
      const monitor = await prisma.monitor.create({
        data: { userId: user.id, name: "Billing", url: "https://bill.example.com", interval: 1 },
      });
      prisma.__state.failCheckLogCreate = true;
      vi.spyOn(console, "error").mockImplementation(() => {});

      const sendOutageAlert = vi.fn();
      const analyzeIncidentInBackground = vi.fn();
      const engine = new MonitoringEngine({
        prisma,
        httpRequestFn: async () => ({
          status: "Down",
          statusCode: 500,
          responseTime: 25,
          lastChecked: new Date().toISOString(),
        }),
        emailService: { sendOutageAlert },
        aiService: { analyzeIncidentInBackground },
      });

      const res = await engine.processMonitorCheck({ ...monitor, user, status: "Healthy" });
      expect(res.persisted).toBe(false);
      expect(await prisma.incident.findMany({ where: { monitorId: monitor.id } })).toHaveLength(0);
      expect(await prisma.notification.findMany({ where: { userId: user.id } })).toHaveLength(0);
      expect(sendOutageAlert).not.toHaveBeenCalled();
      expect(analyzeIncidentInBackground).not.toHaveBeenCalled();
    });

    it("aborts an in-flight local HTTP check during graceful shutdown without persisting", async () => {
      const prisma = createMockPrisma();
      const user = await prisma.user.create({
        data: { name: "Owner", email: "sd@example.com", passwordHash: "h" },
      });
      const monitor = await prisma.monitor.create({
        data: { userId: user.id, name: "Slow", url: "http://127.0.0.1:0/slow", interval: 1 },
      });

      const slowServer = http.createServer((_req, res) => {
        setTimeout(() => {
          res.writeHead(200);
          res.end("ok");
        }, 5000);
      });
      await new Promise((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
      const { port } = slowServer.address();
      prisma.__state.monitors.get(monitor.id).url = `http://127.0.0.1:${port}/slow`;

      try {
        const localHttpFn = (url, { signal }) =>
          new Promise((resolve, reject) => {
            const req = http.get(url, (res) => {
              res.resume();
              resolve({ status: "Healthy", statusCode: res.statusCode, responseTime: 10, lastChecked: new Date().toISOString() });
            });
            const onAbort = () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              req.destroy(err);
              reject(err);
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            req.on("error", reject);
          });

        const engine = new MonitoringEngine({
          prisma,
          httpRequestFn: localHttpFn,
          retryDelayMs: 10,
          emailService: {},
        });

        await engine.tick();
        await sleep(25);
        await engine.stop({ gracePeriodMs: 50 });

        expect(engine.getStatus().activeChecks).toBe(0);
        expect(prisma.__state.checkLogs).toHaveLength(0);
      } finally {
        slowServer.closeAllConnections?.();
        await new Promise((resolve) => slowServer.close(resolve));
      }
    });
  });
});
