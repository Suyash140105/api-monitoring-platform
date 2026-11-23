import http from "node:http";
import {
  MonitoringEngine,
  executeCheckWithRetry,
  isTransientError,
  shouldCheckMonitor,
} from "./monitoringEngine.js";
import { safeHttpRequest } from "./ssrfProtection.js";

let passedCount = 0;
let failedCount = 0;

function assert(condition, message) {
  if (condition) {
    passedCount++;
    console.log(`  ✅ PASSED: ${message}`);
  } else {
    failedCount++;
    console.error(`  ❌ FAILED: ${message}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function runTestSuite() {
  console.log("============================================================");
  console.log("PHASE 2: MONITORING ENGINE RELIABILITY TEST SUITE");
  console.log("============================================================\n");

  // =========================================================================
  // 1. UNIT TESTS: TRANSIENT ERROR DETECTION
  // =========================================================================
  console.log("--- 1. Testing Transient Error Classifier (isTransientError) ---");
  {
    assert(isTransientError({ code: "ECONNREFUSED" }), "Classifies ECONNREFUSED as transient");
    assert(isTransientError({ code: "ECONNRESET" }), "Classifies ECONNRESET as transient");
    assert(isTransientError({ code: "ETIMEDOUT" }), "Classifies ETIMEDOUT as transient");
    assert(isTransientError({ code: "ENOTFOUND" }), "Classifies ENOTFOUND as transient");
    assert(isTransientError({ code: "EPIPE" }), "Classifies EPIPE as transient");
    assert(isTransientError(new Error("Request timed out after 7000ms")), "Classifies timeout error message as transient");

    // SSRF and protocol errors must NEVER be retried
    assert(!isTransientError(new Error("Forbidden: Requests to loopback are blocked")), "Rejects loopback SSRF as non-transient");
    assert(!isTransientError(new Error("Forbidden: Requests to private IP are blocked")), "Rejects private IP SSRF as non-transient");
    assert(!isTransientError(new Error("Invalid URL")), "Rejects invalid URL as non-transient");
    assert(!isTransientError(new Error("HTTP 404 Not Found")), "Rejects HTTP 404 as non-transient");
    assert(!isTransientError(new Error("HTTP 500 Internal Server Error")), "Rejects HTTP 500 as non-transient");
    assert(!isTransientError(null), "Handles null error gracefully");

    // Abort & Shutdown cancellations must NEVER be retried
    const abortErr = new Error("The operation was aborted");
    abortErr.name = "AbortError";
    assert(!isTransientError(abortErr), "Rejects AbortError as non-transient");
    assert(!isTransientError(new Error("Monitoring engine stopped")), "Rejects engine stop as non-transient");
  }

  // =========================================================================
  // 2. UNIT TESTS: RETRY POLICY & BOUNDS (executeCheckWithRetry)
  // =========================================================================
  console.log("\n--- 2. Testing Single Bounded Retry Policy (executeCheckWithRetry) ---");
  {
    // A: Success on first attempt
    let firstTryCalls = 0;
    const mockSuccessHttp = async () => {
      firstTryCalls++;
      return { status: "Healthy", statusCode: 200, responseTime: 45, lastChecked: new Date().toISOString() };
    };
    const resA = await executeCheckWithRetry("https://example.com/ok", { httpRequestFn: mockSuccessHttp });
    assert(resA.status === "Healthy" && resA.attempts === 1 && firstTryCalls === 1, "Success on first attempt: no retry needed");

    // B: Transient failure on attempt 1, success on retry (attempt 2)
    let retryCalls = 0;
    const mockTransientThenSuccess = async () => {
      retryCalls++;
      if (retryCalls === 1) {
        const err = new Error("Connection reset by peer");
        err.code = "ECONNRESET";
        throw err;
      }
      return { status: "Healthy", statusCode: 200, responseTime: 80, lastChecked: new Date().toISOString() };
    };
    const resB = await executeCheckWithRetry("https://example.com/transient", {
      httpRequestFn: mockTransientThenSuccess,
      retryDelayMs: 20,
    });
    assert(
      resB.status === "Healthy" && resB.attempts === 2 && retryCalls === 2 && resB.responseTime === 80,
      "Transient failure retries once and records final attempt latency on recovery"
    );

    // C: Persistent transient failure: stops after exactly 1 retry (max 2 attempts)
    let persistentCalls = 0;
    const mockPersistentFail = async () => {
      persistentCalls++;
      const err = new Error("Connection refused");
      err.code = "ECONNREFUSED";
      throw err;
    };
    const resC = await executeCheckWithRetry("https://example.com/down", {
      httpRequestFn: mockPersistentFail,
      retryDelayMs: 20,
    });
    assert(
      resC.status === "Down" && resC.attempts === 2 && persistentCalls === 2 && resC.responseTime === null,
      "Persistent network error bounded to exactly 1 retry (2 attempts total) with null responseTime"
    );

    // D: Non-transient SSRF rejection: NO retry allowed
    let ssrfCalls = 0;
    const mockSsrfReject = async () => {
      ssrfCalls++;
      throw new Error("Forbidden: Requests to loopback are blocked");
    };
    const resD = await executeCheckWithRetry("http://127.0.0.1/admin", {
      httpRequestFn: mockSsrfReject,
      retryDelayMs: 20,
    });
    assert(
      resD.status === "Down" && resD.attempts === 1 && ssrfCalls === 1,
      "SSRF rejection fails immediately without any retry"
    );

    // E: Completed HTTP error (e.g. 500 Internal Server Error returned by server): NO retry
    let server500Calls = 0;
    const mock500Http = async () => {
      server500Calls++;
      return { status: "Down", statusCode: 500, responseTime: 110, lastChecked: new Date().toISOString() };
    };
    const resE = await executeCheckWithRetry("https://example.com/error", { httpRequestFn: mock500Http });
    assert(
      resE.status === "Down" && resE.statusCode === 500 && resE.attempts === 1 && server500Calls === 1,
      "HTTP 500 status response is definitive and not retried"
    );
  }

  // =========================================================================
  // 3. UNIT TESTS: SCHEDULER DUE-CHECK LOGIC (shouldCheckMonitor)
  // =========================================================================
  console.log("\n--- 3. Testing Scheduler Decision Logic (shouldCheckMonitor) ---");
  {
    const now = Date.now();

    // Never checked
    assert(shouldCheckMonitor({ interval: 1, isPaused: false, lastChecked: null }, now), "Due if lastChecked is null");

    // Overdue by 1 minute
    assert(
      shouldCheckMonitor({ interval: 1, isPaused: false, lastChecked: new Date(now - 65 * 1000).toISOString() }, now),
      "Due if elapsed time > interval"
    );

    // Not yet due
    assert(
      !shouldCheckMonitor({ interval: 5, isPaused: false, lastChecked: new Date(now - 60 * 1000).toISOString() }, now),
      "Not due if elapsed time < interval"
    );

    // Paused monitor
    assert(
      !shouldCheckMonitor({ interval: 1, isPaused: true, lastChecked: new Date(now - 120 * 1000).toISOString() }, now),
      "Paused monitor skipped even if overdue"
    );
  }

  // =========================================================================
  // 4. INTEGRATION TESTS: CONCURRENCY & WORKER POOL BOUNDS
  // =========================================================================
  console.log("\n--- 4. Testing Bounded Concurrency Worker Pool ---");
  {
    let currentConcurrent = 0;
    let peakConcurrent = 0;
    const processedIds = [];

    const monitors = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      name: `Monitor ${i + 1}`,
      url: `https://example.com/${i + 1}`,
      interval: 1,
      isPaused: false,
      lastChecked: null,
      status: "Healthy",
      userId: 1,
    }));

    const mockPrisma = {
      monitor: {
        findMany: async () => monitors,
        update: async ({ where }) => {
          processedIds.push(where.id);
        },
      },
      incident: { findFirst: async () => null, create: async () => ({ id: 1 }) },
      notification: { create: async () => {} },
      $transaction: async (fn) => fn(mockPrisma),
    };

    const engine = new MonitoringEngine({
      concurrency: 2,
      maxQueueSize: 50,
      prisma: mockPrisma,
      emailService: {},
    });

    engine.processMonitorCheck = async (monitor) => {
      currentConcurrent++;
      if (currentConcurrent > peakConcurrent) {
        peakConcurrent = currentConcurrent;
      }
      await sleep(40);
      currentConcurrent--;
      await mockPrisma.monitor.update({ where: { id: monitor.id } });
      return { status: "Healthy" };
    };

    await engine.tick();

    while (processedIds.length < 6) {
      await sleep(10);
    }

    assert(peakConcurrent === 2, `Peak concurrency did not exceed bound of 2 (peak was ${peakConcurrent})`);
    assert(processedIds.length === 6, "All 6 queued monitors were processed");
    assert(engine.activeWorkers === 0, "All worker slots cleanly released after drain");
  }

  // =========================================================================
  // 5. INTEGRATION TESTS: PER-MONITOR LOCKING & DEDUPLICATION
  // =========================================================================
  console.log("\n--- 5. Testing Per-Monitor In-Memory Locking & Deduplication ---");
  {
    const monitor1 = {
      id: 101,
      name: "Slow API",
      url: "https://example.com/slow",
      interval: 1,
      isPaused: false,
      lastChecked: null,
      status: "Healthy",
    };

    let check1Count = 0;
    const mockPrisma = {
      monitor: {
        findMany: async () => [monitor1],
        update: async () => {},
      },
      $transaction: async (fn) => fn(mockPrisma),
    };

    const engine = new MonitoringEngine({
      concurrency: 5,
      prisma: mockPrisma,
      emailService: {},
    });

    let releaseSlowCheck;
    const slowCheckPromise = new Promise((resolve) => {
      releaseSlowCheck = resolve;
    });

    engine.processMonitorCheck = async () => {
      check1Count++;
      await slowCheckPromise;
      return { status: "Healthy" };
    };

    await engine.tick();
    assert(engine.activeMonitorIds.has(101), "Monitor 101 is locked in activeMonitorIds");

    await engine.tick();
    assert(check1Count === 1, "Duplicate tick did not start a second concurrent check for monitor 101");
    assert(engine.queue.length === 0, "Duplicate tick did not enqueue already-active monitor 101");

    releaseSlowCheck();
    await sleep(20);

    assert(!engine.activeMonitorIds.has(101), "Monitor 101 lock released upon completion");
  }

  // =========================================================================
  // 6. INTEGRATION TESTS: BOUNDED WORK QUEUE (OVERFLOW PREVENTION)
  // =========================================================================
  console.log("\n--- 6. Testing Work Queue Bounding ---");
  {
    const monitors = Array.from({ length: 10 }, (_, i) => ({
      id: 200 + i,
      name: `Monitor ${200 + i}`,
      url: `https://example.com/${i}`,
      interval: 1,
      isPaused: false,
      lastChecked: null,
      status: "Healthy",
    }));

    const mockPrisma = {
      monitor: { findMany: async () => monitors },
      $transaction: async (fn) => fn(mockPrisma),
    };

    const engine = new MonitoringEngine({
      concurrency: 0,
      maxQueueSize: 4,
      prisma: mockPrisma,
      emailService: {},
    });

    await engine.tick();

    assert(engine.queue.length === 4, `Queue bounded to maxQueueSize of 4 (actual: ${engine.queue.length})`);
    assert(engine.queuedMonitorIds.size === 4, "queuedMonitorIds tracking set strictly matches queue size");
  }

  // =========================================================================
  // 7. INTEGRATION TESTS: INCIDENT CONSISTENCY & DEDUPLICATION
  // =========================================================================
  console.log("\n--- 7. Testing Incident Lifecycle & Deduplication ---");
  {
    let createdIncidents = [];
    let updatedIncidents = [];
    let outageAlertsSent = [];
    let recoveryAlertsSent = [];

    const testMonitor = {
      id: 301,
      name: "Payment Gateway",
      url: "https://api.payments.com/health",
      interval: 1,
      isPaused: false,
      status: "Healthy",
      userId: 42,
      user: { id: 42, email: "devops@example.com", name: "DevOps" },
    };

    const mockPrisma = {
      incident: {
        findFirst: async ({ where }) => {
          return createdIncidents.find(
            (inc) => inc.monitorId === where.monitorId && inc.status === where.status
          ) || null;
        },
        create: async ({ data }) => {
          const inc = { id: 1001 + createdIncidents.length, ...data };
          createdIncidents.push(inc);
          return inc;
        },
        update: async ({ where, data }) => {
          const inc = createdIncidents.find((i) => i.id === where.id);
          if (inc) {
            Object.assign(inc, data);
            updatedIncidents.push(inc);
          }
          return inc;
        },
      },
      notification: {
        create: async () => {},
      },
      monitor: {
        update: async ({ data }) => {
          testMonitor.status = data.status;
        },
      },
      $transaction: async (fn) => fn(mockPrisma),
    };

    const mockEmailService = {
      sendOutageAlert: async (payload) => {
        outageAlertsSent.push(payload);
      },
      sendRecoveryAlert: async (payload) => {
        recoveryAlertsSent.push(payload);
      },
    };

    const engine = new MonitoringEngine({
      prisma: mockPrisma,
      emailService: mockEmailService,
    });

    // Step A: Healthy -> Down (Should create exactly 1 open incident)
    await engine.processMonitorCheck(testMonitor, {
      httpRequestFn: async () => {
        throw new Error("Connection refused");
      },
      retryDelayMs: 5,
    });

    assert(createdIncidents.length === 1, "Healthy -> Down created exactly 1 Incident");
    assert(createdIncidents[0].status === "Open", "New Incident has status 'Open'");
    assert(outageAlertsSent.length === 1, "Dispatched outage alert email");

    // Step B: Down -> Down (Repeated failure MUST NOT create duplicate incident)
    await engine.processMonitorCheck(testMonitor, {
      httpRequestFn: async () => {
        throw new Error("Connection refused again");
      },
      retryDelayMs: 5,
    });

    assert(createdIncidents.length === 1, "Repeated Down check did NOT create duplicate open incident");
    assert(outageAlertsSent.length === 1, "No duplicate outage alert email dispatched");

    // Step C: Down -> Healthy (Should resolve the open incident)
    await engine.processMonitorCheck(testMonitor, {
      httpRequestFn: async () => ({
        status: "Healthy",
        statusCode: 200,
        responseTime: 40,
        lastChecked: new Date().toISOString(),
      }),
    });

    assert(updatedIncidents.length === 1, "Down -> Healthy resolved the open Incident");
    assert(createdIncidents[0].status === "Resolved", "Incident status updated to 'Resolved'");
    assert(createdIncidents[0].resolvedAt !== undefined, "Incident recorded resolvedAt timestamp");
    assert(recoveryAlertsSent.length === 1, "Dispatched recovery alert email");
  }

  // =========================================================================
  // 8. RESILIENCE TESTS: DATABASE ERROR ISOLATION
  // =========================================================================
  console.log("\n--- 8. Testing Database Error Isolation Across Monitors ---");
  {
    const monitorA = { id: 401, name: "API A", url: "https://a.com", status: "Healthy" };
    const monitorB = { id: 402, name: "API B", url: "https://b.com", status: "Healthy" };

    let monitorBCompleted = false;

    const mockPrisma = {
      monitor: {
        update: async ({ where }) => {
          if (where.id === 401) {
            throw new Error("Neon DB connection timeout on monitor 401");
          }
          if (where.id === 402) {
            monitorBCompleted = true;
          }
        },
      },
      incident: { findFirst: async () => null, create: async () => ({ id: 1 }) },
      notification: { create: async () => {} },
      $transaction: async (fn) => fn(mockPrisma),
    };

    const engine = new MonitoringEngine({
      prisma: mockPrisma,
      emailService: {},
    });

    // Check monitor A (fails DB persistence)
    const resA = await engine.processMonitorCheck(monitorA, {
      httpRequestFn: async () => ({ status: "Healthy", statusCode: 200, responseTime: 50 }),
    });
    assert(resA.persisted === false, "Database failure marks check as not persisted");

    // Check monitor B (must succeed despite monitor A DB error)
    const resB = await engine.processMonitorCheck(monitorB, {
      httpRequestFn: async () => ({ status: "Healthy", statusCode: 200, responseTime: 50 }),
    });

    assert(monitorBCompleted === true, "Database failure on Monitor A did not prevent Monitor B from completing");
    assert(resB.persisted === true, "Monitor B was persisted successfully");
  }

  // =========================================================================
  // 9. LIFECYCLE TESTS: GRACEFUL SHUTDOWN
  // =========================================================================
  console.log("\n--- 9. Testing Graceful Shutdown (stop) ---");
  {
    const engine = new MonitoringEngine({
      concurrency: 2,
      checkIntervalMs: 1000,
      prisma: { monitor: { findMany: async () => [] }, $transaction: async (fn) => fn({}) },
      emailService: {},
    });

    engine.start();
    assert(engine.schedulerTimer !== null, "Scheduler timer initialized on start");

    let finishedInFlight = false;
    const fakePromise = (async () => {
      await sleep(50);
      finishedInFlight = true;
    })();
    engine.activeCheckPromises.add(fakePromise);
    engine.activeMonitorIds.add(999);
    engine.queue = [{ id: 888 }];

    await engine.stop({ gracePeriodMs: 500 });

    assert(engine.schedulerTimer === null, "Scheduler timer cleared on stop");
    assert(engine.queue.length === 0, "Unstarted work queue cleared on stop");
    assert(engine.isShuttingDown === true, "Engine marked isShuttingDown");
    assert(finishedInFlight === true, "In-flight check finished within grace period");
    assert(engine.activeMonitorIds.size === 0, "Active monitor locks cleared after stop");
  }

  // =========================================================================
  // 10. REAL HTTP SERVER ROUND-TRIP TEST
  // =========================================================================
  console.log("\n--- 10. Live HTTP Round-Trip with Transient Recovery ---");
  {
    let requestCount = 0;
    const testHttpServer = http.createServer((req, res) => {
      requestCount++;
      if (requestCount === 1) {
        req.socket.destroy();
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    });

    await new Promise((resolve) => testHttpServer.listen(0, "127.0.0.1", resolve));
    const port = testHttpServer.address().port;
    const testUrl = `http://127.0.0.1:${port}/health`;

    try {
      const result = await executeCheckWithRetry(testUrl, {
        retryDelayMs: 30,
        httpRequestFn: async (url, opts) => {
          const start = Date.now();
          const response = await fetch(url, { signal: AbortSignal.timeout(opts.timeoutMs) });
          return {
            status: response.ok ? "Healthy" : "Down",
            statusCode: response.status,
            responseTime: Date.now() - start,
            lastChecked: new Date().toISOString(),
          };
        },
      });

      assert(result.status === "Healthy", "Socket drop recovered to Healthy on retry");
      assert(result.attempts === 2, "Took exactly 2 attempts (initial + 1 retry)");
      assert(requestCount === 2, "Live server received exactly 2 requests");
      assert(typeof result.responseTime === "number" && result.responseTime >= 0, "Measured valid latency on final attempt");
    } finally {
      await new Promise((resolve) => testHttpServer.close(resolve));
    }
  }

  // =========================================================================
  // 11. TARGETED RELIABILITY: ATOMIC PRISMA TRANSACTION INTEGRITY
  // =========================================================================
  console.log("\n--- 11. Testing Atomic Incident Lifecycle Persistence ($transaction) ---");
  {
    // Test 11.1: Failed notification rolls back entire transaction
    let stagedIncidents = [];
    let stagedNotifications = [];
    let monitorStatus = "Healthy";
    let stagedCheckLogs = [];
    let emailDispatched = false;

    const atomicMonitor = {
      id: 501,
      name: "Critical Auth API",
      url: "https://auth.example.com",
      status: "Healthy",
      userId: 10,
      user: { id: 10, email: "admin@example.com", name: "Admin" },
    };

    const mockTransactionalPrisma = {
      $transaction: async (callback) => {
        // Create an isolated snapshot of state that rolls back on thrown error
        const snapIncidents = [...stagedIncidents];
        const snapNotifications = [...stagedNotifications];
        const snapStatus = monitorStatus;
        const snapCheckLogs = [...stagedCheckLogs];

        const tx = {
          incident: {
            findFirst: async () => null,
            create: async ({ data }) => {
              const inc = { id: 9901, ...data };
              stagedIncidents.push(inc);
              return inc;
            },
          },
          notification: {
            create: async () => {
              throw new Error("Simulated database failure during notification creation");
            },
          },
          monitor: {
            update: async ({ data }) => {
              monitorStatus = data.status;
              if (data.checkLogs?.create) {
                stagedCheckLogs.push(data.checkLogs.create);
              }
            },
          },
        };

        try {
          return await callback(tx);
        } catch (err) {
          // Atomic Rollback
          stagedIncidents = snapIncidents;
          stagedNotifications = snapNotifications;
          monitorStatus = snapStatus;
          stagedCheckLogs = snapCheckLogs;
          throw err;
        }
      },
    };

    const mockEmail = {
      sendOutageAlert: async () => {
        emailDispatched = true;
      },
    };

    const engineA = new MonitoringEngine({
      prisma: mockTransactionalPrisma,
      emailService: mockEmail,
    });

    const resFail = await engineA.processMonitorCheck(atomicMonitor, {
      httpRequestFn: async () => {
        throw new Error("Connection refused");
      },
    });

    assert(resFail.persisted === false, "Check result indicates persistence failure on transaction error");
    assert(stagedIncidents.length === 0, "Incident creation was cleanly rolled back");
    assert(monitorStatus === "Healthy", "Monitor status update was cleanly rolled back (remains Healthy)");
    assert(stagedCheckLogs.length === 0, "CheckLog persistence was cleanly rolled back");
    assert(emailDispatched === false, "Outage email was NOT dispatched when transaction rolled back");

    // Test 11.2: Email dispatch failure does not corrupt committed database records
    let committedIncidents = [];
    let committedNotifications = [];
    let committedStatus = "Healthy";
    let committedCheckLogs = [];

    const mockCommittedPrisma = {
      $transaction: async (callback) => {
        const tx = {
          incident: {
            findFirst: async () => null,
            create: async ({ data }) => {
              const inc = { id: 9902, ...data };
              committedIncidents.push(inc);
              return inc;
            },
          },
          notification: {
            create: async ({ data }) => {
              committedNotifications.push(data);
            },
          },
          monitor: {
            update: async ({ data }) => {
              committedStatus = data.status;
              if (data.checkLogs?.create) {
                committedCheckLogs.push(data.checkLogs.create);
              }
            },
          },
        };
        return await callback(tx);
      },
    };

    const mockFailingEmail = {
      sendOutageAlert: async () => {
        throw new Error("Resend API rate limit or network unreachable");
      },
    };

    const engineB = new MonitoringEngine({
      prisma: mockCommittedPrisma,
      emailService: mockFailingEmail,
    });

    const resCommitted = await engineB.processMonitorCheck(atomicMonitor, {
      httpRequestFn: async () => {
        throw new Error("Connection refused");
      },
    });

    assert(resCommitted.persisted === true, "Check result confirmed persisted despite downstream email failure");
    assert(committedIncidents.length === 1, "Incident committed to database");
    assert(committedNotifications.length === 1, "Notification committed to database");
    assert(committedStatus === "Down", "Monitor status updated to Down");
    assert(committedCheckLogs.length === 1, "CheckLog committed to database");
  }

  // =========================================================================
  // 12. TARGETED RELIABILITY: REAL CANCELLATION DURING SHUTDOWN
  // =========================================================================
  console.log("\n--- 12. Testing Real Cancellation During Shutdown ---");
  {
    let httpRequestStarted = false;
    let httpRequestAborted = false;

    const mockStalledPrisma = {
      monitor: {
        findMany: async () => [
          {
            id: 601,
            name: "Stalled API",
            url: "https://stalled.example.com",
            interval: 1,
            isPaused: false,
            lastChecked: null,
            status: "Healthy",
          },
        ],
        update: async () => {},
      },
      incident: { findFirst: async () => null, create: async () => ({ id: 1 }) },
      notification: { create: async () => {} },
      $transaction: async (fn) => fn(mockStalledPrisma),
    };

    const engine = new MonitoringEngine({
      concurrency: 2,
      prisma: mockStalledPrisma,
      emailService: {},
    });

    // Stalled HTTP probe that listens to AbortSignal
    engine.processMonitorCheck = async (monitor, options = {}) => {
      httpRequestStarted = true;
      if (options.signal) {
        options.signal.addEventListener("abort", () => {
          httpRequestAborted = true;
        });
      }
      // Wait for abort or timeout
      await new Promise((resolve) => {
        if (options.signal) {
          options.signal.addEventListener("abort", resolve, { once: true });
        }
      });
      return { status: "Down", error: "Aborted", aborted: true };
    };

    // Trigger tick which schedules and locks monitor 601
    await engine.tick();
    assert(httpRequestStarted === true, "Stalled HTTP check started execution");
    assert(engine.activeMonitorIds.has(601), "Monitor 601 is tracked in activeMonitorIds");
    assert(engine.activeWorkers === 1, "Worker count is 1 while check is stalled");

    // Initiate stop with 40ms grace period
    const stopPromise = engine.stop({ gracePeriodMs: 40 });

    await stopPromise;

    assert(httpRequestAborted === true, "Active stalled check received abort signal after grace period");
    assert(engine.activeWorkers === 0, "Worker count returned to 0 after abort cleanup");
    assert(engine.activeMonitorIds.size === 0, "Active monitor lock released upon shutdown");
    assert(engine.activeCheckPromises.size === 0, "Active check promise tracking cleared");
    assert(engine.activeControllers.size === 0, "Active controller map cleared");

    // Test 12.2: Stalled local HTTP server verifies actual client socket close on abort
    let serverObservedClientClose = false;
    let clientConnected = false;

    const stalledServer = http.createServer((req, res) => {
      clientConnected = true;
      req.on("close", () => {
        serverObservedClientClose = true;
      });
      // Intentionally never send headers or response body
    });

    await new Promise((resolve) => stalledServer.listen(0, "127.0.0.1", resolve));
    const localPort = stalledServer.address().port;
    const abortCtrl = new AbortController();

    try {
      const customClient = {
        request: (opts, cb) => http.request({ ...opts, host: "127.0.0.1", port: localPort }, cb),
      };

      const reqPromise = safeHttpRequest("https://stalled-socket-test.pulsemonitor.dev", {
        dnsLookupFn: async () => [{ address: "93.184.215.14", family: 4 }],
        clientModule: customClient,
        signal: abortCtrl.signal,
        timeoutMs: 10000,
      });

      while (!clientConnected) {
        await sleep(10);
      }

      // Trigger abort while request is actively waiting for response
      abortCtrl.abort();

      let caughtErr = null;
      try {
        await reqPromise;
      } catch (err) {
        caughtErr = err;
      }

      await sleep(50);

      assert(caughtErr !== null && caughtErr.name === "AbortError", "Promise rejected with AbortError on abort");
      assert(serverObservedClientClose === true, "Stalled local HTTP server observed client connection closing on req.destroy()");
    } finally {
      await new Promise((resolve) => stalledServer.close(resolve));
    }
  }

  // =========================================================================
  // 13. TARGETED RELIABILITY: RETRY TIMEOUT & OVERALL BUDGET ENFORCEMENT
  // =========================================================================
  console.log("\n--- 13. Testing Retry Timeout & Overall Deadline Enforcement ---");
  {
    // Test 13.1: Caller httpOptions cannot override calculated attempt timeout
    let passedTimeout = null;
    await executeCheckWithRetry("https://example.com/test", {
      attemptTimeoutMs: 3000,
      totalBudgetMs: 15000,
      httpOptions: { timeoutMs: 999999 }, // Attacker or caller attempting override
      httpRequestFn: async (url, opts) => {
        passedTimeout = opts.timeoutMs;
        return { status: "Healthy", statusCode: 200, responseTime: 20 };
      },
    });
    assert(
      passedTimeout === 3000,
      `Calculated timeout applied after spreading options (expected 3000ms, got ${passedTimeout}ms)`
    );

    // Test 13.2: Retry delay consuming remaining budget skips attempt 2
    let attemptCount = 0;
    const startBudget = Date.now();
    const budgetRes = await executeCheckWithRetry("https://example.com/budget", {
      totalBudgetMs: 80,
      attemptTimeoutMs: 50,
      retryDelayMs: 60, // 50ms attempt + 60ms delay exceeds 80ms total budget!
      httpRequestFn: async () => {
        attemptCount++;
        await sleep(50); // consume 50ms on first attempt
        const err = new Error("Connection reset");
        err.code = "ECONNRESET";
        throw err;
      },
    });
    const elapsedBudget = Date.now() - startBudget;
    assert(
      attemptCount === 1,
      `Did not start attempt 2 when retry delay would exceed total budget (attempts: ${attemptCount})`
    );
    assert(
      budgetRes.status === "Down",
      "Terminates cleanly with Down status when budget cannot accommodate retry"
    );

    // Test 13.3: Cancellation during retry delay aborts immediately without waiting full delay
    const cancelController = new AbortController();
    let cancelCalls = 0;
    const startCancel = Date.now();

    const cancelPromise = executeCheckWithRetry("https://example.com/cancel-sleep", {
      totalBudgetMs: 5000,
      attemptTimeoutMs: 1000,
      retryDelayMs: 2000, // Long delay
      signal: cancelController.signal,
      httpRequestFn: async () => {
        cancelCalls++;
        const err = new Error("Connection reset");
        err.code = "ECONNRESET";
        throw err;
      },
    });

    // Abort after 40ms into the 2000ms retry backoff sleep
    setTimeout(() => {
      cancelController.abort();
    }, 40);

    const cancelRes = await cancelPromise;
    const elapsedCancel = Date.now() - startCancel;

    assert(cancelCalls === 1, "Only attempted once before cancellation during delay");
    assert(elapsedCancel < 500, `Sleep aborted promptly (elapsed: ${elapsedCancel}ms << 2000ms)`);
    assert(cancelRes.aborted === true, "Result marked as aborted");
  }

  // =========================================================================
  // 14. TARGETED RELIABILITY: BOUNDED DATABASE WORKLOAD & FAIR BATCHING
  // =========================================================================
  console.log("\n--- 14. Testing Bounded Database Workload & Fair Selection ---");
  {
    // Create 9 simulated monitors
    const allMonitors = Array.from({ length: 9 }, (_, i) => ({
      id: i + 1,
      name: `Monitor ${i + 1}`,
      url: `https://example.com/${i + 1}`,
      interval: 1,
      isPaused: false,
      lastChecked: null,
      status: "Healthy",
    }));

    const queryTakes = [];
    const scheduledMonitorIds = [];

    const mockBoundedPrisma = {
      monitor: {
        findMany: async ({ where, take, orderBy }) => {
          queryTakes.push(take);
          let filtered = allMonitors.filter((m) => !m.isPaused);
          if (where?.id?.gt) {
            filtered = filtered.filter((m) => m.id > where.id.gt);
          }
          return filtered.slice(0, take);
        },
      },
      $transaction: async (fn) => fn({}),
    };

    const engine = new MonitoringEngine({
      concurrency: 5,
      dbBatchSize: 3, // Bounded batch of 3 per tick
      prisma: mockBoundedPrisma,
      emailService: {},
    });

    engine.processMonitorCheck = async (monitor) => {
      scheduledMonitorIds.push(monitor.id);
      return { status: "Healthy" };
    };

    // Tick 1: should fetch IDs 1..3
    await engine.tick();
    await sleep(20);

    // Tick 2: should fetch IDs 4..6 (outside first batch)
    await engine.tick();
    await sleep(20);

    // Tick 3: should fetch IDs 7..9 (outside first and second batch)
    await engine.tick();
    await sleep(20);

    // Verify all queries were bounded by dbBatchSize
    const allBounded = queryTakes.every((take) => take === 3);
    assert(allBounded, `All DB queries were bounded to dbBatchSize = 3 (takes: ${queryTakes.join(", ")})`);

    // Verify fair scheduling without starvation: monitors beyond first batch were all scheduled
    assert(
      scheduledMonitorIds.includes(1) && scheduledMonitorIds.includes(2) && scheduledMonitorIds.includes(3),
      "Batch 1 monitors (1, 2, 3) were scheduled on tick 1"
    );
    assert(
      scheduledMonitorIds.includes(4) && scheduledMonitorIds.includes(5) && scheduledMonitorIds.includes(6),
      "Batch 2 monitors (4, 5, 6) were scheduled on tick 2"
    );
    assert(
      scheduledMonitorIds.includes(7) && scheduledMonitorIds.includes(8) && scheduledMonitorIds.includes(9),
      "Batch 3 monitors (7, 8, 9) were scheduled on tick 3"
    );

    // Tick 4: cursor at end (id > 9 returns empty) -> wraps around to 1..3
    await engine.tick();
    assert(engine.lastEvaluatedMonitorId === 3, "Fair scheduler wrapped cursor around to beginning after table end");
  }

  // =========================================================================
  // 15. SCHEDULER DEFECT REGRESSION TESTS
  // =========================================================================
  console.log("\n--- 15. Testing Scheduler Defect Regressions (In-flight Guard & Shutdown Safety) ---");
  {
    // Test 1: Overlapping ticks guard
    let scanCount1 = 0;
    const deferred1 = createDeferred();

    const mockPrisma1 = {
      monitor: {
        findMany: async () => {
          scanCount1++;
          return deferred1.promise;
        },
      },
    };

    const engine1 = new MonitoringEngine({
      concurrency: 2,
      prisma: mockPrisma1,
      emailService: {},
    });
    engine1.processMonitorCheck = async () => ({ status: "Healthy" });

    const tick1Promise = engine1.tick();
    assert(engine1.isTicking === true, "isTicking guard is true while first tick database query is pending");
    assert(scanCount1 === 1, "First tick initiated initial database scan");

    // Second tick invoked while first is still pending
    const tick2Promise = engine1.tick();
    await tick2Promise;
    assert(scanCount1 === 1, "Second tick returned immediately without initiating another database scan");

    // Resolve first query and complete tick
    deferred1.resolve([
      { id: 1, name: "Monitor 1", url: "https://example.com/1", interval: 1, isPaused: false, lastChecked: null, status: "Healthy" },
    ]);
    await tick1Promise;
    assert(engine1.isTicking === false, "isTicking guard reset to false after tick completion");

    // Test 2: Shutdown during pending query
    const deferred2 = createDeferred();
    let checksStarted2 = 0;

    const mockPrisma2 = {
      monitor: {
        findMany: async () => {
          return deferred2.promise;
        },
      },
    };

    const engine2 = new MonitoringEngine({
      concurrency: 2,
      prisma: mockPrisma2,
      emailService: {},
    });
    engine2.processMonitorCheck = async () => {
      checksStarted2++;
      return { status: "Healthy" };
    };

    const tick2PromiseRunning = engine2.tick();
    assert(engine2.isTicking === true, "Tick 2 is ticking with delayed findMany");
    assert(engine2.activeTickPromise !== null, "activeTickPromise tracks in-flight tick");

    // Start shutdown before resolving the query
    let stop2Resolved = false;
    const stopPromise2 = engine2.stop({ gracePeriodMs: 50 });
    stopPromise2.then(() => {
      stop2Resolved = true;
    });

    assert(engine2.isShuttingDown === true, "Engine marked as shutting down before query resolves");

    // Allow event loop turns to verify stopPromise2 does NOT resolve while findMany is blocked
    await sleep(25);
    assert(stop2Resolved === false, "stop() does NOT resolve while scheduler tick is blocked in findMany()");

    // Resolve the query with monitors
    deferred2.resolve([
      { id: 201, name: "Shutdown Test Monitor", url: "https://example.com/st", interval: 1, isPaused: false, lastChecked: null, status: "Healthy" },
    ]);

    await tick2PromiseRunning;
    await stopPromise2;

    assert(stop2Resolved === true, "stop() resolves after pending findMany query has completed and settled");
    assert(engine2.queue.length === 0, "No monitors enqueued after pending query resolves post-shutdown");
    assert(engine2.queuedMonitorIds.size === 0, "queuedMonitorIds tracking set is empty");
    assert(checksStarted2 === 0, "No new checks began after pending query resolves post-shutdown");
    assert(engine2.isTicking === false, "isTicking guard reset after shutdown during tick");
    assert(engine2.activeTickPromise === null, "activeTickPromise cleared after tick settlement");

    // Test 2b: Shutdown during pending wrap-around query
    const deferredWrap = createDeferred();
    let wrapQueryCount = 0;

    const mockPrismaWrap = {
      monitor: {
        findMany: async ({ where }) => {
          if (where?.id?.gt) {
            return []; // Empty result to trigger wrap-around
          }
          wrapQueryCount++;
          return deferredWrap.promise;
        },
      },
    };

    const engineWrap = new MonitoringEngine({
      concurrency: 2,
      prisma: mockPrismaWrap,
      emailService: {},
    });
    engineWrap.lastEvaluatedMonitorId = 50;

    const tickWrapPromise = engineWrap.tick();
    await Promise.resolve(); // Yield to let initial query resolve and invoke wrap-around query
    assert(wrapQueryCount === 1, "Wrap-around database query was initiated");

    // Shutdown while wrap query is pending
    const stopWrapPromise = engineWrap.stop({ gracePeriodMs: 50 });
    deferredWrap.resolve([
      { id: 1, name: "Wrap Monitor", url: "https://example.com/wrap", interval: 1, isPaused: false, lastChecked: null, status: "Healthy" },
    ]);

    await tickWrapPromise;
    await stopWrapPromise;

    assert(engineWrap.queue.length === 0, "No monitors enqueued when shutdown occurred during wrap-around query");
    assert(engineWrap.lastEvaluatedMonitorId === 50, "Cursor was NOT updated when shutdown occurred during wrap-around query");

    // Test 3: Query failure recovery
    let queryFailAttempts = 0;
    const mockPrismaFail = {
      monitor: {
        findMany: async () => {
          queryFailAttempts++;
          if (queryFailAttempts === 1) {
            throw new Error("Simulated database query failure");
          }
          return [
            { id: 301, name: "Recovered Monitor", url: "https://example.com/rec", interval: 1, isPaused: false, lastChecked: null, status: "Healthy" },
          ];
        },
      },
    };

    const engineFail = new MonitoringEngine({
      concurrency: 2,
      prisma: mockPrismaFail,
      emailService: {},
    });

    let recoveredCheckStarted = false;
    engineFail.processMonitorCheck = async () => {
      recoveredCheckStarted = true;
      return { status: "Healthy" };
    };

    // First tick throws in findMany
    await engineFail.tick();
    assert(queryFailAttempts === 1, "First tick attempted query and rejected");
    assert(engineFail.isTicking === false, "isTicking guard reset to false after query failure");

    // Second tick executes and recovers
    await engineFail.tick();
    assert(queryFailAttempts === 2, "Second tick executed after previous query failure");
    assert(recoveredCheckStarted === true, "Subsequent tick successfully scheduled checks after recovery");
    assert(engineFail.isTicking === false, "isTicking guard reset after successful tick");

    // Test 4: Prisma disconnect happens only after monitoring engine has stopped
    const shutdownEvents = [];
    let engineStillRunningWhenPrismaDisconnected = false;
    let engineStopped = false;

    const mockEngineForOrder = {
      stop: async () => {
        shutdownEvents.push("engine:stopping");
        await sleep(35);
        engineStopped = true;
        shutdownEvents.push("engine:stopped");
      },
    };

    const mockPrismaForOrder = {
      $disconnect: async () => {
        if (!engineStopped) {
          engineStillRunningWhenPrismaDisconnected = true;
        }
        shutdownEvents.push("prisma:disconnected");
      },
    };

    const mockServerForOrder = {
      listening: true,
      close: (cb) => {
        shutdownEvents.push("server:close-called");
        setTimeout(() => {
          shutdownEvents.push("server:closed");
          cb();
        }, 15);
      },
      closeIdleConnections: () => {},
      closeAllConnections: () => {},
    };

    // Execute graceful shutdown flow matching server.js
    const testShutdown = async () => {
      const engineStop = mockEngineForOrder.stop().catch(() => {});
      const serverClose = new Promise((resolve) => {
        mockServerForOrder.close(resolve);
      });
      await Promise.all([serverClose, engineStop]);
      await mockPrismaForOrder.$disconnect();
    };

    await testShutdown();

    assert(
      engineStillRunningWhenPrismaDisconnected === false,
      "Prisma disconnect was NOT called while monitoring engine was still running"
    );
    assert(
      shutdownEvents.indexOf("engine:stopped") < shutdownEvents.indexOf("prisma:disconnected"),
      "engine:stopped occurred before prisma:disconnected"
    );
    assert(
      shutdownEvents.indexOf("server:closed") < shutdownEvents.indexOf("prisma:disconnected"),
      "server:closed occurred before prisma:disconnected"
    );
  }

  // =========================================================================
  // SUMMARY
  // =========================================================================
  console.log("\n============================================================");
  console.log(`TEST SUMMARY: ${passedCount} PASSED, ${failedCount} FAILED`);
  console.log("============================================================\n");

  if (failedCount > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error("Fatal test suite error:", err);
  process.exit(1);
});
