import http from "node:http";
import express from "express";
import jwt from "jsonwebtoken";
import {
  AiIncidentAnalyst,
  AiServiceError,
  buildIncidentEvidence,
  callGeminiProvider,
  getAiConfig,
  validateAnalysisOutput,
} from "./aiService.js";
import { createAiIncidentRouter } from "./aiRoutes.js";
import { createRateLimiter } from "./rateLimiter.js";
import { MonitoringEngine } from "./monitoringEngine.js";

const TEST_JWT_SECRET = "test_ai_analyst_jwt_secret_key_32bytes_min";
let passedCount = 0;
let failedCount = 0;

function assert(condition, testName, details = "") {
  if (!condition) {
    failedCount++;
    console.error(`❌ FAIL: ${testName}${details ? ` (${details})` : ""}`);
    throw new Error(`Assertion failed: ${testName}`);
  } else {
    passedCount++;
    console.log(`✅ PASS: ${testName}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * In-memory Prisma mock supporting Incident, Monitor, CheckLog, and IncidentAnalysis.
 */
function createMockPrismaStore() {
  let nextAnalysisId = 1;
  const monitors = new Map();
  const incidents = new Map();
  const checkLogs = [];
  const analyses = new Map(); // keyed by incidentId

  const seed = ({ userId, monitorId, incidentId, monitorOverrides = {}, incidentOverrides = {}, logs = [] }) => {
    monitors.set(monitorId, {
      id: monitorId,
      userId,
      name: `Service ${monitorId}`,
      url: "https://api.example.com/health",
      interval: 5,
      isPaused: false,
      status: "Down",
      responseTime: null,
      statusCode: null,
      lastChecked: new Date(),
      totalChecks: 20,
      successChecks: 17,
      ...monitorOverrides,
    });

    incidents.set(incidentId, {
      id: incidentId,
      monitorId,
      status: "Open",
      startedAt: new Date(Date.now() - 120000),
      resolvedAt: null,
      createdAt: new Date(Date.now() - 120000),
      updatedAt: new Date(Date.now() - 120000),
      ...incidentOverrides,
    });

    for (const log of logs) {
      checkLogs.push({
        id: checkLogs.length + 1,
        monitorId,
        latency: null,
        statusCode: null,
        status: "Down",
        createdAt: new Date(),
        ...log,
      });
    }
  };

  const prismaMock = {
    incident: {
      findFirst: async ({ where, include } = {}) => {
        const inc = incidents.get(where?.id);
        if (!inc) return null;
        const mon = monitors.get(inc.monitorId);
        if (where?.monitor?.userId !== undefined && mon?.userId !== where.monitor.userId) {
          return null;
        }
        const result = { ...inc };
        if (include?.analysis) {
          const existing = analyses.get(inc.id) || null;
          result.analysis = existing ? { ...existing } : null;
        }
        if (include?.monitor) {
          const monCopy = mon ? { ...mon } : null;
          if (monCopy && include.monitor?.include?.checkLogs) {
            const take = include.monitor.include.checkLogs.take || 20;
            monCopy.checkLogs = checkLogs
              .filter((l) => l.monitorId === monCopy.id)
              .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
              .slice(0, take);
          }
          result.monitor = monCopy;
        }
        return result;
      },
    },
    incidentAnalysis: {
      create: async ({ data }) => {
        if (analyses.has(data.incidentId)) {
          const err = new Error("Unique constraint failed on incidentId");
          err.code = "P2002";
          throw err;
        }
        const now = new Date();
        const rec = {
          id: nextAnalysisId++,
          incidentId: data.incidentId,
          status: data.status || "PENDING",
          classification: data.classification ?? null,
          severity: data.severity ?? null,
          summary: data.summary ?? null,
          probableCause: data.probableCause ?? null,
          recommendations: data.recommendations ?? null,
          confidence: data.confidence ?? null,
          errorMessage: data.errorMessage ?? null,
          provider: data.provider ?? null,
          model: data.model ?? null,
          createdAt: now,
          updatedAt: now,
        };
        analyses.set(data.incidentId, rec);
        return { ...rec };
      },
      update: async ({ where, data }) => {
        const existing = analyses.get(where.incidentId);
        if (!existing) {
          throw new Error("Record not found");
        }
        const updated = {
          ...existing,
          ...data,
          updatedAt: new Date(),
        };
        analyses.set(where.incidentId, updated);
        return { ...updated };
      },
    },
  };

  return { prismaMock, seed, analyses };
}

function createAuthMiddleware() {
  return (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Authentication token required" });
    }
    const token = authHeader.split(" ")[1];
    try {
      const decoded = jwt.verify(token, TEST_JWT_SECRET, { algorithms: ["HS256"] });
      req.user = { id: decoded.userId, email: decoded.email };
      return next();
    } catch {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
  };
}

async function httpJson(baseUrl, path, { method = "GET", token = null, body = undefined } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => null);
  return { status: res.status, data, headers: res.headers };
}

async function runAiAnalystTestSuite() {
  console.log("============================================================");
  console.log("      PHASE 4: AI INCIDENT ANALYST TEST SUITE");
  console.log("============================================================\n");

  // =========================================================================
  // 1. VALIDATION & EVIDENCE GROUNDING TESTS
  // =========================================================================
  console.log("--- [Suite 1] AI Output Validation & Evidence Grounding ---");
  {
    const validObj = {
      classification: "TIMEOUT",
      severity: "HIGH",
      summary: "Observed 3 consecutive Down checks with null statusCode.",
      probableCause: "Hypothesis: upstream server or network path timed out before returning HTTP headers.",
      recommendations: [
        "Check origin server CPU and request queue saturation.",
        "Verify firewall and network latency to the target endpoint.",
      ],
      confidence: 0.85,
    };

    const resValid = validateAnalysisOutput(validObj);
    assert(resValid.isValid === true, "Valid analysis object passes validation");
    assert(resValid.data.classification === "TIMEOUT", "Preserves valid classification");
    assert(resValid.data.confidence === 0.85, "Preserves valid confidence score");

    const fencedJson = "```json\n" + JSON.stringify({ ...validObj, classification: "http_5xx", severity: "critical" }) + "\n```";
    const resFenced = validateAnalysisOutput(fencedJson);
    assert(
      resFenced.isValid === true && resFenced.data.classification === "HTTP_5XX" && resFenced.data.severity === "CRITICAL",
      "Validates and normalizes fenced JSON string"
    );

    const invalidCases = [
      { name: "malformed JSON string", input: "{bad json" },
      { name: "empty string", input: "   " },
      { name: "array instead of object", input: ["TIMEOUT"] },
      { name: "unsupported classification", input: { ...validObj, classification: "ALIEN_INVASION" } },
      { name: "unsupported severity", input: { ...validObj, severity: "EXTREME" } },
      { name: "empty summary", input: { ...validObj, summary: "   " } },
      { name: "missing probableCause", input: { ...validObj, probableCause: "" } },
      { name: "empty recommendations array", input: { ...validObj, recommendations: [] } },
      { name: "blank recommendation item", input: { ...validObj, recommendations: ["Step 1", "   "] } },
      { name: "confidence > 1", input: { ...validObj, confidence: 1.5 } },
      { name: "confidence < 0", input: { ...validObj, confidence: -0.1 } },
      { name: "confidence as string", input: { ...validObj, confidence: "0.85" } },
    ];

    for (const tc of invalidCases) {
      const check = validateAnalysisOutput(tc.input);
      assert(check.isValid === false, `Rejects invalid AI output: ${tc.name}`);
    }

    const evidence = buildIncidentEvidence(
      { id: 10, status: "Open", startedAt: new Date("2026-12-09T10:00:00Z"), resolvedAt: null },
      {
        id: 5,
        name: "Checkout API",
        url: "https://user:secret@api.example.com/checkout",
        interval: 5,
        status: "Down",
        responseTime: null,
        statusCode: 503,
        lastChecked: new Date("2026-12-09T10:05:00Z"),
        totalChecks: 10,
        successChecks: 8,
      },
      [
        { id: 1, status: "Down", statusCode: 503, latency: 240, createdAt: new Date("2026-12-09T10:05:00Z") },
        { id: 2, status: "Down", statusCode: null, latency: null, createdAt: new Date("2026-12-09T10:00:00Z") },
      ]
    );
    assert(evidence.monitor.url === "https://api.example.com/checkout", "Strips accidental URL credentials from AI context");
    assert(evidence.telemetrySummary.downLogCount === 2, "Counts Down logs accurately");
    assert(evidence.telemetrySummary.nullStatusCodeDownCount === 1, "Counts null statusCode Down logs");
    assert(evidence.telemetrySummary.observedStatusCodes.includes(503), "Captures observed status codes");
    assert(typeof evidence.dataLimitations === "string" && evidence.dataLimitations.length > 0, "Documents telemetry limitations to prevent evidence fabrication");
  }

  // =========================================================================
  // 2. SERVICE-LEVEL TESTS: CONFIG, TIMEOUT, FAILURE, CONCURRENCY, REGEN
  // =========================================================================
  console.log("\n--- [Suite 2] Service-Level Analysis, Timeout, Failure & Concurrency ---");
  {
    const cfgDefault = getAiConfig({});
    assert(
      cfgDefault.provider === "gemini" && cfgDefault.model === "gemini-2.5-flash" && cfgDefault.timeoutMs === 15000 && cfgDefault.apiKey === null,
      "getAiConfig applies safe defaults when env vars are unset"
    );

    const cfgCustom = getAiConfig({
      GEMINI_API_KEY: "secret-test-key",
      AI_MODEL: "gemini-2.5-pro",
      AI_TIMEOUT_MS: "5000",
    });
    assert(
      cfgCustom.apiKey === "secret-test-key" && cfgCustom.model === "gemini-2.5-pro" && cfgCustom.timeoutMs === 5000,
      "getAiConfig reads configurable model, key, and timeout"
    );

    // 2.1 Provider HTTP call & timeout via callGeminiProvider
    let capturedHeaders = null;
    let capturedUrl = null;
    const mockFetchOk = async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      classification: "HTTP_5XX",
                      severity: "HIGH",
                      summary: "Observed HTTP 503 responses.",
                      probableCause: "Hypothesis: upstream service overload.",
                      recommendations: ["Inspect upstream error logs."],
                      confidence: 0.9,
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    };

    const geminiOut = await callGeminiProvider({
      prompt: { systemInstruction: "sys", userPrompt: "usr" },
      config: cfgCustom,
      fetchFn: mockFetchOk,
    });
    assert(typeof geminiOut === "string" && geminiOut.includes("HTTP_5XX"), "callGeminiProvider extracts candidate JSON text");
    assert(capturedHeaders["x-goog-api-key"] === "secret-test-key", "API key passed in header, not URL");
    assert(!capturedUrl.includes("secret-test-key"), "API key never exposed in request URL");

    // 2.2 Provider timeout handling
    const mockFetchHang = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });

    let timeoutErr = null;
    try {
      await callGeminiProvider({
        prompt: { systemInstruction: "sys", userPrompt: "usr" },
        config: { ...cfgCustom, timeoutMs: 30 },
        fetchFn: mockFetchHang,
      });
    } catch (err) {
      timeoutErr = err;
    }
    assert(
      timeoutErr instanceof AiServiceError && timeoutErr.code === "AI_TIMEOUT" && timeoutErr.statusCode === 504,
      "Provider timeout throws AI_TIMEOUT (504)"
    );

    // 2.3 Provider HTTP error sanitization
    const mockFetch500 = async () => ({ ok: false, status: 500 });
    let providerErr = null;
    try {
      await callGeminiProvider({
        prompt: { systemInstruction: "sys", userPrompt: "usr" },
        config: cfgCustom,
        fetchFn: mockFetch500,
      });
    } catch (err) {
      providerErr = err;
    }
    assert(
      providerErr instanceof AiServiceError &&
        providerErr.code === "AI_PROVIDER_ERROR" &&
        providerErr.statusCode === 502 &&
        !providerErr.message.includes("secret-test-key"),
      "Provider HTTP failure throws safe AI_PROVIDER_ERROR (502) without leaking API key"
    );

    // 2.4 Missing API key returns 503 AI_NOT_CONFIGURED
    const storeUnconf = createMockPrismaStore();
    storeUnconf.seed({ userId: 1, monitorId: 1, incidentId: 1 });
    const unconfiguredAnalyst = new AiIncidentAnalyst({
      prisma: storeUnconf.prismaMock,
      getConfig: () => ({ provider: "gemini", model: "gemini-2.5-flash", apiKey: null, timeoutMs: 5000 }),
    });
    let unconfErr = null;
    try {
      await unconfiguredAnalyst.analyzeIncident({ incidentId: 1, userId: 1 });
    } catch (err) {
      unconfErr = err;
    }
    assert(
      unconfErr instanceof AiServiceError && unconfErr.code === "AI_NOT_CONFIGURED" && unconfErr.statusCode === 503,
      "Unconfigured AI key throws AI_NOT_CONFIGURED (503)"
    );

    // 2.5 Duplicate concurrent requests & persistence
    const storeConc = createMockPrismaStore();
    storeConc.seed({
      userId: 1,
      monitorId: 10,
      incidentId: 100,
      logs: [{ status: "Down", statusCode: null, latency: null }],
    });
    let providerCalls = 0;
    const concAnalyst = new AiIncidentAnalyst({
      prisma: storeConc.prismaMock,
      getConfig: () => cfgCustom,
      providerFn: async () => {
        providerCalls++;
        await sleep(60);
        return {
          classification: "TIMEOUT",
          severity: "HIGH",
          summary: "Observed Down check with null statusCode.",
          probableCause: "Hypothesis: request timed out before response.",
          recommendations: ["Check server responsiveness."],
          confidence: 0.8,
        };
      },
    });

    const [r1, r2] = await Promise.allSettled([
      concAnalyst.analyzeIncident({ incidentId: 100, userId: 1 }),
      concAnalyst.analyzeIncident({ incidentId: 100, userId: 1 }),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");
    assert(fulfilled.length === 1 && rejected.length === 1, "Duplicate concurrent requests allow 1 execution and reject 1");
    assert(
      rejected[0].reason instanceof AiServiceError && rejected[0].reason.code === "ANALYSIS_IN_PROGRESS",
      "Duplicate concurrent request rejected with ANALYSIS_IN_PROGRESS (409)"
    );
    assert(providerCalls === 1, "AI provider invoked exactly once across concurrent requests");
    assert(storeConc.analyses.get(100)?.status === "COMPLETED", "Completed analysis persisted to DB");
  }

  // =========================================================================
  // 3. EXPRESS HTTP ENDPOINTS, AUTH, OWNERSHIP, RATE LIMITING
  // =========================================================================
  console.log("\n--- [Suite 3] Authenticated API Endpoints, Security & Rate Limiting ---");
  {
    const store = createMockPrismaStore();
    store.seed({
      userId: 1,
      monitorId: 20,
      incidentId: 200,
      logs: [
        { status: "Down", statusCode: 502, latency: 120 },
        { status: "Down", statusCode: 502, latency: 135 },
      ],
    });
    store.seed({
      userId: 2,
      monitorId: 30,
      incidentId: 300,
      logs: [{ status: "Down", statusCode: null, latency: null }],
    });

    let mode = "ok";
    let httpProviderCalls = 0;
    const analyst = new AiIncidentAnalyst({
      prisma: store.prismaMock,
      getConfig: () => ({
        provider: "gemini",
        model: "gemini-2.5-flash",
        apiKey: "test-key",
        timeoutMs: 1000,
      }),
      providerFn: async () => {
        httpProviderCalls++;
        if (mode === "slow_ok") {
          await sleep(80);
        } else if (mode === "invalid") {
          return { classification: "BAD_CLASS", severity: "HIGH" };
        } else if (mode === "timeout") {
          const err = new Error("Timed out");
          err.name = "AbortError";
          throw err;
        } else if (mode === "error") {
          throw new Error("Upstream 503 error");
        }

        return {
          classification: mode === "regen" ? "SERVER_FAILURE" : "HTTP_5XX",
          severity: mode === "regen" ? "CRITICAL" : "HIGH",
          summary:
            mode === "regen"
              ? "Regenerated: Observed repeated HTTP 502 responses."
              : "Observed repeated HTTP 502 Bad Gateway responses.",
          probableCause: "Hypothesis: downstream origin crashed or returned invalid gateway responses.",
          recommendations: [
            "Check upstream application process health.",
            "Review reverse proxy error logs for 502 causes.",
          ],
          confidence: mode === "regen" ? 0.91 : 0.87,
        };
      },
    });

    const limiter = createRateLimiter({
      windowMs: 60 * 1000,
      max: 8,
      message: "Too many AI analysis requests. Please try again later.",
      keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : req.ip),
    });

    const app = express();
    app.use(express.json());
    app.use(
      "/api/incidents",
      createAiIncidentRouter({
        requireAuth: createAuthMiddleware(),
        aiAnalyst: analyst,
        analysisLimiter: limiter,
      })
    );

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const user1Token = jwt.sign({ userId: 1, email: "u1@example.com" }, TEST_JWT_SECRET, { algorithm: "HS256" });
    const user2Token = jwt.sign({ userId: 2, email: "u2@example.com" }, TEST_JWT_SECRET, { algorithm: "HS256" });

    try {
      // 3.1 Auth checks
      const unauthGet = await httpJson(baseUrl, "/api/incidents/200/analysis");
      assert(unauthGet.status === 401, "GET /api/incidents/:id/analysis without token returns 401");

      const unauthPost = await httpJson(baseUrl, "/api/incidents/200/analysis", { method: "POST" });
      assert(unauthPost.status === 401, "POST /api/incidents/:id/analysis without token returns 401");

      const unauthRegen = await httpJson(baseUrl, "/api/incidents/200/analysis/regenerate", { method: "POST" });
      assert(unauthRegen.status === 401, "POST /api/incidents/:id/analysis/regenerate without token returns 401");

      // 3.2 Invalid ID & Missing Incident
      const badIdRes = await httpJson(baseUrl, "/api/incidents/abc/analysis", { method: "POST", token: user1Token });
      assert(badIdRes.status === 400, "Invalid incident ID returns 400 Bad Request");

      const missingIncRes = await httpJson(baseUrl, "/api/incidents/99999/analysis", { method: "POST", token: user1Token });
      assert(missingIncRes.status === 404, "Missing incident returns 404 Not Found");

      const noSavedRes = await httpJson(baseUrl, "/api/incidents/200/analysis", { token: user1Token });
      assert(noSavedRes.status === 404, "GET analysis before generation returns 404 Not Found");

      // 3.3 Cross-user ownership enforcement
      const crossGet = await httpJson(baseUrl, "/api/incidents/200/analysis", { token: user2Token });
      assert(crossGet.status === 404, "User 2 cannot GET User 1 incident analysis (404)");

      const crossPost = await httpJson(baseUrl, "/api/incidents/200/analysis", { method: "POST", token: user2Token });
      assert(crossPost.status === 404, "User 2 cannot POST analysis for User 1 incident (404)");

      const crossRegen = await httpJson(baseUrl, "/api/incidents/200/analysis/regenerate", { method: "POST", token: user2Token });
      assert(crossRegen.status === 404, "User 2 cannot regenerate User 1 incident analysis (404)");

      // 3.4 Successful creation & persistence (concurrent test on incident 200)
      mode = "slow_ok";
      const [c1, c2] = await Promise.all([
        httpJson(baseUrl, "/api/incidents/200/analysis", { method: "POST", token: user1Token }),
        httpJson(baseUrl, "/api/incidents/200/analysis", { method: "POST", token: user1Token }),
      ]);
      const statuses = [c1.status, c2.status].sort((a, b) => a - b);
      assert(statuses[0] === 201 && statuses[1] === 409, `Concurrent HTTP analysis requests return 201 and 409 (got ${statuses})`);
      assert(httpProviderCalls === 1, "Concurrent HTTP requests invoked provider only once");

      // 3.5 Retrieval of saved analysis
      const getSaved = await httpJson(baseUrl, "/api/incidents/200/analysis", { token: user1Token });
      assert(getSaved.status === 200, "GET /api/incidents/:id/analysis returns 200 OK");
      assert(getSaved.data.classification === "HTTP_5XX", "Saved analysis classification matches");
      assert(getSaved.data.severity === "HIGH", "Saved analysis severity matches");
      assert(Array.isArray(getSaved.data.recommendations) && getSaved.data.recommendations.length === 2, "Saved recommendations persisted");
      assert(getSaved.data.confidence === 0.87, "Saved confidence persisted");
      assert(getSaved.data.status === "COMPLETED", "Saved status is COMPLETED");

      // 3.6 Idempotent POST returns cached without calling provider
      const cachedPost = await httpJson(baseUrl, "/api/incidents/200/analysis", { method: "POST", token: user1Token });
      assert(cachedPost.status === 200 && httpProviderCalls === 1, "Repeated POST returns cached 200 without re-calling provider");

      // 3.7 Controlled regeneration
      mode = "regen";
      const regenRes = await httpJson(baseUrl, "/api/incidents/200/analysis/regenerate", { method: "POST", token: user1Token });
      assert(regenRes.status === 200, "POST /api/incidents/:id/analysis/regenerate returns 200 OK");
      assert(regenRes.data.classification === "SERVER_FAILURE" && regenRes.data.confidence === 0.91, "Regenerated analysis updated persisted record");
      assert(httpProviderCalls === 2, "Regeneration invoked AI provider once");

      // 3.8 Invalid AI output, Timeout, and Provider Failure on User 2's incident 300
      mode = "invalid";
      const invalidRes = await httpJson(baseUrl, "/api/incidents/300/analysis", { method: "POST", token: user2Token });
      assert(invalidRes.status === 502 && invalidRes.data.code === "AI_INVALID_OUTPUT", "Invalid AI output returns 502 AI_INVALID_OUTPUT");
      assert(store.analyses.get(300)?.status === "FAILED", "Invalid AI output persists FAILED status");

      mode = "timeout";
      const timeoutRes = await httpJson(baseUrl, "/api/incidents/300/analysis", { method: "POST", token: user2Token });
      assert(timeoutRes.status === 504 && timeoutRes.data.code === "AI_TIMEOUT", "Provider timeout returns 504 AI_TIMEOUT");

      mode = "error";
      const errRes = await httpJson(baseUrl, "/api/incidents/300/analysis", { method: "POST", token: user2Token });
      assert(errRes.status === 502 && errRes.data.code === "AI_PROVIDER_ERROR", "Provider error returns 502 AI_PROVIDER_ERROR");

      // 3.9 Rate limiting verification (user1 has made 4 write requests so far; max is 8)
      mode = "ok";
      let hit429 = false;
      for (let i = 0; i < 10; i++) {
        const res = await httpJson(baseUrl, "/api/incidents/200/analysis/regenerate", { method: "POST", token: user1Token });
        if (res.status === 429) {
          hit429 = true;
          break;
        }
      }
      assert(hit429, "AI analysis write rate limiter throttles excessive requests with 429");

      // User 2 is unaffected by User 1's rate limit
      const u2StillAllowed = await httpJson(baseUrl, "/api/incidents/300/analysis", { method: "POST", token: user2Token });
      assert(u2StillAllowed.status === 200, "Rate limiting is isolated per user (User 2 unaffected by User 1 429)");
    } finally {
      server.close();
    }
  }

  // =========================================================================
  // 4. MONITORING INDEPENDENCE WHEN AI FAILS OR HANGS
  // =========================================================================
  console.log("\n--- [Suite 4] Monitoring Engine Independence When AI Fails/Hangs ---");
  {
    const persistedIncidents = [];
    const persistedNotifications = [];
    const persistedMonitors = [];
    let emailSent = false;

    const mockPrismaEngine = {
      incident: {
        findFirst: async () => null,
        create: async ({ data }) => {
          const inc = { id: 777, ...data };
          persistedIncidents.push(inc);
          return inc;
        },
      },
      notification: {
        create: async ({ data }) => {
          persistedNotifications.push(data);
          return { id: 888, ...data };
        },
      },
      monitor: {
        update: async ({ where, data }) => {
          persistedMonitors.push({ id: where.id, status: data.status });
          return { id: where.id, status: data.status };
        },
      },
      $transaction: async (fn) => fn(mockPrismaEngine),
    };

    // Case A: AI service rejects with an error
    const failingAiService = {
      analyzeIncidentInBackground: async () => {
        throw new Error("Simulated Gemini outage");
      },
    };

    const engineA = new MonitoringEngine({
      prisma: mockPrismaEngine,
      emailService: {
        sendOutageAlert: async () => {
          emailSent = true;
          return { success: true };
        },
      },
      aiService: failingAiService,
    });

    // Stub executeCheckWithRetry indirectly by checking a non-routable/SSRF-free failing local server
    const deadPortServer = http.createServer((_req, res) => {
      res.writeHead(503);
      res.end("Down");
    });
    await new Promise((resolve) => deadPortServer.listen(0, "127.0.0.1", resolve));
    const downPort = deadPortServer.address().port;

    try {
      // processMonitorCheck runs executeCheckWithRetry against monitor.url; since localhost is blocked by SSRF,
      // it immediately resolves as Down without retries and enters incident persistence transaction.
      const checkRes = await engineA.processMonitorCheck({
        id: 50,
        name: "Independent Service",
        url: `http://127.0.0.1:${downPort}/fail`,
        status: "Healthy",
        userId: 1,
        user: { id: 1, email: "ops@example.com", name: "Ops" },
      });

      assert(checkRes.persisted === true, "Monitor check persisted despite AI failure");
      assert(persistedIncidents.length === 1 && persistedIncidents[0].id === 777, "Incident created despite AI failure");
      assert(persistedNotifications.length === 1, "Notification created despite AI failure");
      assert(persistedMonitors[0]?.status === "Down", "Monitor status updated to Down despite AI failure");
      assert(emailSent === true, "Outage alert email dispatched despite AI failure");
    } finally {
      deadPortServer.close();
    }

    // Case B: AI service hangs indefinitely — processMonitorCheck MUST NOT block waiting for AI
    let bgCalled = false;
    const hangingAiService = {
      analyzeIncidentInBackground: () => {
        bgCalled = true;
        return new Promise(() => {
          // Intentionally never resolves
        });
      },
    };

    const engineB = new MonitoringEngine({
      prisma: mockPrismaEngine,
      emailService: {},
      aiService: hangingAiService,
    });

    const startMs = Date.now();
    const checkResB = await engineB.processMonitorCheck({
      id: 51,
      name: "Non-Blocking Service",
      url: "http://127.0.0.1:1/unreachable",
      status: "Healthy",
      userId: 1,
    });
    const elapsedMs = Date.now() - startMs;

    assert(bgCalled === true, "Background AI hook was invoked after incident persistence");
    assert(checkResB.persisted === true && elapsedMs < 1000, `processMonitorCheck completed promptly without waiting on hanging AI (${elapsedMs}ms)`);

    // Case C: AI unconfigured skips cleanly in background
    const unconfiguredAnalyst = new AiIncidentAnalyst({
      prisma: mockPrismaEngine,
      getConfig: () => ({ provider: "gemini", model: "gemini-2.5-flash", apiKey: null, timeoutMs: 5000 }),
    });
    const bgSkip = await unconfiguredAnalyst.analyzeIncidentInBackground(999);
    assert(bgSkip.skipped === true, "Unconfigured background analysis skips cleanly without error");
  }

  console.log("\n============================================================");
  console.log(`🎉 ALL AI INCIDENT ANALYST TESTS PASSED: ${passedCount} PASSED, ${failedCount} FAILED`);
  console.log("============================================================\n");
}

runAiAnalystTestSuite().catch((err) => {
  console.error("\n❌ Fatal AI Incident Analyst test suite failure:", err);
  process.exit(1);
});
