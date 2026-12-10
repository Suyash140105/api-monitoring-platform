import http from "node:http";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer as createViteServer } from "vite";
import {
  getIncidentAnalysis,
  generateIncidentAnalysis,
  regenerateIncidentAnalysis,
  IncidentAnalysisApiError,
} from "./src/services/incidentAnalysisApi.js";
import {
  initialAnalysisUiState,
  analysisUiReducer,
} from "./src/services/incidentAnalysisState.js";

let passed = 0;
let failed = 0;

function assert(condition, name, details = "") {
  if (!condition) {
    failed++;
    console.error(`❌ FAIL: ${name}${details ? ` (${details})` : ""}`);
    throw new Error(`Assertion failed: ${name}`);
  }
  passed++;
  console.log(`✅ PASS: ${name}`);
}

async function runFrontendTests() {
  console.log("============================================================");
  console.log("   PHASE 5: FRONTEND AI INCIDENT ANALYST TEST SUITE");
  console.log("============================================================\n");

  // =========================================================================
  // 1. API INTEGRATION, JWT AUTH & ERROR HANDLING TESTS
  // =========================================================================
  console.log("--- [Suite 1] API Integration, JWT Handling & Error States ---");

  let savedAnalyses = new Map();
  let mockBehavior = "ok";
  let requestLog = [];

  const server = http.createServer((req, res) => {
    requestLog.push({ method: req.method, url: req.url, auth: req.headers.authorization || null });

    const auth = req.headers.authorization;
    if (!auth || auth !== "Bearer valid-jwt-token") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid or expired token" }));
      return;
    }

    if (req.url === "/api/incidents/999/analysis") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Incident not found", code: "INCIDENT_NOT_FOUND" }));
      return;
    }

    if (req.method === "GET" && req.url === "/api/incidents/42/analysis") {
      if (mockBehavior === "malformed_json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{not-valid-json");
        return;
      }
      const existing = savedAnalyses.get(42);
      if (!existing) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "Analysis not found for this incident",
            code: "ANALYSIS_NOT_FOUND",
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(existing));
      return;
    }

    if (req.method === "POST" && req.url === "/api/incidents/42/analysis") {
      if (mockBehavior === "409") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "In progress", code: "ANALYSIS_IN_PROGRESS" }));
        return;
      }
      if (mockBehavior === "429") {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Too many requests" }));
        return;
      }
      if (mockBehavior === "502") {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Provider error", code: "AI_PROVIDER_ERROR" }));
        return;
      }
      if (mockBehavior === "503") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not configured", code: "AI_NOT_CONFIGURED" }));
        return;
      }
      if (mockBehavior === "504") {
        res.writeHead(504, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Timeout", code: "AI_TIMEOUT" }));
        return;
      }

      const record = {
        id: 1,
        incidentId: 42,
        status: "COMPLETED",
        classification: "TIMEOUT",
        severity: "HIGH",
        summary: "Observed 3 failed checks with no HTTP status code recorded.",
        probableCause:
          "Hypothesis: upstream endpoint or network path timed out before returning headers.",
        recommendations: [
          "Check origin server request latency and connection pool saturation.",
          "Verify DNS and firewall rules between probe region and target host.",
        ],
        confidence: 0.85,
        errorMessage: null,
        provider: "gemini",
        model: "gemini-2.5-flash",
        createdAt: "2026-12-09T13:00:00.000Z",
        updatedAt: "2026-12-09T13:00:02.000Z",
      };
      savedAnalyses.set(42, record);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify(record));
      return;
    }

    if (req.method === "POST" && req.url === "/api/incidents/42/analysis/regenerate") {
      const updated = {
        id: 1,
        incidentId: 42,
        status: "COMPLETED",
        classification: "HTTP_5XX",
        severity: "CRITICAL",
        summary: "Regenerated summary based on latest check logs.",
        probableCause: "Hypothesis: origin returned HTTP 503 under load.",
        recommendations: ["Inspect application error logs and upstream health."],
        confidence: 0.92,
        errorMessage: null,
        provider: "gemini",
        model: "gemini-2.5-flash",
        createdAt: "2026-12-09T13:00:00.000Z",
        updatedAt: "2026-12-09T13:05:00.000Z",
      };
      savedAnalyses.set(42, updated);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(updated));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const createAuthFetch = (token) => (url, options = {}) =>
    fetch(url, {
      ...options,
      headers: {
        ...(options.headers || {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });

  const validAuthFetch = createAuthFetch("valid-jwt-token");
  const unauthFetch = createAuthFetch(null);

  try {
    // 1.1 Initial empty state (GET returns 404 ANALYSIS_NOT_FOUND -> null without POST)
    const initialGet = await getIncidentAnalysis(validAuthFetch, 42, { baseUrl });
    assert(initialGet === null, "getIncidentAnalysis returns null when no saved analysis exists");
    assert(
      requestLog.length === 1 &&
        requestLog[0].method === "GET" &&
        requestLog[0].auth === "Bearer valid-jwt-token",
      "GET request sent JWT Authorization header and did not trigger POST"
    );

    // 1.2 Generate analysis on explicit click
    const generated = await generateIncidentAnalysis(validAuthFetch, 42, { baseUrl });
    assert(
      generated.status === "COMPLETED" &&
        generated.classification === "TIMEOUT" &&
        generated.severity === "HIGH" &&
        generated.confidence === 0.85,
      "generateIncidentAnalysis returns structured completed analysis"
    );

    // 1.3 Saved retrieval on simulated page refresh
    const afterRefresh = await getIncidentAnalysis(validAuthFetch, 42, { baseUrl });
    assert(
      afterRefresh !== null &&
        afterRefresh.id === 1 &&
        afterRefresh.classification === "TIMEOUT",
      "getIncidentAnalysis retrieves saved analysis after refresh"
    );

    // 1.4 Controlled regeneration
    const regenerated = await regenerateIncidentAnalysis(validAuthFetch, 42, { baseUrl });
    assert(
      regenerated.classification === "HTTP_5XX" &&
        regenerated.severity === "CRITICAL" &&
        regenerated.confidence === 0.92,
      "regenerateIncidentAnalysis updates and returns new analysis"
    );

    // 1.5 Unauthorized handling (401)
    let authErr = null;
    try {
      await getIncidentAnalysis(unauthFetch, 42, { baseUrl });
    } catch (err) {
      authErr = err;
    }
    assert(
      authErr instanceof IncidentAnalysisApiError &&
        authErr.status === 401 &&
        authErr.code === "UNAUTHORIZED",
      "Handles 401 Unauthorized cleanly"
    );

    // 1.6 Missing / non-owned incident (404 INCIDENT_NOT_FOUND)
    let missingErr = null;
    try {
      await getIncidentAnalysis(validAuthFetch, 999, { baseUrl });
    } catch (err) {
      missingErr = err;
    }
    assert(
      missingErr instanceof IncidentAnalysisApiError &&
        missingErr.status === 404 &&
        missingErr.code === "INCIDENT_NOT_FOUND",
      "Distinguishes 404 INCIDENT_NOT_FOUND from empty analysis state"
    );

    // 1.7 Error codes: 409, 429, 502, 503, 504
    for (const [statusStr, expectedCode] of [
      ["409", "ANALYSIS_IN_PROGRESS"],
      ["429", "RATE_LIMITED"],
      ["502", "AI_PROVIDER_ERROR"],
      ["503", "AI_NOT_CONFIGURED"],
      ["504", "AI_TIMEOUT"],
    ]) {
      mockBehavior = statusStr;
      let errCaught = null;
      try {
        await generateIncidentAnalysis(validAuthFetch, 42, { baseUrl });
      } catch (err) {
        errCaught = err;
      }
      assert(
        errCaught instanceof IncidentAnalysisApiError &&
          errCaught.status === Number(statusStr) &&
          errCaught.code === expectedCode,
        `Handles HTTP ${statusStr} (${expectedCode}) safely`
      );
    }
    mockBehavior = "ok";

    // 1.8 Network failure handling
    const brokenAuthFetch = async () => {
      throw new TypeError("fetch failed");
    };
    let netErr = null;
    try {
      await generateIncidentAnalysis(brokenAuthFetch, 42, { baseUrl });
    } catch (err) {
      netErr = err;
    }
    assert(
      netErr instanceof IncidentAnalysisApiError && netErr.code === "NETWORK_ERROR",
      "Handles network failures cleanly"
    );

    // 1.9 Unexpected malformed response handling
    mockBehavior = "malformed_json";
    let badJsonErr = null;
    try {
      await getIncidentAnalysis(validAuthFetch, 42, { baseUrl });
    } catch (err) {
      badJsonErr = err;
    }
    assert(
      badJsonErr instanceof IncidentAnalysisApiError && badJsonErr.code === "INVALID_RESPONSE",
      "Handles malformed/unexpected JSON responses safely"
    );
    mockBehavior = "ok";
  } finally {
    server.close();
  }

  // =========================================================================
  // 2. UI STATE MACHINE TESTS
  // =========================================================================
  console.log("\n--- [Suite 2] UI State Transitions & Regeneration Flow ---");
  {
    let state = initialAnalysisUiState;
    assert(state.isLoadingSaved === true && state.analysis === null, "Initial state starts loading saved analysis");

    state = analysisUiReducer(state, { type: "LOAD_SUCCESS", analysis: null });
    assert(state.isLoadingSaved === false && state.analysis === null, "Transitions to empty state when no saved analysis exists");

    state = analysisUiReducer(state, { type: "GENERATE_START" });
    assert(state.isGenerating === true && state.error === null, "Transitions to generating state");

    const sampleAnalysis = {
      id: 10,
      incidentId: 42,
      status: "COMPLETED",
      classification: "DNS",
      severity: "HIGH",
      summary: "Probe failed to resolve host.",
      probableCause: "Hypothesis: DNS A/AAAA record unavailable or expired.",
      recommendations: ["Check authoritative DNS records."],
      confidence: 0.78,
      updatedAt: "2026-12-09T13:10:00.000Z",
    };

    state = analysisUiReducer(state, { type: "GENERATE_SUCCESS", analysis: sampleAnalysis });
    assert(
      state.isGenerating === false && state.analysis?.classification === "DNS",
      "Transitions to completed analysis state"
    );

    state = analysisUiReducer(state, { type: "REQUEST_REGENERATE_CONFIRM" });
    assert(state.confirmingRegenerate === true, "Opens regeneration confirmation state");

    state = analysisUiReducer(state, { type: "CANCEL_REGENERATE_CONFIRM" });
    assert(state.confirmingRegenerate === false, "Cancels regeneration confirmation cleanly");

    state = analysisUiReducer(state, {
      type: "GENERATE_ERROR",
      error: { message: "AI timed out", code: "AI_TIMEOUT" },
    });
    assert(
      state.isGenerating === false &&
        state.error?.code === "AI_TIMEOUT" &&
        state.analysis?.classification === "DNS",
      "Preserves previously loaded analysis when regeneration fails and surfaces error"
    );
  }

  // =========================================================================
  // 3. COMPONENT RENDERING TESTS (VIA VITE SSR LOADER)
  // =========================================================================
  console.log("\n--- [Suite 3] IncidentAnalysisPanel Component Rendering ---");
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });

  try {
    const { default: IncidentAnalysisPanel } = await vite.ssrLoadModule(
      "/src/components/IncidentAnalysisPanel.jsx"
    );

    const noop = () => {};

    // 3.1 Empty state
    const emptyHtml = renderToStaticMarkup(
      React.createElement(IncidentAnalysisPanel, {
        state: {
          ...initialAnalysisUiState,
          isLoadingSaved: false,
          analysis: null,
        },
        onAnalyze: noop,
        onRegenerateRequest: noop,
        onRegenerateConfirm: noop,
        onRegenerateCancel: noop,
        onRefresh: noop,
        onDismissError: noop,
      })
    );
    assert(
      emptyHtml.includes("Analyze with AI") &&
        emptyHtml.includes("No AI analysis generated yet"),
      "Empty state renders Analyze with AI button and empty prompt"
    );

    // 3.2 Loading / Generating state
    const loadingHtml = renderToStaticMarkup(
      React.createElement(IncidentAnalysisPanel, {
        state: {
          ...initialAnalysisUiState,
          isLoadingSaved: false,
          isGenerating: true,
          analysis: null,
        },
        onAnalyze: noop,
        onRegenerateRequest: noop,
        onRegenerateConfirm: noop,
        onRegenerateCancel: noop,
        onRefresh: noop,
        onDismissError: noop,
      })
    );
    assert(
      loadingHtml.includes("Analyzing...") &&
        loadingHtml.includes("disabled") &&
        loadingHtml.includes("Analyzing incident telemetry with AI..."),
      "Loading state disables Analyze button and renders loading indicator"
    );

    // 3.3 Successful completed state with uncertainty & hypothesis framing
    const completedHtml = renderToStaticMarkup(
      React.createElement(IncidentAnalysisPanel, {
        state: {
          ...initialAnalysisUiState,
          isLoadingSaved: false,
          analysis: {
            id: 1,
            incidentId: 42,
            status: "COMPLETED",
            classification: "TIMEOUT",
            severity: "HIGH",
            summary: "Observed 3 consecutive Down probes with null statusCode.",
            probableCause:
              "Hypothesis: origin server or intermediate network path timed out.",
            recommendations: [
              "Check upstream server load.",
              "Verify firewall and timeout thresholds.",
            ],
            confidence: 0.85,
            provider: "gemini",
            model: "gemini-2.5-flash",
            updatedAt: "2026-12-09T13:00:02.000Z",
          },
        },
        hasLimitedEvidence: true,
        onAnalyze: noop,
        onRegenerateRequest: noop,
        onRegenerateConfirm: noop,
        onRegenerateCancel: noop,
        onRefresh: noop,
        onDismissError: noop,
      })
    );
    assert(
      completedHtml.includes("TIMEOUT") &&
        completedHtml.includes("HIGH") &&
        completedHtml.includes("0.85 (85%)") &&
        completedHtml.includes("Unverified Hypothesis") &&
        completedHtml.includes("not a proven accuracy percentage") &&
        completedHtml.includes("Check upstream server load.") &&
        completedHtml.includes("Regenerate Analysis") &&
        completedHtml.includes("Available monitoring evidence is limited"),
      "Completed state renders classification, severity, confidence disclaimer, hypothesis notice, recommendations, and limited-evidence disclosure"
    );

    // 3.4 Regeneration confirmation dialog
    const confirmHtml = renderToStaticMarkup(
      React.createElement(IncidentAnalysisPanel, {
        state: {
          ...initialAnalysisUiState,
          isLoadingSaved: false,
          confirmingRegenerate: true,
          analysis: {
            id: 1,
            incidentId: 42,
            status: "COMPLETED",
            classification: "TIMEOUT",
            severity: "HIGH",
            summary: "Summary",
            probableCause: "Hypothesis",
            recommendations: ["Step 1"],
            confidence: 0.8,
            updatedAt: "2026-12-09T13:00:02.000Z",
          },
        },
        onAnalyze: noop,
        onRegenerateRequest: noop,
        onRegenerateConfirm: noop,
        onRegenerateCancel: noop,
        onRefresh: noop,
        onDismissError: noop,
      })
    );
    assert(
      confirmHtml.includes("Regenerate AI analysis?") &&
        confirmHtml.includes("Confirm Regenerate"),
      "Regeneration confirmation dialog renders Confirm Regenerate action"
    );

    // 3.5 Error state
    const errorHtml = renderToStaticMarkup(
      React.createElement(IncidentAnalysisPanel, {
        state: {
          ...initialAnalysisUiState,
          isLoadingSaved: false,
          analysis: null,
          error: {
            message: "AI Incident Analyst is currently unavailable",
            code: "AI_NOT_CONFIGURED",
          },
        },
        onAnalyze: noop,
        onRegenerateRequest: noop,
        onRegenerateConfirm: noop,
        onRegenerateCancel: noop,
        onRefresh: noop,
        onDismissError: noop,
      })
    );
    assert(
      errorHtml.includes("AI Incident Analyst is currently unavailable") &&
        errorHtml.includes("AI_NOT_CONFIGURED"),
      "Error state renders actionable error message and error code"
    );
  } finally {
    await vite.close();
  }

  console.log("\n============================================================");
  console.log(`🎉 ALL FRONTEND AI ANALYST TESTS PASSED: ${passed} PASSED, ${failed} FAILED`);
  console.log("============================================================\n");
}

runFrontendTests().catch((err) => {
  console.error("\n❌ Fatal frontend test failure:", err);
  process.exit(1);
});
