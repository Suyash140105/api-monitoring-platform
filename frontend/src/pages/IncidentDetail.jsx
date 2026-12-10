import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  ArrowLeft,
  AlertCircle,
  Clock,
  Activity,
  Globe,
  CheckCircle2,
  XCircle,
  RefreshCw,
} from "lucide-react";
import { API_URL } from "../config";
import { useAuth } from "../context/AuthContext";
import { formatDuration } from "../components/IncidentTable";
import IncidentAnalysisPanel from "../components/IncidentAnalysisPanel";
import {
  getIncidentAnalysis,
  generateIncidentAnalysis,
  regenerateIncidentAnalysis,
  IncidentAnalysisApiError,
} from "../services/incidentAnalysisApi";
import {
  initialAnalysisUiState,
  analysisUiReducer,
} from "../services/incidentAnalysisState";

function parseIncidentId(rawId) {
  if (!rawId || !/^\d+$/.test(String(rawId).trim())) return null;
  const num = Number(rawId);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export default function IncidentDetail() {
  const { id } = useParams();
  const incidentId = parseIncidentId(id);
  const { authFetch } = useAuth();

  const [incident, setIncident] = useState(null);
  const [monitor, setMonitor] = useState(null);
  const [isLoadingIncident, setIsLoadingIncident] = useState(() => Boolean(incidentId));
  const [incidentError, setIncidentError] = useState(() =>
    incidentId ? null : "Invalid incident ID."
  );

  const [analysisState, dispatch] = useReducer(
    analysisUiReducer,
    initialAnalysisUiState
  );
  const requestInFlightRef = useRef(false);

  const loadIncidentAndSavedAnalysis = useCallback(async ({ isCancelled = () => false } = {}) => {
    if (!incidentId) {
      return;
    }

    try {
      const [incidentsRes, monitorsRes] = await Promise.all([
        authFetch(`${API_URL}/api/incidents`),
        authFetch(`${API_URL}/api/monitors`),
      ]);
      if (isCancelled()) return;

      if (incidentsRes.status === 401 || monitorsRes.status === 401) {
        setIncidentError("Your session has expired. Please sign in again.");
        dispatch({ type: "LOAD_SUCCESS", analysis: null });
        setIsLoadingIncident(false);
        return;
      }

      if (!incidentsRes.ok) {
        throw new Error(`Failed to load incident details (HTTP ${incidentsRes.status})`);
      }

      const incidentsList = await incidentsRes.json();
      if (isCancelled()) return;
      const matchedIncident = Array.isArray(incidentsList)
        ? incidentsList.find((item) => item.id === incidentId)
        : null;

      if (!matchedIncident) {
        setIncident(null);
        setMonitor(null);
        setIncidentError("Incident not found or you do not have access to view it.");
        dispatch({ type: "LOAD_SUCCESS", analysis: null });
        setIsLoadingIncident(false);
        return;
      }

      setIncident(matchedIncident);

      if (monitorsRes.ok) {
        const monitorsList = await monitorsRes.json();
        if (isCancelled()) return;
        const matchedMonitor = Array.isArray(monitorsList)
          ? monitorsList.find((m) => m.id === matchedIncident.monitorId)
          : null;
        setMonitor(matchedMonitor || null);
      } else {
        setMonitor(null);
      }

      setIsLoadingIncident(false);

      // Retrieve saved AI analysis only (never auto-generate on page load)
      try {
        const saved = await getIncidentAnalysis(authFetch, incidentId, {
          baseUrl: API_URL,
        });
        if (isCancelled()) return;
        dispatch({ type: "LOAD_SUCCESS", analysis: saved });
      } catch (analysisErr) {
        if (isCancelled()) return;
        const normalized =
          analysisErr instanceof IncidentAnalysisApiError
            ? analysisErr
            : new IncidentAnalysisApiError(
                analysisErr?.message || "Failed to load saved analysis.",
                { code: "LOAD_ERROR" }
              );
        dispatch({
          type: "LOAD_ERROR",
          error: { message: normalized.message, code: normalized.code },
        });
      }
    } catch (err) {
      if (isCancelled()) return;
      setIsLoadingIncident(false);
      setIncidentError(err?.message || "Unable to load incident details.");
      dispatch({ type: "LOAD_SUCCESS", analysis: null });
    }
  }, [authFetch, incidentId]);

  useEffect(() => {
    if (!incidentId) return undefined;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        return loadIncidentAndSavedAnalysis({ isCancelled: () => cancelled });
      }
      return undefined;
    });
    return () => {
      cancelled = true;
    };
  }, [incidentId, loadIncidentAndSavedAnalysis]);

  const handleManualRefresh = useCallback(() => {
    setIsLoadingIncident(true);
    setIncidentError(null);
    dispatch({ type: "LOAD_START" });
    loadIncidentAndSavedAnalysis();
  }, [loadIncidentAndSavedAnalysis]);

  const handleAnalyze = useCallback(async () => {
    if (!incidentId || requestInFlightRef.current) return;
    requestInFlightRef.current = true;
    dispatch({ type: "GENERATE_START" });

    try {
      const result = await generateIncidentAnalysis(authFetch, incidentId, {
        baseUrl: API_URL,
      });
      dispatch({ type: "GENERATE_SUCCESS", analysis: result });
    } catch (err) {
      const normalized =
        err instanceof IncidentAnalysisApiError
          ? err
          : new IncidentAnalysisApiError(
              err?.message || "Failed to generate AI analysis.",
              { code: "GENERATE_ERROR" }
            );
      dispatch({
        type: "GENERATE_ERROR",
        error: { message: normalized.message, code: normalized.code },
      });
    } finally {
      requestInFlightRef.current = false;
    }
  }, [authFetch, incidentId]);

  const handleRegenerateConfirm = useCallback(async () => {
    if (!incidentId || requestInFlightRef.current) return;
    requestInFlightRef.current = true;
    dispatch({ type: "GENERATE_START" });

    try {
      const result = await regenerateIncidentAnalysis(authFetch, incidentId, {
        baseUrl: API_URL,
      });
      dispatch({ type: "GENERATE_SUCCESS", analysis: result });
    } catch (err) {
      const normalized =
        err instanceof IncidentAnalysisApiError
          ? err
          : new IncidentAnalysisApiError(
              err?.message || "Failed to regenerate AI analysis.",
              { code: "REGENERATE_ERROR" }
            );
      dispatch({
        type: "GENERATE_ERROR",
        error: { message: normalized.message, code: normalized.code },
      });
    } finally {
      requestInFlightRef.current = false;
    }
  }, [authFetch, incidentId]);

  const handleRefreshAnalysis = useCallback(async () => {
    if (!incidentId || requestInFlightRef.current) return;
    requestInFlightRef.current = true;
    dispatch({ type: "LOAD_START" });

    try {
      const saved = await getIncidentAnalysis(authFetch, incidentId, {
        baseUrl: API_URL,
      });
      dispatch({ type: "LOAD_SUCCESS", analysis: saved });
    } catch (err) {
      const normalized =
        err instanceof IncidentAnalysisApiError
          ? err
          : new IncidentAnalysisApiError(
              err?.message || "Failed to refresh AI analysis.",
              { code: "LOAD_ERROR" }
            );
      dispatch({
        type: "LOAD_ERROR",
        error: { message: normalized.message, code: normalized.code },
      });
    } finally {
      requestInFlightRef.current = false;
    }
  }, [authFetch, incidentId]);

  const isOpen = incident?.status === "Open";
  const hasLimitedEvidence = !monitor || monitor.statusCode === null || monitor.statusCode === undefined;

  return (
    <div className="p-4 sm:p-8 space-y-6 max-w-6xl mx-auto">
      {/* Top Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="space-y-2">
          <Link
            to="/incidents"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-400 hover:text-white transition-colors"
          >
            <ArrowLeft size={14} />
            <span>Back to Incidents</span>
          </Link>

          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold text-white">
              {incident ? `${incident.monitorName} — Incident #${incident.id}` : "Incident Details"}
            </h1>
            {incident && (
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold uppercase border ${
                  isOpen
                    ? "bg-red-500/15 text-red-400 border-red-500/30"
                    : "bg-green-500/15 text-green-400 border-green-500/30"
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isOpen ? "bg-red-400 animate-pulse" : "bg-green-400"
                  }`}
                />
                {incident.status}
              </span>
            )}
          </div>
        </div>

        {incident && (
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={isLoadingIncident || analysisState.isGenerating}
            className="self-start sm:self-auto bg-card hover:bg-accent border border-border text-zinc-300 hover:text-white px-3.5 py-2 rounded-lg text-sm font-medium transition-colors flex items-center gap-2 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw size={15} className={isLoadingIncident ? "animate-spin" : ""} />
            <span>Refresh</span>
          </button>
        )}
      </div>

      {/* Loading Incident Skeleton */}
      {isLoadingIncident && (
        <div className="bg-card border border-border rounded-xl p-16 flex flex-col items-center justify-center text-zinc-400 space-y-3">
          <div className="w-6 h-6 border-2 border-white border-t-transparent rounded-full animate-spin" />
          <p className="text-sm font-medium">Loading incident record...</p>
        </div>
      )}

      {/* Incident Error / Not Found State */}
      {!isLoadingIncident && incidentError && (
        <div className="bg-card border border-red-500/30 rounded-xl p-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-start gap-3 text-red-300">
            <AlertCircle size={20} className="text-red-400 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-white">Unable to open incident</p>
              <p className="text-sm text-red-300/90 mt-1">{incidentError}</p>
            </div>
          </div>
          <Link
            to="/incidents"
            className="self-start sm:self-auto px-4 py-2 rounded-lg bg-accent hover:bg-zinc-800 border border-border text-xs font-medium text-white"
          >
            Return to Incidents
          </Link>
        </div>
      )}

      {/* Main Content */}
      {!isLoadingIncident && !incidentError && incident && (
        <div className="space-y-6">
          {/* Observed Evidence Section (strictly monitoring facts) */}
          <section
            aria-label="Observed Monitoring Evidence"
            className="bg-card border border-border rounded-xl overflow-hidden shadow-sm"
          >
            <div className="p-5 sm:p-6 border-b border-border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="h-8 w-8 rounded-lg bg-zinc-800 border border-border flex items-center justify-center text-zinc-300">
                  <Activity size={16} />
                </span>
                <div>
                  <h2 className="text-base font-semibold text-white">Observed Evidence</h2>
                  <p className="text-xs text-zinc-400">
                    Factual telemetry recorded by PulseMonitor probes.
                  </p>
                </div>
              </div>
              <span className="text-[11px] font-medium px-2.5 py-1 rounded bg-zinc-800/80 text-zinc-300 border border-border self-start sm:self-auto">
                Recorded Telemetry
              </span>
            </div>

            <div className="p-5 sm:p-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="p-4 rounded-xl bg-accent/25 border border-border space-y-1">
                <p className="text-[11px] uppercase tracking-wider text-zinc-400">Started At</p>
                <p className="text-sm font-medium text-white">
                  {incident.startedAt ? new Date(incident.startedAt).toLocaleString() : "—"}
                </p>
              </div>

              <div className="p-4 rounded-xl bg-accent/25 border border-border space-y-1">
                <p className="text-[11px] uppercase tracking-wider text-zinc-400">Recovered At</p>
                <p className="text-sm font-medium text-white">
                  {incident.resolvedAt ? new Date(incident.resolvedAt).toLocaleString() : "Ongoing"}
                </p>
              </div>

              <div className="p-4 rounded-xl bg-accent/25 border border-border space-y-1">
                <p className="text-[11px] uppercase tracking-wider text-zinc-400">Duration</p>
                <p className="text-sm font-medium text-white flex items-center gap-1.5">
                  <Clock size={14} className="text-zinc-400" />
                  <span>{formatDuration(incident.startedAt, incident.resolvedAt)}</span>
                </p>
              </div>

              <div className="p-4 rounded-xl bg-accent/25 border border-border space-y-1">
                <p className="text-[11px] uppercase tracking-wider text-zinc-400">Monitor ID</p>
                <p className="text-sm font-medium text-white">#{incident.monitorId}</p>
              </div>
            </div>

            {monitor && (
              <div className="px-5 sm:px-6 pb-5 sm:pb-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="p-4 rounded-xl bg-accent/15 border border-border space-y-1 sm:col-span-2">
                  <p className="text-[11px] uppercase tracking-wider text-zinc-400">
                    Monitored Endpoint
                  </p>
                  <p className="text-sm font-medium text-zinc-200 flex items-center gap-1.5 break-all">
                    <Globe size={14} className="text-zinc-400 shrink-0" />
                    <span>{monitor.url}</span>
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-accent/15 border border-border space-y-1">
                  <p className="text-[11px] uppercase tracking-wider text-zinc-400">
                    Last Observed HTTP Status
                  </p>
                  <p className="text-sm font-medium text-white flex items-center gap-1.5">
                    {monitor.status === "Healthy" ? (
                      <CheckCircle2 size={14} className="text-green-400" />
                    ) : (
                      <XCircle size={14} className="text-red-400" />
                    )}
                    <span>
                      {monitor.statusCode !== null && monitor.statusCode !== undefined
                        ? `HTTP ${monitor.statusCode}`
                        : "None recorded (no HTTP response)"}
                    </span>
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-accent/15 border border-border space-y-1">
                  <p className="text-[11px] uppercase tracking-wider text-zinc-400">
                    Last Latency / Uptime
                  </p>
                  <p className="text-sm font-medium text-white">
                    {monitor.responseTime !== null && monitor.responseTime !== undefined
                      ? `${monitor.responseTime} ms`
                      : "Unavailable"}{" "}
                    <span className="text-zinc-400 font-normal">({monitor.uptime}% uptime)</span>
                  </p>
                </div>
              </div>
            )}
          </section>

          {/* AI Incident Analyst Panel */}
          <IncidentAnalysisPanel
            state={analysisState}
            hasLimitedEvidence={hasLimitedEvidence}
            onAnalyze={handleAnalyze}
            onRegenerateRequest={() => dispatch({ type: "REQUEST_REGENERATE_CONFIRM" })}
            onRegenerateConfirm={handleRegenerateConfirm}
            onRegenerateCancel={() => dispatch({ type: "CANCEL_REGENERATE_CONFIRM" })}
            onRefresh={handleRefreshAnalysis}
            onDismissError={() => dispatch({ type: "CLEAR_ERROR" })}
          />
        </div>
      )}
    </div>
  );
}
