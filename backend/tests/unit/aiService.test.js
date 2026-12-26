import { describe, expect, it, vi } from "vitest";
import {
  AiIncidentAnalyst,
  AiServiceError,
  buildAnalysisPrompt,
  buildIncidentEvidence,
  callGeminiProvider,
  getAiConfig,
  validateAnalysisOutput,
} from "../../aiService.js";
import { createMockPrisma } from "../helpers/mockPrisma.js";

const VALID_PAYLOAD = {
  classification: "HTTP_5XX",
  severity: "HIGH",
  summary: "Endpoint returned HTTP 503 during recent checks.",
  probableCause: "Hypothesis: upstream service unavailable or overloaded.",
  recommendations: ["Check upstream error logs", "Verify deployment health"],
  confidence: 0.72,
};

async function seedIncidentFixture(prisma) {
  const user = await prisma.user.create({
    data: { name: "Owner", email: "ai@example.com", passwordHash: "h" },
  });
  const monitor = await prisma.monitor.create({
    data: {
      userId: user.id,
      name: "Checkout API",
      url: "https://user:secret@checkout.example.com/health",
      interval: 5,
      status: "Down",
      totalChecks: 10,
      successChecks: 8,
    },
  });
  const incident = await prisma.incident.create({
    data: {
      monitorId: monitor.id,
      status: "Open",
      startedAt: new Date(Date.now() - 120_000),
    },
  });
  await prisma.checkLog.createMany({
    data: [
      { monitorId: monitor.id, latency: 120, statusCode: 200, status: "Healthy" },
      { monitorId: monitor.id, latency: null, statusCode: 503, status: "Down" },
      { monitorId: monitor.id, latency: null, statusCode: null, status: "Down" },
    ],
  });
  return { user, monitor, incident };
}

