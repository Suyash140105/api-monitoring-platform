const FALLBACK_API_URL = "http://localhost:3000";

function resolveApiUrl(baseUrl) {
  if (typeof baseUrl === "string" && baseUrl.trim()) {
    return baseUrl.replace(/\/+$/, "");
  }
  const envUrl =
    typeof import.meta !== "undefined" && import.meta.env
      ? import.meta.env.VITE_API_URL
      : undefined;
  return (envUrl || FALLBACK_API_URL).replace(/\/+$/, "");
}

export class IncidentAnalysisApiError extends Error {
  constructor(message, { status = 0, code = "UNKNOWN_ERROR" } = {}) {
    super(message);
    this.name = "IncidentAnalysisApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Normalizes HTTP error responses from the AI Incident Analyst endpoints
 * into safe, actionable user-facing messages.
 */
export function normalizeAnalysisError(status, payload) {
  const backendCode = payload && typeof payload.code === "string" ? payload.code : null;
  const backendMsg = payload && typeof payload.error === "string" ? payload.error : null;

  if (status === 401) {
    return new IncidentAnalysisApiError(
      "Your session has expired or is invalid. Please sign in again.",
      { status, code: "UNAUTHORIZED" }
    );
  }

  if (status === 400) {
    return new IncidentAnalysisApiError(
      backendMsg || "Invalid incident analysis request.",
      { status, code: backendCode || "BAD_REQUEST" }
    );
  }

  if (status === 404) {
    if (backendCode === "ANALYSIS_NOT_FOUND") {
      return new IncidentAnalysisApiError(
        "No AI analysis has been generated for this incident yet.",
        { status, code: "ANALYSIS_NOT_FOUND" }
      );
    }
    return new IncidentAnalysisApiError(
      "Incident not found or you do not have permission to view it.",
      { status, code: backendCode || "INCIDENT_NOT_FOUND" }
    );
  }

  if (status === 409) {
    return new IncidentAnalysisApiError(
      "An AI analysis is already in progress for this incident. Please wait a moment and refresh.",
      { status, code: backendCode || "ANALYSIS_IN_PROGRESS" }
    );
  }

  if (status === 429) {
    return new IncidentAnalysisApiError(
      "Too many AI analysis requests. Please wait a minute before trying again.",
      { status, code: backendCode || "RATE_LIMITED" }
    );
  }

  if (status === 503) {
    return new IncidentAnalysisApiError(
      "AI Incident Analyst is currently unavailable (AI provider is not configured on the server).",
      { status, code: backendCode || "AI_NOT_CONFIGURED" }
    );
  }

  if (status === 504) {
    return new IncidentAnalysisApiError(
      "The AI analysis request timed out. You can try again shortly.",
      { status, code: backendCode || "AI_TIMEOUT" }
    );
  }

  if (status === 502) {
    return new IncidentAnalysisApiError(
      backendMsg ||
        "AI analysis failed due to an upstream provider or output validation error. Please try again.",
      { status, code: backendCode || "AI_PROVIDER_ERROR" }
    );
  }

  return new IncidentAnalysisApiError(
    backendMsg || `Unexpected server response (HTTP ${status}).`,
    { status, code: backendCode || "UNEXPECTED_RESPONSE" }
  );
}

/**
 * Validates that a successful response matches the expected analysis structure.
 */
export function validateAnalysisPayload(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new IncidentAnalysisApiError(
      "Received an unexpected response format from the AI analysis service.",
      { status: 200, code: "INVALID_RESPONSE" }
    );
  }

  if (typeof data.status !== "string" || typeof data.incidentId !== "number") {
    throw new IncidentAnalysisApiError(
      "AI analysis response is missing required incident metadata.",
      { status: 200, code: "INVALID_RESPONSE" }
    );
  }

  return {
    ...data,
    recommendations: Array.isArray(data.recommendations) ? data.recommendations : [],
  };
}

async function safeParseJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function executeAnalysisRequest(authFetch, url, options = {}) {
  if (typeof authFetch !== "function") {
    throw new Error("authFetch function is required");
  }

  let response;
  try {
    response = await authFetch(url, options);
  } catch {
    throw new IncidentAnalysisApiError(
      "Network error: unable to reach the server. Please check your connection and try again.",
      { status: 0, code: "NETWORK_ERROR" }
    );
  }

  const payload = await safeParseJson(response);

  if (!response.ok) {
    throw normalizeAnalysisError(response.status, payload);
  }

  return validateAnalysisPayload(payload);
}

/**
 * Fetches an existing saved AI analysis for an incident without triggering generation.
 * Returns null if no analysis exists yet (404 ANALYSIS_NOT_FOUND).
 */
export async function getIncidentAnalysis(authFetch, incidentId, { baseUrl } = {}) {
  const apiBase = resolveApiUrl(baseUrl);
  try {
    return await executeAnalysisRequest(
      authFetch,
      `${apiBase}/api/incidents/${incidentId}/analysis`,
      { method: "GET" }
    );
  } catch (err) {
    if (err instanceof IncidentAnalysisApiError && err.code === "ANALYSIS_NOT_FOUND") {
      return null;
    }
    throw err;
  }
}

/**
 * Requests AI incident analysis via POST /api/incidents/:id/analysis.
 */
export async function generateIncidentAnalysis(authFetch, incidentId, { baseUrl } = {}) {
  const apiBase = resolveApiUrl(baseUrl);
  return executeAnalysisRequest(
    authFetch,
    `${apiBase}/api/incidents/${incidentId}/analysis`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    }
  );
}

/**
 * Requests controlled regeneration via POST /api/incidents/:id/analysis/regenerate.
 */
export async function regenerateIncidentAnalysis(authFetch, incidentId, { baseUrl } = {}) {
  const apiBase = resolveApiUrl(baseUrl);
  return executeAnalysisRequest(
    authFetch,
    `${apiBase}/api/incidents/${incidentId}/analysis/regenerate`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    }
  );
}
