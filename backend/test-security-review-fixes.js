import http from "node:http";
import https from "node:https";
import express from "express";
import cors from "cors";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import {
  isValidOrigin,
  parseAndValidateAllowedOrigins,
  resolveAllowedOrigins,
  parseTrustProxy,
} from "./securityUtils.js";
import { createRateLimiter } from "./rateLimiter.js";
import {
  safeHttpRequest,
  validateMonitorUrl,
  isPrivateOrReservedIP,
} from "./ssrfProtection.js";

let passedCount = 0;
let failedCount = 0;

function assert(condition, testName, details = "") {
  if (!condition) {
    failedCount++;
    console.error(`❌ FAIL: ${testName} ${details ? `(${details})` : ""}`);
    throw new Error(`Assertion failed: ${testName}`);
  } else {
    passedCount++;
    console.log(`✅ PASS: ${testName}`);
  }
}

/**
 * Creates a mock HTTP response stream with given statusCode and headers.
 */
function createMockClientModule(responseHandlers) {
  let callIndex = 0;
  return {
    request: (options, callback) => {
      const emitter = new EventEmitter();
      emitter.destroy = (err) => {
        emitter.emit("error", err || new Error("Destroyed"));
      };
      emitter.end = () => {
        process.nextTick(() => {
          const handler = Array.isArray(responseHandlers)
            ? responseHandlers[callIndex++]
            : responseHandlers;

          if (handler instanceof Error) {
            emitter.emit("error", handler);
            return;
          }

          if (handler && handler.error) {
            emitter.emit("error", handler.error);
            return;
          }

          const statusCode = handler?.statusCode ?? 200;
          const headers = handler?.headers ?? {};

          const resStream = new Readable({
            read() {
              this.push(null);
            },
          });
          resStream.statusCode = statusCode;
          resStream.headers = headers;

          callback(resStream);
        });
      };
      return emitter;
    },
  };
}

