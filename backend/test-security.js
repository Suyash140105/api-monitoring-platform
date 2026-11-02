import { spawn } from "node:child_process";
import http from "node:http";
import jwt from "jsonwebtoken";
import {
  isPrivateOrReservedIP,
  isForbiddenHostname,
  validateMonitorUrl,
  safeHttpRequest,
} from "./ssrfProtection.js";
import {
  validateMonitorInput,
  validateRegisterInput,
  validateLoginInput,
  parsePositiveInt,
} from "./securityUtils.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function runSecurityTestSuite() {
  console.log("\n============================================================");
  console.log("       PULSEMONITOR SECURITY HARDENING VERIFICATION");
  console.log("============================================================\n");

  const TEST_PORT = 3111;
  const BASE_URL = `http://localhost:${TEST_PORT}`;

  // Start the hardened server on TEST_PORT
  console.log(`Starting backend server on port ${TEST_PORT}...`);
  const serverProc = spawn("node", ["server.js"], {
    cwd: "C:\\Users\\Shree\\Desktop\\api-monitoring-platform\\backend",
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      ALLOWED_ORIGINS: "http://localhost:5173",
    },
    stdio: "pipe",
  });

  serverProc.stdout.on("data", (d) => {
    console.log("[SERVER]", d.toString().trim());
  });
  serverProc.stderr.on("data", (d) => {
    console.error("[SERVER ERR]", d.toString().trim());
  });

  // Give server 2.5 seconds to initialize
  await sleep(2500);

  try {
    // Verify server health
    const healthRes = await fetch(`${BASE_URL}/api/health`);
    assert(healthRes.status === 200, "Server health check returns 200 OK");

    // =========================================================================
    // TEST SUITE 1: VALID PUBLIC URLS
    // =========================================================================
    console.log("\n--- [Suite 1] Valid Public URLs ---");
    {
      const res1 = await validateMonitorUrl("https://example.com");
      assert(res1.isValid === true, "validateMonitorUrl: https://example.com is valid");

      const res2 = await validateMonitorUrl("http://example.com/api/status?v=1");
      assert(res2.isValid === true, "validateMonitorUrl: http://example.com/api/status?v=1 is valid");

      // Test live safeHttpRequest against public example.com
      const checkRes = await safeHttpRequest("https://example.com", { timeoutMs: 5000 });
      assert(
        checkRes.status === "Healthy" && checkRes.statusCode === 200,
        "safeHttpRequest: successfully connects to public https://example.com"
      );
      assert(
        typeof checkRes.responseTime === "number" && checkRes.responseTime > 0,
        "safeHttpRequest: records numeric responseTime"
      );
    }

    // =========================================================================
    // TEST SUITE 2: LOCALHOST AND PRIVATE IP REJECTION
    // =========================================================================
    console.log("\n--- [Suite 2] Localhost and Private IP Rejection ---");
    {
      const forbiddenTargets = [
        "http://localhost:3000",
        "http://localhost:8080/metrics",
        "http://127.0.0.1:3000",
        "http://127.0.0.2",
        "http://127.255.255.254",
        "http://0.0.0.0:80",
        "http://10.0.0.1/admin",
        "http://10.255.255.255",
        "http://172.16.0.1",
        "http://172.31.255.255",
        "http://192.168.0.1/router",
        "http://192.168.1.254",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.64.0.1",
        "http://100.127.255.254",
      ];

      for (const target of forbiddenTargets) {
        const valRes = await validateMonitorUrl(target);
        assert(
          valRes.isValid === false,
          `Reject SSRF destination: ${target}`,
          valRes.error
        );
      }
    }

    // =========================================================================
    // TEST SUITE 3: IPV4 AND IPV6 EDGE CASES & UNUSUAL REPRESENTATIONS
    // =========================================================================
    console.log("\n--- [Suite 3] IPv4 & IPv6 Edge Cases & Representations ---");
    {
      const edgeCases = [
        { url: "http://0x7f000001/", label: "Hex IPv4 (127.0.0.1)" },
        { url: "http://0177.0.0.1/", label: "Octal IPv4 (127.0.0.1)" },
        { url: "http://2130706433/", label: "Integer/Dword IPv4 (127.0.0.1)" },
        { url: "http://2852039166/", label: "Integer/Dword IPv4 (169.254.169.254)" },
        { url: "http://[::1]/", label: "IPv6 Loopback ([::1])" },
        { url: "http://[::]/", label: "IPv6 Unspecified ([::])" },
        { url: "http://[fe80::1]/", label: "IPv6 Link-Local ([fe80::1])" },
        { url: "http://[fc00::1]/", label: "IPv6 Unique Local ([fc00::1])" },
        { url: "http://[fd12:3456:789a::1]/", label: "IPv6 Unique Local ([fd12:...])" },
        { url: "http://[::ffff:127.0.0.1]/", label: "IPv4-mapped IPv6 Loopback" },
        { url: "http://[::ffff:7f00:1]/", label: "IPv4-mapped IPv6 Hex Loopback" },
        { url: "http://[::ffff:192.168.1.1]/", label: "IPv4-mapped IPv6 Private" },
        { url: "http://[::ffff:169.254.169.254]/", label: "IPv4-mapped IPv6 Metadata" },
        { url: "http://[ff02::1]/", label: "IPv6 Multicast" },
        { url: "http://metadata.google.internal/computeMetadata/v1/", label: "GCP Cloud Metadata hostname" },
        { url: "http://instance-data/latest/meta-data/", label: "AWS Instance-data hostname" },
      ];

      for (const { url, label } of edgeCases) {
        const valRes = await validateMonitorUrl(url);
        assert(valRes.isValid === false, `Reject edge case: ${label}`, valRes.error);
      }
    }

    // =========================================================================
    // TEST SUITE 4: DNS RESOLVING TO PRIVATE ADDRESSES
    // =========================================================================
    console.log("\n--- [Suite 4] DNS Resolving to Private Addresses ---");
    {
      // nip.io and localtest.me resolve to 127.0.0.1 via public DNS
      const dnsRebindingDomains = [
        "http://127.0.0.1.nip.io",
        "http://10.0.0.1.nip.io",
        "http://192.168.1.1.nip.io",
      ];

      for (const domain of dnsRebindingDomains) {
        const res = await validateMonitorUrl(domain);
        assert(
          res.isValid === false,
          `Reject domain resolving to private IP: ${domain}`,
          res.error
        );
      }
    }

    // =========================================================================
    // TEST SUITE 5: REDIRECTS TO PRIVATE ADDRESSES
    // =========================================================================
    console.log("\n--- [Suite 5] Redirects to Private Addresses ---");
    {
      // Spin up an isolated redirect server on an ephemeral port
      const redirectTargetServer = http.createServer((req, res) => {
        if (req.url === "/redirect-to-private") {
          res.writeHead(302, { Location: "http://127.0.0.1:5432/sensitive" });
          res.end();
        } else if (req.url === "/redirect-to-metadata") {
          res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
          res.end();
        } else {
          res.writeHead(200);
          res.end("OK");
        }
      });

      await new Promise((resolve) => redirectTargetServer.listen(0, resolve));
      const redirectPort = redirectTargetServer.address().port;

      try {
        // Attempt safeHttpRequest following redirect to private destination
        let caughtError = null;
        try {
          await safeHttpRequest(`http://127.0.0.1:${redirectPort}/redirect-to-private`);
        } catch (err) {
          caughtError = err;
        }
        assert(
          caughtError !== null && (caughtError.message.includes("forbidden") || caughtError.message.includes("Loopback")),
          "safeHttpRequest rejects request targeting / redirecting to private IP"
        );

        // Attempt redirect targeting cloud metadata
        let caughtMetadata = null;
        try {
          await safeHttpRequest(`http://127.0.0.1:${redirectPort}/redirect-to-metadata`);
        } catch (err) {
          caughtMetadata = err;
        }
        assert(
          caughtMetadata !== null,
          "safeHttpRequest rejects request targeting / redirecting to cloud metadata"
        );
      } finally {
        redirectTargetServer.close();
      }
    }

    // =========================================================================
    // TEST SUITE 6: AUTHENTICATION & INVALID JWT
    // =========================================================================
    console.log("\n--- [Suite 6] Authentication & Invalid JWT ---");
    {
      // 1. Missing token
      const noAuthRes = await fetch(`${BASE_URL}/api/monitors`);
      assert(noAuthRes.status === 401, "Reject request with missing Authorization header (401)");

      // 2. Malformed token
      const malformedRes = await fetch(`${BASE_URL}/api/monitors`, {
        headers: { Authorization: "Bearer this-is-not-a-valid-jwt" },
      });
      assert(malformedRes.status === 401, "Reject malformed JWT token (401)");

      // 3. Token signed with wrong secret
      const wrongSecretToken = jwt.sign(
        { userId: 1, email: "test@example.com" },
        "wrong-secret-key-that-does-not-match-jwt-secret-here",
        { algorithm: "HS256" }
      );
      const wrongSecretRes = await fetch(`${BASE_URL}/api/monitors`, {
        headers: { Authorization: `Bearer ${wrongSecretToken}` },
      });
      assert(wrongSecretRes.status === 401, "Reject token signed with wrong secret (401)");

      // 4. Token signed with 'none' algorithm
      const noneToken = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJ1c2VySWQiOjEsImVtYWlsIjoidGVzdEBleGFtcGxlLmNvbSJ9.";
      const noneRes = await fetch(`${BASE_URL}/api/monitors`, {
        headers: { Authorization: `Bearer ${noneToken}` },
      });
      assert(noneRes.status === 401, "Reject token with 'none' algorithm (401)");

      // 5. Expired token
      const JWT_SECRET = process.env.JWT_SECRET || "pulsemonitor_jwt_dev_secret_key_2026";
      const expiredToken = jwt.sign(
        { userId: 1, email: "test@example.com" },
        JWT_SECRET,
        { expiresIn: "-10s", algorithm: "HS256" }
      );
      const expiredRes = await fetch(`${BASE_URL}/api/monitors`, {
        headers: { Authorization: `Bearer ${expiredToken}` },
      });
      assert(expiredRes.status === 401, "Reject expired JWT token (401)");
    }

    // =========================================================================
    // TEST SUITE 7: UNAUTHORIZED CROSS-USER ACCESS
    // =========================================================================
    console.log("\n--- [Suite 7] Unauthorized Cross-User Access & Ownership ---");
    {
      const rand = Math.floor(Math.random() * 100000);
      const user1Email = `sec_user1_${rand}@example.com`;
      const user2Email = `sec_user2_${rand}@example.com`;
      const password = "StrongPassword123!";

      // Register User 1
      const reg1 = await fetch(`${BASE_URL}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "User One", email: user1Email, password }),
      });
      const reg1Text = await reg1.text();
      assert(reg1.status === 201, "User 1 registered successfully", `Status: ${reg1.status}, Body: ${reg1Text}`);

      // Login User 1
      const login1 = await fetch(`${BASE_URL}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: user1Email, password }),
      });
      const data1 = await login1.json();
      const token1 = data1.token;
      assert(Boolean(token1), "User 1 login successful and token received");

      // Register User 2
      const reg2 = await fetch(`${BASE_URL}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "User Two", email: user2Email, password }),
      });
      assert(reg2.status === 201, "User 2 registered successfully");

      // Login User 2
      const login2 = await fetch(`${BASE_URL}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: user2Email, password }),
      });
      const data2 = await login2.json();
      const token2 = data2.token;
      assert(Boolean(token2), "User 2 login successful and token received");

      // User 1 creates a monitor with a valid public URL
      const createRes = await fetch(`${BASE_URL}/api/monitors`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token1}`,
        },
        body: JSON.stringify({
          name: "User1 Public API",
          url: "https://example.com",
          interval: 5,
        }),
      });
      const createdMonitor = await createRes.json();
      assert(createRes.status === 201, "User 1 successfully created monitor");
      const monitorId = createdMonitor.id;

      // User 2 attempts to view User 1's monitors list
      const user2MonitorsRes = await fetch(`${BASE_URL}/api/monitors`, {
        headers: { Authorization: `Bearer ${token2}` },
      });
      const user2Monitors = await user2MonitorsRes.json();
      assert(
        !user2Monitors.some((m) => m.id === monitorId),
        "User 2 cannot see User 1's monitor in list"
      );

      // User 2 attempts to UPDATE User 1's monitor
      const crossUpdateRes = await fetch(`${BASE_URL}/api/monitors/${monitorId}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token2}`,
        },
        body: JSON.stringify({
          name: "Hacked by User 2",
          url: "https://example.com",
          interval: 1,
        }),
      });
      assert(
        crossUpdateRes.status === 404,
        "User 2 cannot UPDATE User 1's monitor (returns 404 Not Found)"
      );

      // User 2 attempts to PAUSE User 1's monitor
      const crossPauseRes = await fetch(`${BASE_URL}/api/monitors/${monitorId}/pause`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token2}` },
      });
      assert(
        crossPauseRes.status === 404,
        "User 2 cannot PAUSE User 1's monitor (returns 404 Not Found)"
      );

      // User 2 attempts to DELETE User 1's monitor
      const crossDeleteRes = await fetch(`${BASE_URL}/api/monitors/${monitorId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token2}` },
      });
      assert(
        crossDeleteRes.status === 404,
        "User 2 cannot DELETE User 1's monitor (returns 404 Not Found)"
      );

      // Verify User 1's monitor is still intact
      const user1MonitorsRes = await fetch(`${BASE_URL}/api/monitors`, {
        headers: { Authorization: `Bearer ${token1}` },
      });
      const user1Monitors = await user1MonitorsRes.json();
      assert(
        user1Monitors.some((m) => m.id === monitorId && m.name === "User1 Public API"),
        "User 1's monitor was untouched by User 2's cross-user attempts"
      );
    }

    // =========================================================================
    // TEST SUITE 8: RATE LIMITING & EXCESSIVE LOGIN ATTEMPTS
    // =========================================================================
    console.log("\n--- [Suite 8] Rate Limiting & Excessive Login Attempts ---");
    {
      const dummyPayload = JSON.stringify({
        email: "ratelimit_test@example.com",
        password: "WrongPassword123!",
      });

      let hit429 = false;
      let retryAfterHeader = null;

      // The login rate limiter allows max 5 requests per minute
      for (let i = 1; i <= 8; i++) {
        const res = await fetch(`${BASE_URL}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: dummyPayload,
        });

        if (res.status === 429) {
          hit429 = true;
          retryAfterHeader = res.headers.get("retry-after");
          const body = await res.json();
          assert(
            body.error.includes("Too many"),
            `Request #${i} triggers 429 rate limit with message: "${body.error}"`
          );
          break;
        }
      }

      assert(hit429 === true, "Excessive login attempts correctly throttled with 429 Too Many Requests");
      assert(Boolean(retryAfterHeader), "429 response contains Retry-After header");
    }

    // =========================================================================
    // TEST SUITE 9: INPUT VALIDATION & BOUNDARY CONDITIONS
    // =========================================================================
    console.log("\n--- [Suite 9] Input Validation & Boundary Conditions ---");
    {
      // 1. Monitor Input Validation
      assert(validateMonitorInput(null).isValid === false, "Reject null monitor payload");
      assert(validateMonitorInput({ name: "   ", url: "https://example.com", interval: 5 }).isValid === false, "Reject whitespace monitor name");
      assert(validateMonitorInput({ name: "a".repeat(101), url: "https://example.com", interval: 5 }).isValid === false, "Reject oversized name (>100 chars)");
      assert(validateMonitorInput({ name: "Test", url: "", interval: 5 }).isValid === false, "Reject empty URL");
      assert(validateMonitorInput({ name: "Test", url: "ftp://example.com", interval: 5 }).isValid === false, "Reject ftp protocol");
      assert(validateMonitorInput({ name: "Test", url: "javascript:alert(1)", interval: 5 }).isValid === false, "Reject javascript pseudo-protocol");
      assert(validateMonitorInput({ name: "Test", url: "http://user:pass@example.com", interval: 5 }).isValid === false, "Reject URL credentials");
      assert(validateMonitorInput({ name: "Test", url: "https://example.com", interval: 3 }).isValid === false, "Reject invalid interval 3");
      assert(validateMonitorInput({ name: "Test", url: "https://example.com", interval: -5 }).isValid === false, "Reject negative interval");
      assert(validateMonitorInput({ name: "Test", url: "https://example.com", interval: 5 }).isValid === true, "Accept valid monitor payload");

      // 2. Register Input Validation (Bcrypt CPU exhaustion protection)
      assert(validateRegisterInput({ name: "Test", email: "bad-email", password: "password123" }).isValid === false, "Reject malformed email");
      assert(validateRegisterInput({ name: "Test", email: "test@example.com", password: "123" }).isValid === false, "Reject password < 6 chars");
      assert(validateRegisterInput({ name: "Test", email: "test@example.com", password: "a".repeat(73) }).isValid === false, "Reject password > 72 chars (prevent bcrypt DoS)");

      // 3. Positive Integer Route Parameter Validation
      assert(parsePositiveInt("-1") === null, "parsePositiveInt: reject negative number");
      assert(parsePositiveInt("0") === null, "parsePositiveInt: reject zero");
      assert(parsePositiveInt("abc") === null, "parsePositiveInt: reject string letters");
      assert(parsePositiveInt("1.5") === null, "parsePositiveInt: reject float");
      assert(parsePositiveInt("42") === 42, "parsePositiveInt: parse valid positive int 42");
    }

    console.log("\n============================================================");
    console.log(`🎉 ALL TESTS COMPLETED: ${passedCount} PASSED, ${failedCount} FAILED`);
    console.log("============================================================\n");
  } finally {
    console.log("Shutting down test backend process...");
    serverProc.kill();
  }
}

runSecurityTestSuite().catch((err) => {
  console.error("\n❌ Fatal test suite failure:", err);
  process.exit(1);
});
