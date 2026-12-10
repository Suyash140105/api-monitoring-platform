import { prisma as defaultPrisma } from "./prisma.js";

export const DEFAULT_AI_PROVIDER = "gemini";
export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
export const DEFAULT_AI_TIMEOUT_MS = 15000;
export const MIN_AI_TIMEOUT_MS = 1000;
export const MAX_AI_TIMEOUT_MS = 60000;

export const VALID_CLASSIFICATIONS = Object.freeze([
  "DNS",
  "TIMEOUT",
  "SSL",
  "HTTP_4XX",
  "HTTP_5XX",
  "HTTP",
  "SERVER_FAILURE",
  "CONNECTION_ERROR",
  "UNKNOWN",
]);

export const VALID_SEVERITIES = Object.freeze([
  "LOW",
  "MEDIUM",
  "HIGH",
  "CRITICAL",
]);

export class AiServiceError extends Error {
  constructor(message, { code = "AI_ERROR", statusCode = 500 } = {}) {
    super(message);
    this.name = "AiServiceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Resolves AI provider configuration from environment variables.
 */
export function getAiConfig(env = process.env) {
  const rawTimeout = Number(env.AI_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(Math.max(Math.round(rawTimeout), MIN_AI_TIMEOUT_MS), MAX_AI_TIMEOUT_MS)
      : DEFAULT_AI_TIMEOUT_MS;

  const model =
    (typeof env.AI_MODEL === "string" && env.AI_MODEL.trim()) ||
    (typeof env.GEMINI_MODEL === "string" && env.GEMINI_MODEL.trim()) ||
    DEFAULT_GEMINI_MODEL;

  const apiKey =
    (typeof env.GEMINI_API_KEY === "string" && env.GEMINI_API_KEY.trim()) ||
    (typeof env.AI_API_KEY === "string" && env.AI_API_KEY.trim()) ||
    null;

  const provider =
    (typeof env.AI_PROVIDER === "string" && env.AI_PROVIDER.trim().toLowerCase()) ||
    DEFAULT_AI_PROVIDER;

  return {
    provider,
    model,
    apiKey,
    timeoutMs,
  };
}

/**
 * Strips optional markdown JSON code fences without mutating inner JSON.
 */
function stripCodeFences(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

/**
 * Strictly validates structured AI incident analysis output before persistence.
 */
export function validateAnalysisOutput(rawOutput) {
  let parsed = rawOutput;

  if (typeof rawOutput === "string") {
    const cleaned = stripCodeFences(rawOutput);
    if (!cleaned) {
      return { isValid: false, error: "AI returned an empty response" };
    }
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      return { isValid: false, error: "AI response is not valid JSON" };
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { isValid: false, error: "AI response must be a JSON object" };
  }

  if (typeof parsed.classification !== "string" || !parsed.classification.trim()) {
    return { isValid: false, error: "Missing or invalid classification field" };
  }
  const classification = parsed.classification.trim().toUpperCase();
  if (!VALID_CLASSIFICATIONS.includes(classification)) {
    return {
      isValid: false,
      error: `Unsupported classification "${parsed.classification}"`,
    };
  }

  if (typeof parsed.severity !== "string" || !parsed.severity.trim()) {
    return { isValid: false, error: "Missing or invalid severity field" };
  }
  const severity = parsed.severity.trim().toUpperCase();
  if (!VALID_SEVERITIES.includes(severity)) {
    return {
      isValid: false,
      error: `Unsupported severity "${parsed.severity}"`,
    };
  }

  if (typeof parsed.summary !== "string" || !parsed.summary.trim()) {
    return { isValid: false, error: "Missing or empty summary field" };
  }
  const summary = parsed.summary.trim();
  if (summary.length > 2000) {
    return { isValid: false, error: "Summary exceeds maximum length (2000 characters)" };
  }

  if (typeof parsed.probableCause !== "string" || !parsed.probableCause.trim()) {
    return { isValid: false, error: "Missing or empty probableCause field" };
  }
  const probableCause = parsed.probableCause.trim();
  if (probableCause.length > 2000) {
    return { isValid: false, error: "probableCause exceeds maximum length (2000 characters)" };
  }

  if (!Array.isArray(parsed.recommendations) || parsed.recommendations.length === 0) {
    return { isValid: false, error: "recommendations must be a non-empty array" };
  }
  if (parsed.recommendations.length > 10) {
    return { isValid: false, error: "recommendations cannot exceed 10 items" };
  }

  const recommendations = [];
  for (const item of parsed.recommendations) {
    if (typeof item !== "string" || !item.trim()) {
      return { isValid: false, error: "Each recommendation must be a non-empty string" };
    }
    const trimmedItem = item.trim();
    if (trimmedItem.length > 500) {
      return { isValid: false, error: "Recommendation item exceeds maximum length (500 characters)" };
    }
    recommendations.push(trimmedItem);
  }

  if (
    typeof parsed.confidence !== "number" ||
    !Number.isFinite(parsed.confidence) ||
    parsed.confidence < 0 ||
    parsed.confidence > 1
  ) {
    return { isValid: false, error: "confidence must be a finite number between 0 and 1" };
  }

  const confidence = Number(parsed.confidence.toFixed(4));

  return {
    isValid: true,
    data: {
      classification,
      severity,
      summary,
      probableCause,
      recommendations,
      confidence,
    },
  };
}

/**
 * Sanitizes a URL for AI context so any accidental credentials are stripped.
 */
function sanitizeUrlForPrompt(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return String(rawUrl || "");
  }
}

/**
 * Builds factual, non-fabricated diagnostic evidence strictly from persisted DB records.
 */
export function buildIncidentEvidence(incident, monitor, checkLogs = []) {
  const startedAtMs = incident?.startedAt ? new Date(incident.startedAt).getTime() : null;
  const resolvedAtMs = incident?.resolvedAt ? new Date(incident.resolvedAt).getTime() : null;
  const durationSeconds =
    startedAtMs !== null && resolvedAtMs !== null
      ? Math.max(0, Math.round((resolvedAtMs - startedAtMs) / 1000))
      : null;

  const normalizedLogs = Array.isArray(checkLogs)
    ? checkLogs.slice(0, 20).map((log) => ({
        id: log.id,
        status: log.status,
        statusCode: log.statusCode ?? null,
        latencyMs: log.latency ?? null,
        createdAt: log.createdAt ? new Date(log.createdAt).toISOString() : null,
      }))
    : [];

  const downLogs = normalizedLogs.filter((l) => l.status === "Down");
  const healthyLogs = normalizedLogs.filter((l) => l.status === "Healthy");
  const observedStatusCodes = Array.from(
    new Set(normalizedLogs.map((l) => l.statusCode).filter((c) => c !== null && c !== undefined))
  );
  const nullStatusCodeDownCount = downLogs.filter((l) => l.statusCode === null).length;

  const validLatencies = normalizedLogs
    .map((l) => l.latencyMs)
    .filter((lat) => typeof lat === "number" && Number.isFinite(lat));

  const avgLatencyMs =
    validLatencies.length > 0
      ? Math.round(validLatencies.reduce((sum, v) => sum + v, 0) / validLatencies.length)
      : null;
  const maxLatencyMs = validLatencies.length > 0 ? Math.max(...validLatencies) : null;
  const minLatencyMs = validLatencies.length > 0 ? Math.min(...validLatencies) : null;

  const totalChecks = Number(monitor?.totalChecks) || 0;
  const successChecks = Number(monitor?.successChecks) || 0;
  const uptimePercent =
    totalChecks > 0 ? Number(((successChecks / totalChecks) * 100).toFixed(2)) : null;

  return {
    incident: {
      id: incident.id,
      status: incident.status,
      startedAt: incident.startedAt ? new Date(incident.startedAt).toISOString() : null,
      resolvedAt: incident.resolvedAt ? new Date(incident.resolvedAt).toISOString() : null,
      durationSeconds,
    },
    monitor: {
      id: monitor.id,
      name: monitor.name,
      url: sanitizeUrlForPrompt(monitor.url),
      intervalMinutes: monitor.interval,
      currentStatus: monitor.status,
      lastResponseTimeMs: monitor.responseTime ?? null,
      lastStatusCode: monitor.statusCode ?? null,
      lastChecked: monitor.lastChecked ? new Date(monitor.lastChecked).toISOString() : null,
      totalChecks,
      successChecks,
      uptimePercent,
    },
    recentCheckLogs: normalizedLogs,
    telemetrySummary: {
      totalLogsSampled: normalizedLogs.length,
      downLogCount: downLogs.length,
      healthyLogCount: healthyLogs.length,
      observedStatusCodes,
      nullStatusCodeDownCount,
      minLatencyMs,
      avgLatencyMs,
      maxLatencyMs,
    },
    dataLimitations:
      "CheckLog records store status, HTTP statusCode, latencyMs, and timestamp only. Raw DNS, TLS/SSL, socket error strings, and HTTP response bodies are not persisted; any specific root cause inferred beyond observed status codes and latencies is an AI hypothesis.",
  };
}

/**
 * Builds system and user prompts enforcing factual grounding and strict JSON output.
 */
export function buildAnalysisPrompt(evidence) {
  const systemInstruction = [
    "You are an SRE Incident Analyst for an API monitoring platform (PulseMonitor).",
    "Analyze the provided incident telemetry and return ONLY a valid JSON object matching the required schema.",
    "STRICT GROUNDING RULES:",
    "1. Cite ONLY observed facts present in the input telemetry (status codes, latencies, timestamps, check counts, monitor URL).",
    "2. NEVER fabricate diagnostic evidence such as unrecorded error codes, headers, response bodies, IP addresses, DNS records, or certificate details.",
    "3. Clearly distinguish observed facts from AI hypotheses in 'summary' and 'probableCause'.",
    "4. If statusCode is null on Down checks, note that no HTTP response was received (consistent with DNS, timeout, SSL/TLS, or network connection failure) and adjust confidence accordingly.",
    `5. 'classification' MUST be one of: ${VALID_CLASSIFICATIONS.join(", ")}.`,
    `6. 'severity' MUST be one of: ${VALID_SEVERITIES.join(", ")}.`,
    "7. 'recommendations' MUST be 1 to 10 concise, practical, read-only/manual SRE troubleshooting steps (no autonomous remediation).",
    "8. 'confidence' MUST be a number between 0.0 and 1.0 reflecting evidence certainty.",
  ].join("\n");

  const userPrompt = JSON.stringify(
    {
      task: "Analyze this API monitoring incident based strictly on the observed evidence.",
      observedEvidence: evidence,
    },
    null,
    2
  );

  return { systemInstruction, userPrompt };
}

/**
 * Calls Google Gemini generateContent REST API using built-in fetch with strict timeout.
 */
export async function callGeminiProvider({
  prompt,
  config,
  fetchFn = globalThis.fetch,
}) {
  if (typeof fetchFn !== "function") {
    throw new AiServiceError("HTTP fetch implementation is unavailable", {
      code: "AI_PROVIDER_ERROR",
      statusCode: 502,
    });
  }

  if (!config?.apiKey) {
    throw new AiServiceError("AI analysis provider is not configured", {
      code: "AI_NOT_CONFIGURED",
      statusCode: 503,
    });
  }

  if (config.provider !== "gemini") {
    throw new AiServiceError(`Unsupported AI provider: ${config.provider}`, {
      code: "AI_NOT_CONFIGURED",
      statusCode: 503,
    });
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    config.model
  )}:generateContent`;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`AI provider request timed out after ${config.timeoutMs}ms`));
  }, config.timeoutMs);

  const requestBody = {
    systemInstruction: {
      parts: [{ text: prompt.systemInstruction }],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: prompt.userPrompt }],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          classification: {
            type: "STRING",
            enum: VALID_CLASSIFICATIONS,
          },
          severity: {
            type: "STRING",
            enum: VALID_SEVERITIES,
          },
          summary: { type: "STRING" },
          probableCause: { type: "STRING" },
          recommendations: {
            type: "ARRAY",
            items: { type: "STRING" },
          },
          confidence: { type: "NUMBER" },
        },
        required: [
          "classification",
          "severity",
          "summary",
          "probableCause",
          "recommendations",
          "confidence",
        ],
      },
    },
  };

  try {
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": config.apiKey,
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    if (!response.ok) {
      // Never reflect raw provider response bodies or headers that could leak sensitive metadata
      throw new AiServiceError(
        `AI provider returned HTTP ${response.status}`,
        {
          code: "AI_PROVIDER_ERROR",
          statusCode: 502,
        }
      );
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new AiServiceError("AI provider returned invalid JSON envelope", {
        code: "AI_INVALID_OUTPUT",
        statusCode: 502,
      });
    }

    const candidateText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (typeof candidateText !== "string" || !candidateText.trim()) {
      throw new AiServiceError("AI provider returned empty candidate output", {
        code: "AI_INVALID_OUTPUT",
        statusCode: 502,
      });
    }

    return candidateText;
  } catch (err) {
    if (err instanceof AiServiceError) {
      throw err;
    }
    if (timedOut || err?.name === "AbortError" || err?.code === "ABORT_ERR") {
      throw new AiServiceError("AI analysis request timed out", {
        code: "AI_TIMEOUT",
        statusCode: 504,
      });
    }
    throw new AiServiceError("AI provider request failed", {
      code: "AI_PROVIDER_ERROR",
      statusCode: 502,
    });
  } finally {
    clearTimeout(timer);
  }
}

export function formatIncidentAnalysis(record) {
  if (!record) return null;
  return {
    id: record.id,
    incidentId: record.incidentId,
    status: record.status,
    classification: record.classification ?? null,
    severity: record.severity ?? null,
    summary: record.summary ?? null,
    probableCause: record.probableCause ?? null,
    recommendations: Array.isArray(record.recommendations) ? record.recommendations : [],
    confidence: record.confidence ?? null,
    errorMessage: record.errorMessage ?? null,
    provider: record.provider ?? null,
    model: record.model ?? null,
    createdAt: record.createdAt ? new Date(record.createdAt).toISOString() : null,
    updatedAt: record.updatedAt ? new Date(record.updatedAt).toISOString() : null,
  };
}

/**
 * Orchestrates incident evidence gathering, concurrency control, AI provider calls,
 * strict output validation, and PostgreSQL persistence.
 */
export class AiIncidentAnalyst {
  constructor({
    prisma = defaultPrisma,
    providerFn = null,
    fetchFn = globalThis.fetch,
    getConfig = getAiConfig,
    stalePendingMs = 120000,
  } = {}) {
    this.prisma = prisma;
    this.customProviderFn = providerFn;
    this.fetchFn = fetchFn;
    this.getConfig = getConfig;
    this.stalePendingMs = stalePendingMs;
    this.inFlightIncidentIds = new Set();
  }

  /**
   * Retrieves saved analysis for an owned incident.
   */
  async getSavedAnalysis({ incidentId, userId }) {
    const incident = await this.prisma.incident.findFirst({
      where: {
        id: incidentId,
        monitor: { userId },
      },
      include: {
        analysis: true,
      },
    });

    if (!incident) {
      throw new AiServiceError("Incident not found", {
        code: "INCIDENT_NOT_FOUND",
        statusCode: 404,
      });
    }

    if (!incident.analysis) {
      throw new AiServiceError("Analysis not found for this incident", {
        code: "ANALYSIS_NOT_FOUND",
        statusCode: 404,
      });
    }

    return formatIncidentAnalysis(incident.analysis);
  }

  /**
   * Analyzes an incident (or returns existing COMPLETED analysis unless regenerate=true).
   */
  async analyzeIncident({ incidentId, userId = null, regenerate = false }) {
    const whereClause =
      userId !== null && userId !== undefined
        ? { id: incidentId, monitor: { userId } }
        : { id: incidentId };

    const incident = await this.prisma.incident.findFirst({
      where: whereClause,
      include: {
        analysis: true,
        monitor: {
          include: {
            checkLogs: {
              orderBy: { createdAt: "desc" },
              take: 20,
            },
          },
        },
      },
    });

    if (!incident) {
      throw new AiServiceError("Incident not found", {
        code: "INCIDENT_NOT_FOUND",
        statusCode: 404,
      });
    }

    const existing = incident.analysis || null;

    // Return cached completed analysis for standard (non-regeneration) requests
    if (!regenerate && existing?.status === "COMPLETED") {
      return {
        analysis: formatIncidentAnalysis(existing),
        created: false,
        cached: true,
      };
    }

    // Atomic single-thread concurrency check BEFORE any subsequent await
    if (this.inFlightIncidentIds.has(incidentId)) {
      throw new AiServiceError("Analysis is already in progress for this incident", {
        code: "ANALYSIS_IN_PROGRESS",
        statusCode: 409,
      });
    }

    if (existing?.status === "PENDING") {
      const updatedMs = existing.updatedAt ? new Date(existing.updatedAt).getTime() : 0;
      if (Date.now() - updatedMs < this.stalePendingMs) {
        throw new AiServiceError("Analysis is already in progress for this incident", {
          code: "ANALYSIS_IN_PROGRESS",
          statusCode: 409,
        });
      }
    }

    const config = this.getConfig();
    if (!this.customProviderFn && !config.apiKey) {
      throw new AiServiceError("AI analysis provider is not configured", {
        code: "AI_NOT_CONFIGURED",
        statusCode: 503,
      });
    }

    this.inFlightIncidentIds.add(incidentId);

    try {
      // Mark analysis PENDING in persistence layer
      if (!existing) {
        try {
          await this.prisma.incidentAnalysis.create({
            data: {
              incidentId,
              status: "PENDING",
              provider: config.provider,
              model: config.model,
              errorMessage: null,
            },
          });
        } catch (createErr) {
          if (createErr?.code === "P2002") {
            throw new AiServiceError("Analysis is already in progress for this incident", {
              code: "ANALYSIS_IN_PROGRESS",
              statusCode: 409,
            });
          }
          throw createErr;
        }
      } else {
        await this.prisma.incidentAnalysis.update({
          where: { incidentId },
          data: {
            status: "PENDING",
            provider: config.provider,
            model: config.model,
            errorMessage: null,
          },
        });
      }

      const evidence = buildIncidentEvidence(
        incident,
        incident.monitor,
        incident.monitor?.checkLogs || []
      );
      const prompt = buildAnalysisPrompt(evidence);

      const rawOutput = this.customProviderFn
        ? await this.customProviderFn({ prompt, evidence, config })
        : await callGeminiProvider({
            prompt,
            config,
            fetchFn: this.fetchFn,
          });

      const validation = validateAnalysisOutput(rawOutput);
      if (!validation.isValid) {
        throw new AiServiceError(`Invalid AI output: ${validation.error}`, {
          code: "AI_INVALID_OUTPUT",
          statusCode: 502,
        });
      }

      const persisted = await this.prisma.incidentAnalysis.update({
        where: { incidentId },
        data: {
          status: "COMPLETED",
          classification: validation.data.classification,
          severity: validation.data.severity,
          summary: validation.data.summary,
          probableCause: validation.data.probableCause,
          recommendations: validation.data.recommendations,
          confidence: validation.data.confidence,
          errorMessage: null,
          provider: config.provider,
          model: config.model,
        },
      });

      return {
        analysis: formatIncidentAnalysis(persisted),
        created: !existing,
        cached: false,
      };
    } catch (err) {
      if (err instanceof AiServiceError && err.code === "ANALYSIS_IN_PROGRESS") {
        throw err;
      }

      const normalizedErr =
        err instanceof AiServiceError
          ? err
          : err?.name === "AbortError" || err?.code === "ABORT_ERR"
            ? new AiServiceError("AI analysis request timed out", {
                code: "AI_TIMEOUT",
                statusCode: 504,
              })
            : new AiServiceError(
                "AI analysis failed due to an unexpected provider error",
                {
                  code: "AI_PROVIDER_ERROR",
                  statusCode: 502,
                }
              );

      try {
        await this.prisma.incidentAnalysis.update({
          where: { incidentId },
          data: {
            status: "FAILED",
            errorMessage: normalizedErr.message,
            provider: config.provider,
            model: config.model,
          },
        });
      } catch (dbErr) {
        console.error(
          `[AiService] Failed to persist FAILED status for incident ${incidentId}:`,
          dbErr.message || dbErr
        );
      }

      throw normalizedErr;
    } finally {
      this.inFlightIncidentIds.delete(incidentId);
    }
  }

  /**
   * Non-blocking background hook for MonitoringEngine post-incident persistence.
   * Never throws and never blocks monitoring checks or scheduler execution.
   */
  async analyzeIncidentInBackground(incidentId) {
    try {
      const config = this.getConfig();
      if (!this.customProviderFn && !config.apiKey) {
        return { skipped: true, reason: "AI provider not configured" };
      }
      return await this.analyzeIncident({
        incidentId,
        userId: null,
        regenerate: false,
      });
    } catch (err) {
      console.error(
        `[AiService] Non-blocking background analysis failed for incident ${incidentId}:`,
        err.message || err
      );
      return { skipped: false, error: err.message || String(err) };
    }
  }
}