async function runReviewFixesTests() {
  console.log("\n============================================================");
  console.log("       PHASE 1.1: SECURITY REVIEW FIXES VERIFICATION");
  console.log("============================================================\n");

  // =========================================================================
  // TASK 1: CORS CONFIGURATION TESTS
  // =========================================================================
  console.log("--- [TASK 1] CORS Configuration ---");
  {
    // 1. Development localhost defaults
    const devDefault = resolveAllowedOrigins({ NODE_ENV: "development" });
    assert(
      devDefault.isValid === true &&
        devDefault.origins.includes("http://localhost:5173") &&
        devDefault.origins.includes("http://127.0.0.1:5173"),
      "Task 1.1: Development environment includes localhost defaults automatically"
    );

    const devMerged = resolveAllowedOrigins({
      NODE_ENV: "development",
      ALLOWED_ORIGINS: "https://my-preview.dev",
    });
    assert(
      devMerged.isValid === true &&
        devMerged.origins.includes("http://localhost:5173") &&
        devMerged.origins.includes("https://my-preview.dev"),
      "Task 1.2: Development environment merges configured origin with localhost defaults"
    );

    // 2. Production with valid configured origins
    const prodValid = resolveAllowedOrigins({
      NODE_ENV: "production",
      ALLOWED_ORIGINS: "https://pulsemonitor.dev, https://app.pulsemonitor.dev:8443",
    });
    assert(
      prodValid.isValid === true &&
        prodValid.origins.length === 2 &&
        prodValid.origins.includes("https://pulsemonitor.dev") &&
        prodValid.origins.includes("https://app.pulsemonitor.dev:8443") &&
        !prodValid.origins.includes("http://localhost:5173") &&
        !prodValid.origins.includes("http://127.0.0.1:5173"),
      "Task 1.3: Production uses strictly configured origins and NEVER includes localhost defaults"
    );

    // 2b. Backward compatibility with legacy CORS_ORIGIN
    const prodLegacy = resolveAllowedOrigins({
      NODE_ENV: "production",
      CORS_ORIGIN: "https://legacy.pulsemonitor.dev",
    });
    assert(
      prodLegacy.isValid === true &&
        prodLegacy.origins.length === 1 &&
        prodLegacy.origins.includes("https://legacy.pulsemonitor.dev") &&
        !prodLegacy.origins.includes("http://localhost:5173"),
      "Task 1.3b: Production accepts legacy CORS_ORIGIN without localhost defaults"
    );

    const prodPrecedence = resolveAllowedOrigins({
      NODE_ENV: "production",
      ALLOWED_ORIGINS: "https://canonical.pulsemonitor.dev",
      CORS_ORIGIN: "https://legacy.pulsemonitor.dev",
    });
    assert(
      prodPrecedence.isValid === true &&
        prodPrecedence.origins.includes("https://canonical.pulsemonitor.dev") &&
        !prodPrecedence.origins.includes("https://legacy.pulsemonitor.dev"),
      "Task 1.3c: ALLOWED_ORIGINS takes precedence over legacy CORS_ORIGIN"
    );

    // 3. Production without configured origins fails fast
    const prodMissing = resolveAllowedOrigins({ NODE_ENV: "production" });
    assert(
      prodMissing.isValid === false && prodMissing.error.includes("required"),
      "Task 1.4: Production without ALLOWED_ORIGINS or CORS_ORIGIN fails fast"
    );

    const prodEmpty = resolveAllowedOrigins({ NODE_ENV: "production", ALLOWED_ORIGINS: "   ", CORS_ORIGIN: "   " });
    assert(
      prodEmpty.isValid === false,
      "Task 1.5: Production with empty whitespace ALLOWED_ORIGINS/CORS_ORIGIN fails fast"
    );

    // 4. Invalid origin configuration rejected
    assert(isValidOrigin("https://example.com/api") === false, "Task 1.6: Reject origin containing path");
    assert(isValidOrigin("https://example.com?v=1") === false, "Task 1.7: Reject origin containing query string");
    assert(isValidOrigin("https://example.com/") === false, "Task 1.8: Reject origin containing trailing slash");
    assert(isValidOrigin("*") === false, "Task 1.9: Reject wildcard origin (*)");
    assert(isValidOrigin("null") === false, "Task 1.10: Reject null origin");
    assert(isValidOrigin("ftp://example.com") === false, "Task 1.11: Reject non-http/https protocol origin");
    assert(isValidOrigin("http://user:pass@example.com") === false, "Task 1.12: Reject origin with credentials");

    const invalidProd = resolveAllowedOrigins({
      NODE_ENV: "production",
      ALLOWED_ORIGINS: "https://valid.com, https://invalid.com/path",
    });
    assert(
      invalidProd.isValid === false && invalidProd.error.includes("Invalid origin"),
      "Task 1.13: Production with invalid origin entry fails fast"
    );

    // 5. Live Express requests from allowed and disallowed origins
    const corsApp = express();
    const testOrigins = ["https://allowed.pulsemonitor.dev"];
    corsApp.use(
      cors({
        origin: (origin, callback) => {
          if (!origin) return callback(null, true);
          if (testOrigins.includes(origin)) return callback(null, true);
          const corsErr = new Error("CORS origin not allowed");
          corsErr.status = 403;
          return callback(corsErr, false);
        },
        credentials: true,
      })
    );
    corsApp.get("/test", (req, res) => res.json({ ok: true }));
    corsApp.use((err, req, res, next) => {
      res.status(err.status || 500).json({ error: err.message });
    });

    const corsServer = http.createServer(corsApp);
    await new Promise((r) => corsServer.listen(0, r));
    const corsPort = corsServer.address().port;

    try {
      // Allowed origin
      const allowedRes = await fetch(`http://localhost:${corsPort}/test`, {
        headers: { Origin: "https://allowed.pulsemonitor.dev" },
      });
      assert(
        allowedRes.status === 200 &&
          allowedRes.headers.get("access-control-allow-origin") === "https://allowed.pulsemonitor.dev",
        "Task 1.14: Request from allowed origin succeeds with Access-Control-Allow-Origin header"
      );

      // Disallowed origin
      const disallowedRes = await fetch(`http://localhost:${corsPort}/test`, {
        headers: { Origin: "https://evil-attacker.com" },
      });
      assert(
        disallowedRes.status === 403,
        "Task 1.15: Request from disallowed origin is rejected with 403 Forbidden"
      );

      // No origin (direct server/curl)
      const noOriginRes = await fetch(`http://localhost:${corsPort}/test`);
      assert(noOriginRes.status === 200, "Task 1.16: Request without origin header is allowed");
    } finally {
      corsServer.close();
    }
  }

  // =========================================================================
  // TASK 2: REVERSE PROXY & RATE LIMITING TESTS
  // =========================================================================
  console.log("\n--- [TASK 2] Reverse Proxy & Rate Limiting ---");
  {
    // 1. Invalid TRUST_PROXY configuration rejected
    assert(parseTrustProxy("true").isValid === false, 'Task 2.1: Reject unconditional "trust proxy = true"');
    assert(parseTrustProxy("-1").isValid === false, "Task 2.2: Reject negative trust proxy hops");
    assert(parseTrustProxy("abc").isValid === false, "Task 2.3: Reject non-numeric string trust proxy");
    assert(parseTrustProxy("1.5").isValid === false, "Task 2.4: Reject floating point trust proxy hops");
    assert(parseTrustProxy("99").isValid === false, "Task 2.5: Reject excessive hop count (>20)");

    // 2. Valid TRUST_PROXY configuration parsed
    assert(parseTrustProxy(undefined).trustProxy === false, "Task 2.6: Unset TRUST_PROXY defaults to false (0 hops)");
    assert(parseTrustProxy("").trustProxy === false, "Task 2.7: Empty TRUST_PROXY defaults to false (0 hops)");
    assert(parseTrustProxy("false").trustProxy === false, 'Task 2.8: String "false" disables proxy trust');
    assert(parseTrustProxy("0").trustProxy === false, 'Task 2.9: String "0" disables proxy trust');
    assert(parseTrustProxy("1").trustProxy === 1, 'Task 2.10: String "1" sets trust proxy = 1 hop');
    assert(parseTrustProxy("2").trustProxy === 2, 'Task 2.11: String "2" sets trust proxy = 2 hops');

    // 3. Spoofed forwarding headers when proxy trust is disabled
    const noProxyApp = express();
    noProxyApp.set("trust proxy", false);
    let capturedIpNoProxy = null;
    noProxyApp.get("/ip", (req, res) => {
      capturedIpNoProxy = req.ip;
      res.json({ ip: req.ip });
    });
    const noProxyServer = http.createServer(noProxyApp);
    await new Promise((r) => noProxyServer.listen(0, r));
    const noProxyPort = noProxyServer.address().port;

    try {
      await fetch(`http://localhost:${noProxyPort}/ip`, {
        headers: { "X-Forwarded-For": "203.0.113.195, 198.51.100.2" },
      });
      assert(
        capturedIpNoProxy === "127.0.0.1" || capturedIpNoProxy === "::1" || capturedIpNoProxy === "::ffff:127.0.0.1",
        "Task 2.12: Spoofed X-Forwarded-For is ignored when trust proxy is disabled (uses real socket IP)"
      );
    } finally {
      noProxyServer.close();
    }

    // 4. Requests behind a correctly configured proxy (trust proxy = 1)
    const proxyApp = express();
    proxyApp.set("trust proxy", 1);
    const proxyLimiter = createRateLimiter({
      windowMs: 60 * 1000,
      max: 2,
      message: "Proxy rate limit exceeded",
    });
    let capturedIpProxy = null;
    proxyApp.get("/rate-test", proxyLimiter, (req, res) => {
      capturedIpProxy = req.ip;
      res.json({ ip: req.ip });
    });

    const proxyServer = http.createServer(proxyApp);
    await new Promise((r) => proxyServer.listen(0, r));
    const proxyPort = proxyServer.address().port;

    try {
      // Client A through proxy
      const resA1 = await fetch(`http://localhost:${proxyPort}/rate-test`, {
        headers: { "X-Forwarded-For": "198.51.100.55" },
      });
      assert(resA1.status === 200 && capturedIpProxy === "198.51.100.55", "Task 2.13: Correctly resolves client IP from 1-hop reverse proxy");

      // Client A request 2
      const resA2 = await fetch(`http://localhost:${proxyPort}/rate-test`, {
        headers: { "X-Forwarded-For": "198.51.100.55" },
      });
      assert(resA2.status === 200, "Task 2.14: Client A second request within limit succeeds");

      // Client A request 3 triggers 429
      const resA3 = await fetch(`http://localhost:${proxyPort}/rate-test`, {
        headers: { "X-Forwarded-For": "198.51.100.55" },
      });
      assert(resA3.status === 429, "Task 2.15: Client A throttled with 429 after exceeding limit");

      // Client B from different IP behind SAME proxy is NOT blocked
      const resB1 = await fetch(`http://localhost:${proxyPort}/rate-test`, {
        headers: { "X-Forwarded-For": "198.51.100.99" },
      });
      assert(
        resB1.status === 200,
        "Task 2.16: Client B with different client IP is NOT affected by Client A's rate limit"
      );

      // Verify spoofed chain with trust proxy = 1 ignores spoofed front IP
      await fetch(`http://localhost:${proxyPort}/rate-test`, {
        headers: { "X-Forwarded-For": "spoofed.client.ip, 198.51.100.77" },
      });
      assert(
        capturedIpProxy === "198.51.100.77",
        "Task 2.17: Trust proxy = 1 hops only trusts immediate upstream proxy and ignores spoofed client prefix"
      );
    } finally {
      proxyServer.close();
    }
  }

  // =========================================================================
  // TASK 3: IPV4/IPV6 CONNECTION FALLBACK TESTS
  // =========================================================================
  console.log("\n--- [TASK 3] IPv4/IPv6 Connection Fallback ---");
  {
    // 1. IPv6 connection failure followed by successful IPv4 fallback
    const attemptedIps = [];
    const fallbackClient = {
      request: (options, callback) => {
        attemptedIps.push(options.host);
        const emitter = new EventEmitter();
        emitter.destroy = (err) => emitter.emit("error", err || new Error("Destroyed"));
        emitter.end = () => {
          process.nextTick(() => {
            // First candidate (IPv6) fails with network unreachable error
            if (options.host.includes(":")) {
              const netErr = new Error("connect ENETUNREACH 2606:4700::1");
              netErr.code = "ENETUNREACH";
              emitter.emit("error", netErr);
              return;
            }

            // Second candidate (IPv4) succeeds
            const stream = new Readable({ read() { this.push(null); } });
            stream.statusCode = 200;
            stream.headers = {};
            callback(stream);
          });
        };
        return emitter;
      },
    };

    const fallbackRes = await safeHttpRequest("https://fallback-test.pulsemonitor.dev", {
      dnsLookupFn: async () => [
        { address: "2606:4700::1", family: 6 },
        { address: "93.184.215.14", family: 4 },
      ],
      clientModule: fallbackClient,
      preferIPv4: false, // Ensure IPv6 is tried first to verify fallback
      timeoutMs: 5000,
    });

    assert(
      fallbackRes.status === "Healthy" &&
        fallbackRes.connectedIp === "93.184.215.14" &&
        attemptedIps.length === 2 &&
        attemptedIps[0] === "2606:4700::1" &&
        attemptedIps[1] === "93.184.215.14",
      "Task 3.1: IPv6 connection failure cleanly falls back to validated IPv4 address"
    );

    // 2. Successful IPv6 connection
    const ipv6SuccessClient = createMockClientModule({ statusCode: 200 });
    const ipv6Res = await safeHttpRequest("https://ipv6-only.pulsemonitor.dev", {
      dnsLookupFn: async () => [{ address: "2606:4700::1", family: 6 }],
      clientModule: ipv6SuccessClient,
      timeoutMs: 5000,
    });
    assert(
      ipv6Res.status === "Healthy" && ipv6Res.connectedIp === "2606:4700::1",
      "Task 3.2: Direct safe IPv6 connection succeeds when reachable"
    );

    // 3. Rejection of private or reserved IPv4 and IPv6 addresses
    const privateAddrs = [
      "10.0.0.1",
      "127.0.0.1",
      "192.168.1.1",
      "172.16.0.1",
      "169.254.169.254",
      "::1",
      "fe80::1",
      "fc00::1",
      "::ffff:127.0.0.1",
      "2001:db8::1",
    ];

    for (const addr of privateAddrs) {
      const check = isPrivateOrReservedIP(addr);
      assert(check.blocked === true, `Task 3.3: Rejects reserved address: ${addr}`);
    }

    // 4. No connection attempt to an unvalidated address
    let connectionWasAttempted = false;
    const probeClient = {
      request: () => {
        connectionWasAttempted = true;
        throw new Error("Connection should NOT have been attempted!");
      },
    };

    let ssrfErrorCaught = null;
    try {
      await safeHttpRequest("https://mixed-results.pulsemonitor.dev", {
        dnsLookupFn: async () => [
          { address: "93.184.215.14", family: 4 },
          { address: "127.0.0.1", family: 4 }, // Forbidden private IP in DNS set
        ],
        clientModule: probeClient,
        timeoutMs: 5000,
      });
    } catch (err) {
      ssrfErrorCaught = err;
    }

    assert(
      ssrfErrorCaught !== null && connectionWasAttempted === false,
      "Task 3.4: Rejects destination if ANY DNS record is private; no connection attempted"
    );

    // 5. TLS verification remains enabled (SNI passed, certificate verification active)
    let capturedReqOptions = null;
    const tlsInspectClient = {
      request: (options, callback) => {
        capturedReqOptions = options;
        const emitter = new EventEmitter();
        emitter.destroy = (err) => emitter.emit("error", err || new Error("Destroyed"));
        emitter.end = () => {
          process.nextTick(() => {
            const stream = new Readable({ read() { this.push(null); } });
            stream.statusCode = 200;
            stream.headers = {};
            callback(stream);
          });
        };
        return emitter;
      },
    };

    await safeHttpRequest("https://api.mysecurehost.com/v1/health", {
      dnsLookupFn: async () => [{ address: "93.184.215.14", family: 4 }],
      clientModule: tlsInspectClient,
      timeoutMs: 5000,
    });

    assert(
      capturedReqOptions !== null &&
        capturedReqOptions.servername === "api.mysecurehost.com" &&
        capturedReqOptions.rejectUnauthorized !== false,
      "Task 3.5: TLS SNI is set to original hostname and rejectUnauthorized is NEVER disabled"
    );
  }

  // =========================================================================
  // TASK 4: CORRECT HTTP HEALTH CLASSIFICATION TESTS
  // =========================================================================
  console.log("\n--- [TASK 4] Correct HTTP Health Classification ---");
  {
    const dummyLookup = async () => [{ address: "93.184.215.14", family: 4 }];

    // 1. HTTP 200 -> Healthy
    const res200 = await safeHttpRequest("https://test.pulsemonitor.dev/200", {
      dnsLookupFn: dummyLookup,
      clientModule: createMockClientModule({ statusCode: 200 }),
    });
    assert(res200.status === "Healthy" && res200.statusCode === 200, "Task 4.1: HTTP 200 classified as Healthy");

    // 2. HTTP 204 -> Healthy
    const res204 = await safeHttpRequest("https://test.pulsemonitor.dev/204", {
      dnsLookupFn: dummyLookup,
      clientModule: createMockClientModule({ statusCode: 204 }),
    });
    assert(res204.status === "Healthy" && res204.statusCode === 204, "Task 4.2: HTTP 204 classified as Healthy");

    // 3. HTTP 301 without Location -> Down
    const res301NoLoc = await safeHttpRequest("https://test.pulsemonitor.dev/301", {
      dnsLookupFn: dummyLookup,
      clientModule: createMockClientModule({ statusCode: 301, headers: {} }),
    });
    assert(res301NoLoc.status === "Down" && res301NoLoc.statusCode === 301, "Task 4.3: HTTP 301 without Location classified as Down");

    // 4. HTTP 304 -> Down (Not Modified is not Healthy when terminal)
    const res304 = await safeHttpRequest("https://test.pulsemonitor.dev/304", {
      dnsLookupFn: dummyLookup,
      clientModule: createMockClientModule({ statusCode: 304 }),
    });
    assert(res304.status === "Down" && res304.statusCode === 304, "Task 4.4: Terminal HTTP 304 classified as Down");

    // 5. HTTP 404 -> Down
    const res404 = await safeHttpRequest("https://test.pulsemonitor.dev/404", {
      dnsLookupFn: dummyLookup,
      clientModule: createMockClientModule({ statusCode: 404 }),
    });
    assert(res404.status === "Down" && res404.statusCode === 404, "Task 4.5: HTTP 404 classified as Down");

    // 6. HTTP 500 -> Down
    const res500 = await safeHttpRequest("https://test.pulsemonitor.dev/500", {
      dnsLookupFn: dummyLookup,
      clientModule: createMockClientModule({ statusCode: 500 }),
    });
    assert(res500.status === "Down" && res500.statusCode === 500, "Task 4.6: HTTP 500 classified as Down");

    // 7. Successful redirect to valid public destination -> Healthy
    const redirectSuccessClient = createMockClientModule([
      { statusCode: 302, headers: { location: "https://redirect-dest.pulsemonitor.dev/final" } },
      { statusCode: 200, headers: {} },
    ]);
    const resRedirect = await safeHttpRequest("https://redirect-init.pulsemonitor.dev/start", {
      dnsLookupFn: dummyLookup,
      clientModule: redirectSuccessClient,
    });
    assert(
      resRedirect.status === "Healthy" && resRedirect.statusCode === 200,
      "Task 4.7: Successful redirect followed to public 200 is classified as Healthy"
    );

    // 8. Redirect to blocked private destination -> Down
    const redirectToPrivateClient = createMockClientModule([
      { statusCode: 302, headers: { location: "http://127.0.0.1:5432/internal" } },
    ]);
    let redirectBlockCaught = null;
    try {
      await safeHttpRequest("https://redirect-init.pulsemonitor.dev/evil", {
        dnsLookupFn: dummyLookup,
        clientModule: redirectToPrivateClient,
      });
    } catch (err) {
      redirectBlockCaught = err;
    }
    assert(
      redirectBlockCaught !== null && (redirectBlockCaught.message.includes("forbidden") || redirectBlockCaught.message.includes("Loopback")),
      "Task 4.8: Redirect targeting private/internal IP is caught and rejected by SSRF protection"
    );
  }

  console.log("\n============================================================");
  console.log(`🎉 ALL PHASE 1.1 TESTS COMPLETED: ${passedCount} PASSED, ${failedCount} FAILED`);
  console.log("============================================================\n");
}

runReviewFixesTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
