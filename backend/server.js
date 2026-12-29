import path from "node:path";
import { fileURLToPath } from "node:url";
import { prisma } from "./prisma.js";
import { createApp } from "./app.js";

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

const HARD_SHUTDOWN_TIMEOUT_MS = 10000;
const SHUTDOWN_GRACE_PERIOD_MS = 5000;

let isShuttingDown = false;
let shutdownPromise = null;

let created;
try {
  created = createApp({
    env: process.env,
    prisma,
    isShuttingDown: () => isShuttingDown,
  });
} catch (error) {
  console.error(`FATAL: ${error.message}`);
  process.exit(1);
}

const { app, monitoringEngine, aiAnalyst, checkMonitor, waitForActiveRequests } = created;

export async function checkAllMonitors() {
  return monitoringEngine.tick();
}

const PORT = process.env.PORT || 3000;
export let monitorInterval = null;
export const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  // Start background monitoring engine only after HTTP server binds successfully
  if (!isShuttingDown) {
    monitoringEngine.start();
    monitorInterval = monitoringEngine.schedulerTimer;
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`FATAL: Port ${PORT} is already in use (EADDRINUSE).`);
  } else {
    console.error("FATAL: HTTP server startup error:", err.message || err);
  }
  process.exit(1);
});

export async function gracefulShutdown(
  signal = "SIGTERM",
  { gracePeriodMs = SHUTDOWN_GRACE_PERIOD_MS, hardTimeoutMs = HARD_SHUTDOWN_TIMEOUT_MS, exitOnTimeout = false } = {}
) {
  if (shutdownPromise) return shutdownPromise;
  isShuttingDown = true;
  console.log(`[Server] Received ${signal}. Initiating graceful shutdown...`);

  let hardTimer = null;
  if (exitOnTimeout && hardTimeoutMs > 0) {
    hardTimer = setTimeout(() => {
      console.error(`[Server] Graceful shutdown exceeded hard timeout of ${hardTimeoutMs}ms. Forcing exit.`);
      process.exit(1);
    }, hardTimeoutMs);
    if (hardTimer.unref) {
      hardTimer.unref();
    }
  }

  shutdownPromise = (async () => {
    try {
      // 1. Stop accepting new HTTP connections and stop idle keep-alive sockets immediately
      const closeServerPromise = new Promise((resolve) => {
        if (server && server.listening) {
          server.close(() => resolve());
          if (typeof server.closeIdleConnections === "function") {
            try {
              server.closeIdleConnections();
            } catch {}
          }
        } else {
          resolve();
        }
      });

      // 2. Concurrently stop outbound monitoring engine and wait for active HTTP handlers to finish
      const engineStopPromise = (async () => {
        try {
          await monitoringEngine.stop({ gracePeriodMs });
          console.log("[MonitoringEngine] Stopped successfully.");
        } catch (err) {
          console.error("[MonitoringEngine] Shutdown error:", err.message || err);
        }
      })();

      const drainHandlersPromise = (async () => {
        const result = await waitForActiveRequests({ timeoutMs: gracePeriodMs });
        if (!result.drained) {
          console.warn(
            `[Server] ${result.remaining} active request(s)/handler(s) still running after ${gracePeriodMs}ms grace period; forcing socket close.`
          );
          if (typeof server.closeAllConnections === "function") {
            try {
              server.closeAllConnections();
            } catch {}
          }
        }
        await Promise.race([
          closeServerPromise,
          new Promise((resolve) => setTimeout(resolve, 1000)),
        ]);
        console.log("[Server] HTTP server closed.");
      })();

      await Promise.all([engineStopPromise, drainHandlersPromise]);

      // 3. Disconnect Prisma database client only after active handlers and monitoring work settle
      try {
        await prisma.$disconnect();
        console.log("[Prisma] Database disconnected.");
      } catch (err) {
        console.error("[Prisma] Disconnect error:", err.message || err);
      }
    } finally {
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
    }
  })();

  return shutdownPromise;
}

process.on("SIGTERM", () => {
  gracefulShutdown("SIGTERM", { exitOnTimeout: true }).then(() => process.exit(0));
});
process.on("SIGINT", () => {
  gracefulShutdown("SIGINT", { exitOnTimeout: true }).then(() => process.exit(0));
});

export { app, monitoringEngine, aiAnalyst, checkMonitor };