describe("aiService", () => {
  describe("getAiConfig", () => {
    it("clamps timeout, applies defaults, and reads GEMINI_API_KEY", () => {
      expect(getAiConfig({})).toEqual({
        provider: "gemini",
        model: "gemini-2.5-flash",
        apiKey: null,
        timeoutMs: 15000,
      });
      expect(
        getAiConfig({ GEMINI_API_KEY: "test-key", AI_MODEL: "gemini-2.5-pro", AI_TIMEOUT_MS: "50" })
      ).toEqual({
        provider: "gemini",
        model: "gemini-2.5-pro",
        apiKey: "test-key",
        timeoutMs: 1000,
      });
      expect(getAiConfig({ AI_TIMEOUT_MS: "999999" }).timeoutMs).toBe(60000);
    });
  });

  describe("validateAnalysisOutput", () => {
    it("accepts valid objects and markdown-fenced JSON", () => {
      const ok = validateAnalysisOutput(
        "```json\n" + JSON.stringify({ ...VALID_PAYLOAD, classification: "http_5xx", severity: "high", confidence: 0.723456 }) + "\n```"
      );
      expect(ok.isValid).toBe(true);
      expect(ok.data.classification).toBe("HTTP_5XX");
      expect(ok.data.severity).toBe("HIGH");
      expect(ok.data.confidence).toBe(0.7235);
    });

    it("rejects malformed JSON, unsupported enums, empty fields, oversized recommendations, and out-of-range confidence", () => {
      expect(validateAnalysisOutput("").isValid).toBe(false);
      expect(validateAnalysisOutput("not-json").isValid).toBe(false);
      expect(validateAnalysisOutput([]).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, classification: "BAD" }).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, severity: "EXTREME" }).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, summary: "" }).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, probableCause: " " }).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, recommendations: [] }).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, recommendations: Array(11).fill("step") }).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, recommendations: ["x".repeat(501)] }).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, confidence: 1.5 }).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, confidence: -0.1 }).isValid).toBe(false);
      expect(validateAnalysisOutput({ ...VALID_PAYLOAD, confidence: "0.5" }).isValid).toBe(false);
    });
  });

  describe("buildIncidentEvidence & buildAnalysisPrompt", () => {
    it("strips URL credentials and summarizes observed telemetry accurately", async () => {
      const prisma = createMockPrisma();
      const { monitor, incident } = await seedIncidentFixture(prisma);
      const logs = await prisma.checkLog.findMany({ where: { monitorId: monitor.id } });

      const evidence = buildIncidentEvidence(incident, monitor, logs);
      expect(evidence.monitor.url).toBe("https://checkout.example.com/health");
      expect(evidence.monitor.uptimePercent).toBe(80);
      expect(evidence.telemetrySummary.downLogCount).toBe(2);
      expect(evidence.telemetrySummary.nullStatusCodeDownCount).toBe(1);
      expect(evidence.telemetrySummary.observedStatusCodes).toEqual([200, 503]);

      const prompt = buildAnalysisPrompt(evidence);
      expect(prompt.systemInstruction).toContain("STRICT GROUNDING RULES");
      expect(prompt.userPrompt).not.toContain("user:secret");
    });
  });

  describe("callGeminiProvider", () => {
    it("passes API key in x-goog-api-key header (never URL) and extracts candidate text", async () => {
      const fetchFn = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify(VALID_PAYLOAD) }] } }],
        }),
      });

      const text = await callGeminiProvider({
        prompt: { systemInstruction: "sys", userPrompt: "usr" },
        config: { provider: "gemini", model: "gemini-2.5-flash", apiKey: "secret-key", timeoutMs: 2000 },
        fetchFn,
      });

      expect(JSON.parse(text).classification).toBe("HTTP_5XX");
      const [url, reqInit] = fetchFn.mock.calls[0];
      expect(url).not.toContain("secret-key");
      expect(reqInit.headers["x-goog-api-key"]).toBe("secret-key");
    });

    it("maps missing key, HTTP errors, invalid envelopes, and timeouts to safe AiServiceError", async () => {
      await expect(
        callGeminiProvider({
          prompt: { systemInstruction: "s", userPrompt: "u" },
          config: { provider: "gemini", model: "m", apiKey: null, timeoutMs: 1000 },
        })
      ).rejects.toMatchObject({ code: "AI_NOT_CONFIGURED", statusCode: 503 });

      await expect(
        callGeminiProvider({
          prompt: { systemInstruction: "s", userPrompt: "u" },
          config: { provider: "gemini", model: "m", apiKey: "k", timeoutMs: 1000 },
          fetchFn: async () => ({ ok: false, status: 500 }),
        })
      ).rejects.toMatchObject({ code: "AI_PROVIDER_ERROR", statusCode: 502 });

      await expect(
        callGeminiProvider({
          prompt: { systemInstruction: "s", userPrompt: "u" },
          config: { provider: "gemini", model: "m", apiKey: "k", timeoutMs: 1000 },
          fetchFn: async () => ({ ok: true, json: async () => ({ candidates: [] }) }),
        })
      ).rejects.toMatchObject({ code: "AI_INVALID_OUTPUT", statusCode: 502 });

      const timeoutFetch = (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });

      await expect(
        callGeminiProvider({
          prompt: { systemInstruction: "s", userPrompt: "u" },
          config: { provider: "gemini", model: "m", apiKey: "k", timeoutMs: 25 },
          fetchFn: timeoutFetch,
        })
      ).rejects.toMatchObject({ code: "AI_TIMEOUT", statusCode: 504 });
    });
  });

  describe("AiIncidentAnalyst", () => {
    it("creates, caches, regenerates, enforces ownership, and handles concurrent 409 safely", async () => {
      const prisma = createMockPrisma();
      const { user, incident } = await seedIncidentFixture(prisma);
      let resolveProvider;
      const providerFn = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveProvider = resolve;
            })
        )
        .mockResolvedValue({ ...VALID_PAYLOAD, severity: "CRITICAL" });

      const analyst = new AiIncidentAnalyst({
        prisma,
        providerFn,
        getConfig: () => ({ provider: "gemini", model: "mock", apiKey: "k", timeoutMs: 1000 }),
      });

      await expect(analyst.getSavedAnalysis({ incidentId: incident.id, userId: user.id })).rejects.toMatchObject({
        code: "ANALYSIS_NOT_FOUND",
        statusCode: 404,
      });

      const firstRun = analyst.analyzeIncident({ incidentId: incident.id, userId: user.id });
      await expect(
        analyst.analyzeIncident({ incidentId: incident.id, userId: user.id })
      ).rejects.toMatchObject({ code: "ANALYSIS_IN_PROGRESS", statusCode: 409 });

      resolveProvider(VALID_PAYLOAD);
      const created = await firstRun;
      expect(created.created).toBe(true);
      expect(created.analysis.status).toBe("COMPLETED");

      // Cached read does not invoke provider again
      const cached = await analyst.analyzeIncident({ incidentId: incident.id, userId: user.id });
      expect(cached.cached).toBe(true);
      expect(providerFn).toHaveBeenCalledTimes(1);

      // Regenerate refreshes persisted row
      const regen = await analyst.analyzeIncident({
        incidentId: incident.id,
        userId: user.id,
        regenerate: true,
      });
      expect(regen.analysis.severity).toBe("CRITICAL");
      expect(providerFn).toHaveBeenCalledTimes(2);

      // Non-owner receives 404
      await expect(
        analyst.getSavedAnalysis({ incidentId: incident.id, userId: user.id + 999 })
      ).rejects.toThrow(AiServiceError);
    });

    it("persists FAILED status on invalid provider output and never throws from background hook", async () => {
      const prisma = createMockPrisma();
      const { user, incident } = await seedIncidentFixture(prisma);
      vi.spyOn(console, "error").mockImplementation(() => {});

      const analyst = new AiIncidentAnalyst({
        prisma,
        providerFn: async () => ({ invalid: true }),
        getConfig: () => ({ provider: "gemini", model: "mock", apiKey: "k", timeoutMs: 1000 }),
      });

      await expect(
        analyst.analyzeIncident({ incidentId: incident.id, userId: user.id })
      ).rejects.toMatchObject({ code: "AI_INVALID_OUTPUT", statusCode: 502 });

      const saved = await analyst.getSavedAnalysis({ incidentId: incident.id, userId: user.id });
      expect(saved.status).toBe("FAILED");
      expect(saved.errorMessage).toContain("Invalid AI output");

      const bgResult = await analyst.analyzeIncidentInBackground(incident.id);
      expect(bgResult.skipped).toBe(false);
      expect(bgResult.error).toBeTruthy();

      const unconfigured = new AiIncidentAnalyst({
        prisma,
        getConfig: () => ({ provider: "gemini", model: "mock", apiKey: null, timeoutMs: 1000 }),
      });
      expect(await unconfigured.analyzeIncidentInBackground(incident.id)).toEqual({
        skipped: true,
        reason: "AI provider not configured",
      });
    });

    it("allows retry when existing PENDING record is stale", async () => {
      const prisma = createMockPrisma();
      const { user, incident } = await seedIncidentFixture(prisma);
      await prisma.incidentAnalysis.create({
        data: { incidentId: incident.id, status: "PENDING", provider: "gemini", model: "mock" },
      });
      prisma.__state.analyses.get(incident.id).updatedAt = new Date(Date.now() - 10_000);

      const analyst = new AiIncidentAnalyst({
        prisma,
        stalePendingMs: 1000,
        providerFn: async () => VALID_PAYLOAD,
        getConfig: () => ({ provider: "gemini", model: "mock", apiKey: "k", timeoutMs: 1000 }),
      });

      const res = await analyst.analyzeIncident({ incidentId: incident.id, userId: user.id });
      expect(res.analysis.status).toBe("COMPLETED");
    });
  });
});
