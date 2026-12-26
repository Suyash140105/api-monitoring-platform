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

const { app, monitoringEngine, aiAnalyst, checkMonitor } = created;

export async function checkAllMonitors() {
  return monitoringEngine.tick();
}

const PORT = process.env.PORT || 3000;
export const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

// Start background monitoring engine
monitoringEngine.start();
export const monitorInterval = monitoringEngine.schedulerTimer;

export async function gracefulShutdown(signal = "SIGTERM") {
  if (shutdownPromise) return shutdownPromise;
  isShuttingDown = true;
  console.log(`[Server] Received ${signal}. Initiating graceful shutdown...`);

  shutdownPromise = (async () => {
    // 1. Initiate outbound monitoring engine shutdown immediately (timer cleared, in-flight ticks & checks stopped)
    const engineStopPromise = (async () => {
      try {
        await monitoringEngine.stop({ gracePeriodMs: 5000 });
        console.log("[MonitoringEngine] Stopped successfully.");
      } catch (err) {
        console.error("[MonitoringEngine] Shutdown error:", err.message || err);
      }
    })();

    // 2. Concurrently close inbound HTTP server with bounded timeout & forced connection cleanup
    const serverClosePromise = new Promise((resolve) => {
      if (server && server.listening) {
        let closed = false;
        const timeoutTimer = setTimeout(() => {
          if (!closed) {
            closed = true;
            console.warn("[Server] Inbound server close timed out; forcing close of remaining connections.");
            if (typeof server.closeAllConnections === "function") {
              try { server.closeAllConnections(); } catch {}
            }
            resolve();
          }
        }, 3000);

        server.close(() => {
          if (!closed) {
            closed = true;
            clearTimeout(timeoutTimer);
            resolve();
          }
        });

        if (typeof server.closeIdleConnections === "function") {
          try { server.closeIdleConnections(); } catch {}
        }
      } else {
        resolve();
      }
    }).then(() => {
      console.log("[Server] HTTP server closed.");
    });

    // 3. Await both inbound server closure and outbound monitoring engine stop
    await Promise.all([serverClosePromise, engineStopPromise]);

    // 4. Disconnect Prisma database client only after monitoring and HTTP work settle
    try {
      await prisma.$disconnect();
      console.log("[Prisma] Database disconnected.");
    } catch (err) {
      console.error("[Prisma] Disconnect error:", err.message || err);
    }
  })();

  return shutdownPromise;
}

process.on("SIGTERM", () => {
  gracefulShutdown("SIGTERM").then(() => process.exit(0));
});
process.on("SIGINT", () => {
  gracefulShutdown("SIGINT").then(() => process.exit(0));
});

export { app, monitoringEngine, aiAnalyst, checkMonitor };
