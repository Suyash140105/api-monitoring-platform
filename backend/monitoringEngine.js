import { safeHttpRequest } from "./ssrfProtection.js";
import { prisma as defaultPrisma } from "./prisma.js";
import { sendOutageAlert, sendRecoveryAlert } from "./emailService.js";

/**
 * Checks whether an error is transient and eligible for a single retry.
 *
 * Eligible transient errors:
 * - Network connection resets, refused connections, host/network unreachable.
 * - Timeouts (connection or socket request timeouts).
 *
 * NOT eligible (never retried):
 * - HTTP status errors (4xx, 5xx) - completed HTTP exchanges.
 * - SSRF rejections (forbidden destination, private IP, protocol error).
 * - URL syntax errors.
 * - Abort / cancellation errors (including engine shutdown).
 */
export function isTransientError(error) {
  if (!error) return false;

  const msg = String(error.message || "").toLowerCase();
  const code = String(error.code || "").toUpperCase();
  const name = String(error.name || "");
  const causeMsg = String(error.cause?.message || "").toLowerCase();
  const causeCode = String(error.cause?.code || "").toUpperCase();
  const causeName = String(error.cause?.name || "");

  // Abort / Cancellation errors: never retry
  if (
    name === "AbortError" ||
    causeName === "AbortError" ||
    code === "ABORT_ERR" ||
    code === "ERR_ABORTED" ||
    causeCode === "ABORT_ERR" ||
    causeCode === "ERR_ABORTED" ||
    msg.includes("aborted") ||
    msg.includes("abort") ||
    causeMsg.includes("aborted") ||
    causeMsg.includes("abort") ||
    msg.includes("shutting down") ||
    msg.includes("shutdown")
  ) {
    return false;
  }

  // SSRF and protocol rejections are definitive; never retry
  if (
    msg.includes("forbidden") ||
    msg.includes("loopback") ||
    msg.includes("private") ||
    msg.includes("reserved") ||
    msg.includes("invalid url") ||
    msg.includes("credentials in url") ||
    causeMsg.includes("forbidden") ||
    causeMsg.includes("loopback") ||
    causeMsg.includes("private") ||
    causeMsg.includes("reserved") ||
    causeMsg.includes("invalid url")
  ) {
    return false;
  }

  // Network connection failure codes (including Undici / Node fetch errors)
  const transientCodes = [
    "ECONNREFUSED",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE",
    "EAI_AGAIN",
    "ENOTFOUND",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
  ];

  if (transientCodes.includes(code) || transientCodes.includes(causeCode)) {
    return true;
  }

  // Timeout and socket closure indicators
  if (
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    causeMsg.includes("timed out") ||
    causeMsg.includes("timeout") ||
    causeMsg.includes("other side closed") ||
    causeMsg.includes("socket closed")
  ) {
    return true;
  }

  return false;
}

/**
 * Interruptible sleep supporting AbortSignal.
 */
function cancellableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      err.code = "ABORT_ERR";
      return reject(err);
    }

    let timer = null;
    let onAbort = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (onAbort && signal) {
        signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
    };

    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    if (signal) {
      onAbort = () => {
        cleanup();
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        err.code = "ABORT_ERR";
        reject(err);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Executes a monitor health check with a bounded single retry policy.
 *
 * Constraints & Guarantees:
 * - Overall deadline strictly enforced across attempts and backoff sleep.
 * - Single attempt timeout cannot be overridden by caller HTTP options.
 * - Caller-provided HTTP options are spread first, then calculated timeoutMs is applied.
 * - At most 1 retry for transient network failures or timeouts.
 * - Cancellations and abort signals are never retried.
 * - Latency reflects final attempt round-trip time.
 */
export async function executeCheckWithRetry(url, options = {}) {
  const totalBudgetMs = options.totalBudgetMs ?? 15000;
  const retryDelayMs = options.retryDelayMs ?? 1000;
  const maxRetries = options.maxRetries ?? 1;
  const httpRequestFn = options.httpRequestFn || safeHttpRequest;
  const overallDeadline = Date.now() + totalBudgetMs;

  let attempt = 0;
  let lastError = null;

  while (attempt <= maxRetries) {
    const now = Date.now();
    const remainingTotalBudget = overallDeadline - now;

    // Check overall deadline and abort signal before starting attempt
    if (remainingTotalBudget <= 0 || options.signal?.aborted) {
      if (options.signal?.aborted && !lastError) {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        err.code = "ABORT_ERR";
        lastError = err;
      } else if (remainingTotalBudget <= 0 && !lastError) {
        lastError = new Error(`Total check budget of ${totalBudgetMs}ms exceeded`);
      }
      break;
    }

    // Calculated attempt timeout: bounded by attemptTimeoutMs AND remaining total budget
    const calculatedAttemptTimeout = Math.min(
      options.attemptTimeoutMs ?? 7000,
      remainingTotalBudget
    );

    if (calculatedAttemptTimeout <= 0) {
      break;
    }

    attempt++;
    try {
      // timeoutMs is intentionally placed AFTER spreading httpOptions to prevent override
      const result = await httpRequestFn(url, {
        ...options.httpOptions,
        timeoutMs: calculatedAttemptTimeout,
        signal: options.signal,
      });

      return {
        ...result,
        attempts: attempt,
      };
    } catch (err) {
      lastError = err;

      // Only retry if eligible, not aborted, and budget remains
      const isTransient = isTransientError(err);
      const isAborted = options.signal?.aborted || err.name === "AbortError";
      const canRetry = attempt <= maxRetries && isTransient && !isAborted;

      if (!canRetry) {
        break;
      }

      // Check if overall deadline permits backoff sleep
      const timeAfterDelay = Date.now() + retryDelayMs;
      if (timeAfterDelay >= overallDeadline) {
        break;
      }

      try {
        await cancellableSleep(retryDelayMs, options.signal);
      } catch (sleepErr) {
        lastError = sleepErr;
        break;
      }
    }
  }

  // Check failed after allowed attempts
  return {
    status: "Down",
    statusCode: null,
    responseTime: null,
    lastChecked: new Date().toISOString(),
    error: lastError?.message || "Unknown error",
    attempts: attempt,
    ...(options.signal?.aborted || lastError?.name === "AbortError" ? { aborted: true } : {}),
  };
}

/**
 * Determines whether a monitor is due for an execution check.
 */
export function shouldCheckMonitor(monitor, now = Date.now()) {
  if (!monitor || monitor.isPaused) {
    return false;
  }

  const intervalMinutes = Number(monitor.interval) || 1;
  const intervalMs = intervalMinutes * 60 * 1000;
  const lastCheckedMs = monitor.lastChecked
    ? new Date(monitor.lastChecked).getTime()
    : 0;

  if (monitor.lastChecked && now - lastCheckedMs < intervalMs) {
    return false;
  }

  return true;
}

/**
 * Parses a positive integer configuration value, returning fallback if missing or invalid.
 */
function parsePositiveConfigInt(val, fallback) {
  const parsed = parseInt(val, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Resolves retry/timeout options for monitor checks from explicit overrides and environment variables.
 */
export function resolveCheckConfig({ env = process.env, timeoutMs, retryDelayMs, totalBudgetMs } = {}) {
  const resolvedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : parsePositiveConfigInt(env.MONITOR_TIMEOUT_MS, 10000);
  const resolvedRetryDelayMs =
    Number.isFinite(retryDelayMs) && retryDelayMs > 0
      ? retryDelayMs
      : parsePositiveConfigInt(env.MONITOR_RETRY_DELAY_MS, 1000);
  const resolvedTotalBudgetMs =
    Number.isFinite(totalBudgetMs) && totalBudgetMs > 0
      ? totalBudgetMs
      : Math.max(15000, resolvedTimeoutMs);

  return {
    totalBudgetMs: resolvedTotalBudgetMs,
    attemptTimeoutMs: Math.min(resolvedTimeoutMs, 7000, resolvedTotalBudgetMs),
    retryDelayMs: resolvedRetryDelayMs,
  };
}

/**
 * Monitoring Engine: manages worker concurrency, in-memory locking,
 * bounded work queue, fair database batching, atomic incident lifecycle,
 * and graceful cancellation shutdown.
 *
 * Architectural Note:
 * In-memory active locks protect against concurrent checks within a SINGLE Node.js process.
 * In a multi-instance deployment, distributed locking or a PostgreSQL partial unique index
 * on Open incidents is required.
 */
export class MonitoringEngine {
  constructor({
    concurrency = 5,
    maxQueueSize = 100,
    checkIntervalMs = 10000,
    dbBatchSize = 50,
    timeoutMs,
    retryDelayMs,
    totalBudgetMs,
    env = process.env,
    httpRequestFn,
    prisma = defaultPrisma,
    emailService = { sendOutageAlert, sendRecoveryAlert },
    aiService = null,
  } = {}) {
    this.concurrency = concurrency;
    this.maxQueueSize = maxQueueSize;
    this.checkIntervalMs = checkIntervalMs;
    this.dbBatchSize = dbBatchSize;
    this.checkConfig = resolveCheckConfig({ env, timeoutMs, retryDelayMs, totalBudgetMs });
    this.httpRequestFn = httpRequestFn;
    this.prisma = prisma;
    this.emailService = emailService;
    this.aiService = aiService;

    // Per-monitor in-memory active check locks
    this.activeMonitorIds = new Set();
    // Monitors currently enqueued waiting for a worker
    this.queuedMonitorIds = new Set();
    // In-memory FIFO queue for due monitors
    this.queue = [];
    // Currently executing worker count
    this.activeWorkers = 0;
    // Set of active check promises for graceful shutdown tracking
    this.activeCheckPromises = new Set();
    // Map of active monitor controllers for cancellation
    this.activeControllers = new Map();

    // Keyset pagination cursor for fair bounded database queries across ticks
    this.lastEvaluatedMonitorId = 0;

    this.schedulerTimer = null;
    this.isShuttingDown = false;
    this.isTicking = false;
    this.stopPromise = null;
    this.activeTickPromise = null;
  }

  /**
   * Starts the recurring background scheduler timer.
   */
  start() {
    if (this.schedulerTimer) return;
    this.isShuttingDown = false;
    this.isTicking = false;
    this.stopPromise = null;
    this.activeTickPromise = null;

    this.schedulerTimer = setInterval(async () => {
      try {
        await this.tick();
      } catch (err) {
        console.error("[MonitoringEngine] Scheduler tick error:", err.message || err);
      }
    }, this.checkIntervalMs);

    // Unref timer so it does not block test runner completion
    if (this.schedulerTimer.unref) {
      this.schedulerTimer.unref();
    }
  }

  /**
   * Single scheduler tick: queries a bounded batch of monitors using keyset pagination,
   * wraps around fairly to prevent starvation, filters due monitors, and triggers workers.
   * Does NOT block waiting for the queue to drain.
   */
  async tick() {
    if (this.isShuttingDown) return;
    // Prevent overlapping ticks
    if (this.isTicking) return;
    this.isTicking = true;

    const tickExecution = (async () => {
      try {
        // Keyset pagination using primary key index (id > lastEvaluatedMonitorId)
        // Bounded by dbBatchSize to avoid loading all monitors into memory
        let monitors = await this.prisma.monitor.findMany({
          where: {
            isPaused: false,
            ...(this.lastEvaluatedMonitorId > 0
              ? { id: { gt: this.lastEvaluatedMonitorId } }
              : {}),
          },
          take: this.dbBatchSize,
          orderBy: { id: "asc" },
          include: {
            user: {
              select: { id: true, email: true, name: true },
            },
          },
        });

        // Recheck shutdown after initial query
        if (this.isShuttingDown) {
          return;
        }

        // Fair scheduling wrap-around: if cursor reached the end of the table, reset to start
        if (monitors.length === 0 && this.lastEvaluatedMonitorId > 0) {
          monitors = await this.prisma.monitor.findMany({
            where: { isPaused: false },
            take: this.dbBatchSize,
            orderBy: { id: "asc" },
            include: {
              user: {
                select: { id: true, email: true, name: true },
              },
            },
          });
          // Recheck shutdown after wrap-around query
          if (this.isShuttingDown) {
            return;
          }
        }

        if (monitors.length > 0) {
          this.lastEvaluatedMonitorId = monitors[monitors.length - 1].id;
        } else {
          this.lastEvaluatedMonitorId = 0;
        }

        const now = Date.now();
        for (const monitor of monitors) {
          if (!shouldCheckMonitor(monitor, now)) {
            continue;
          }

          // Prevent duplicate scheduling if monitor is already checking or queued
          if (
            this.activeMonitorIds.has(monitor.id) ||
            this.queuedMonitorIds.has(monitor.id)
          ) {
            continue;
          }

          // Bounded queue check
          if (this.queue.length >= this.maxQueueSize) {
            console.warn(
              `[MonitoringEngine] Work queue full (${this.maxQueueSize} items). Deferring monitor ${monitor.id} to next tick.`
            );
            break;
          }

          this.queuedMonitorIds.add(monitor.id);
          this.queue.push(monitor);
        }

        this.drainQueue();
      } catch (err) {
        console.error(
          "[MonitoringEngine] Database query error during tick:",
          err.message || err
        );
      } finally {
        this.isTicking = false;
        if (this.activeTickPromise === tickExecution) {
          this.activeTickPromise = null;
        }
      }
    })();

    this.activeTickPromise = tickExecution;
    return tickExecution;
  }

  /**
   * Spawns worker tasks up to the concurrency limit to drain the queue.
   */
  drainQueue() {
    if (this.isShuttingDown) return;

    while (this.activeWorkers < this.concurrency && this.queue.length > 0) {
      const monitor = this.queue.shift();
      this.queuedMonitorIds.delete(monitor.id);

      // Lock monitor
      this.activeMonitorIds.add(monitor.id);
      this.activeWorkers++;

      const abortController = new AbortController();
      this.activeControllers.set(monitor.id, abortController);

      const checkPromise = this.processMonitorCheck(monitor, {
        signal: abortController.signal,
      })
        .catch((err) => {
          console.error(
            `[MonitoringEngine] Uncaught error processing monitor ${monitor.id}:`,
            err.message || err
          );
        })
        .finally(() => {
          this.activeControllers.delete(monitor.id);
          this.activeMonitorIds.delete(monitor.id);
          this.activeWorkers--;
          this.activeCheckPromises.delete(checkPromise);
          this.drainQueue();
        });

      this.activeCheckPromises.add(checkPromise);
    }
  }

  /**
   * Processes a single monitor check lifecycle:
   * HTTP probe with retry -> Atomic Prisma Transaction -> Non-blocking email alert.
   *
   * Transactional Integrity:
   * Incident creation/resolution, notification creation, monitor status/counters,
   * and CheckLog persistence succeed or roll back together in a single transaction.
   * Outage/recovery emails are only dispatched after transaction commit succeeds.
   */
  async processMonitorCheck(monitor, options = {}) {
    let result = null;

    try {
      const checkOptions = {
        ...this.checkConfig,
        ...(this.httpRequestFn ? { httpRequestFn: this.httpRequestFn } : {}),
        ...options,
      };
      result = await executeCheckWithRetry(monitor.url, checkOptions);
    } catch (err) {
      result = {
        status: "Down",
        statusCode: null,
        responseTime: null,
        lastChecked: new Date().toISOString(),
        error: err.message,
        aborted: options.signal?.aborted || err.name === "AbortError",
      };
    }

    // If cancelled due to shutdown, exit without touching the database
    if (options.signal?.aborted || result?.aborted || this.isShuttingDown) {
      return result;
    }

    const previousStatus = monitor.status;
    const currentStatus = result.status;
    let emailToSend = null;
    let newlyOpenedIncidentId = null;

    try {
      const executeTx = async (tx) => {
        // 1. Healthy -> Down: Open Incident
        if (previousStatus === "Healthy" && currentStatus === "Down") {
          const existingOpenIncident = await tx.incident.findFirst({
            where: {
              monitorId: monitor.id,
              status: "Open",
            },
          });

          if (!existingOpenIncident) {
            const newIncident = await tx.incident.create({
              data: {
                monitorId: monitor.id,
                startedAt: new Date(),
                status: "Open",
              },
            });
            newlyOpenedIncidentId = newIncident.id;

            await tx.notification.create({
              data: {
                userId: monitor.userId,
                monitorId: monitor.id,
                incidentId: newIncident.id,
                type: "INCIDENT_OPENED",
                title: "Monitor Down",
                message: `${monitor.name} is down.`,
              },
            });

            if (monitor.user?.email && this.emailService?.sendOutageAlert) {
              emailToSend = {
                type: "outage",
                to: monitor.user.email,
                monitorName: monitor.name,
                monitorUrl: monitor.url,
                startedAt: newIncident.startedAt,
              };
            }
          }
        }

        // 2. Down -> Healthy: Resolve Incident
        if (previousStatus === "Down" && currentStatus === "Healthy") {
          const openIncident = await tx.incident.findFirst({
            where: {
              monitorId: monitor.id,
              status: "Open",
            },
            orderBy: { startedAt: "desc" },
          });

          if (openIncident) {
            const resolvedIncident = await tx.incident.update({
              where: { id: openIncident.id },
              data: {
                resolvedAt: new Date(),
                status: "Resolved",
              },
            });

            await tx.notification.create({
              data: {
                userId: monitor.userId,
                monitorId: monitor.id,
                incidentId: openIncident.id,
                type: "INCIDENT_RESOLVED",
                title: "Monitor Recovered",
                message: `${monitor.name} has recovered.`,
              },
            });

            if (monitor.user?.email && this.emailService?.sendRecoveryAlert) {
              emailToSend = {
                type: "recovery",
                to: monitor.user.email,
                monitorName: monitor.name,
                monitorUrl: monitor.url,
                startedAt: openIncident.startedAt,
                resolvedAt: resolvedIncident.resolvedAt,
              };
            }
          }
        }

        // 3. Persist Monitor updates and CheckLog atomically
        const isHealthy = currentStatus === "Healthy";
        await tx.monitor.update({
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
      };

      if (typeof this.prisma?.$transaction === "function") {
        await this.prisma.$transaction(executeTx, {
          maxWait: 10000,
          timeout: 15000,
        });
      } else if (process.env.NODE_ENV === "production") {
        throw new Error(
          "[MonitoringEngine] Atomic persistence failed: Prisma $transaction is unavailable in production"
        );
      } else {
        await executeTx(this.prisma);
      }

      result.persisted = true;

      // 4. Dispatch alert emails AFTER transaction has successfully committed
      if (emailToSend) {
        try {
          if (emailToSend.type === "outage" && this.emailService?.sendOutageAlert) {
            this.emailService
              .sendOutageAlert({
                to: emailToSend.to,
                monitorName: emailToSend.monitorName,
                monitorUrl: emailToSend.monitorUrl,
                startedAt: emailToSend.startedAt,
              })
              .catch((err) =>
                console.error("[MonitoringEngine] Outage alert email error:", err.message || err)
              );
          } else if (emailToSend.type === "recovery" && this.emailService?.sendRecoveryAlert) {
            this.emailService
              .sendRecoveryAlert({
                to: emailToSend.to,
                monitorName: emailToSend.monitorName,
                monitorUrl: emailToSend.monitorUrl,
                startedAt: emailToSend.startedAt,
                resolvedAt: emailToSend.resolvedAt,
              })
              .catch((err) =>
                console.error("[MonitoringEngine] Recovery alert email error:", err.message || err)
              );
          }
        } catch (emailErr) {
          console.error("[MonitoringEngine] Failed to dispatch alert email:", emailErr.message || emailErr);
        }
      }

      // 5. Trigger non-blocking AI incident analysis AFTER transaction commit
      if (newlyOpenedIncidentId && this.aiService?.analyzeIncidentInBackground) {
        try {
          Promise.resolve(
            this.aiService.analyzeIncidentInBackground(newlyOpenedIncidentId)
          ).catch((aiErr) =>
            console.error(
              `[MonitoringEngine] Background AI analysis error for incident ${newlyOpenedIncidentId}:`,
              aiErr?.message || aiErr
            )
          );
        } catch (aiSyncErr) {
          console.error(
            `[MonitoringEngine] Failed to dispatch background AI analysis for incident ${newlyOpenedIncidentId}:`,
            aiSyncErr?.message || aiSyncErr
          );
        }
      }
    } catch (dbErr) {
      result.persisted = false;
      result.dbError = dbErr.message || String(dbErr);
      console.error(
        `[MonitoringEngine] Database transaction failed for monitor ${monitor.id}:`,
        dbErr.message || dbErr
      );
    }

    return result;
  }

  /**
   * Gracefully shuts down the monitoring engine:
   * 1. Stops scheduler interval.
   * 2. Clears unstarted queue.
   * 3. Waits up to gracePeriodMs for in-flight checks to complete.
   * 4. Aborts any remaining active checks via their AbortControllers.
   * 5. Awaits cancellation and worker cleanup before returning.
   * 6. Preserves locks and promise tracking until all requests settle.
   */
  async stop({ gracePeriodMs = 5000 } = {}) {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.isShuttingDown = true;

    this.stopPromise = (async () => {
      if (this.schedulerTimer) {
        clearInterval(this.schedulerTimer);
        this.schedulerTimer = null;
      }

      // Clear unstarted queue
      this.queue = [];
      this.queuedMonitorIds.clear();

      // Wait for any in-flight scheduler tick (including pending Prisma findMany queries) to settle
      if (this.activeTickPromise) {
        try {
          await this.activeTickPromise;
        } catch {
          // Errors in tick are caught and logged inside tick(); safely proceed
        }
      }

      // Re-clear queue in case anything was enqueued before shutdown check
      this.queue = [];
      this.queuedMonitorIds.clear();

      if (this.activeCheckPromises.size === 0) {
        this.activeMonitorIds.clear();
        this.activeControllers.clear();
        return;
      }

      // Wait up to gracePeriodMs for in-flight checks to complete naturally
      let graceTimer = null;
      const gracePromise = new Promise((resolve) => {
        graceTimer = setTimeout(resolve, gracePeriodMs);
      });

      const waitActive = () => Promise.allSettled(Array.from(this.activeCheckPromises));
      await Promise.race([waitActive(), gracePromise]);
      if (graceTimer) clearTimeout(graceTimer);

      // If checks are still active after grace period, abort them
      if (this.activeCheckPromises.size > 0) {
        for (const [monitorId, controller] of this.activeControllers.entries()) {
          try {
            const abortErr = new Error("Monitoring engine stopped");
            abortErr.name = "AbortError";
            controller.abort(abortErr);
          } catch {
            // Ignore
          }
        }

        // Wait for all aborted in-flight checks to cleanly finish settling
        await waitActive();
      }

      // Clean up tracking only after all requests have completely finished
      this.activeMonitorIds.clear();
      this.activeCheckPromises.clear();
      this.activeControllers.clear();
    })();

    return this.stopPromise;
  }

  getStatus() {
    return {
      activeChecks: this.activeMonitorIds.size,
      queuedChecks: this.queue.length,
      activeWorkers: this.activeWorkers,
      isShuttingDown: this.isShuttingDown,
      isTicking: this.isTicking,
      hasActiveTick: this.activeTickPromise !== null,
      lastEvaluatedMonitorId: this.lastEvaluatedMonitorId,
    };
  }
}
