import {
  Sparkles,
  RefreshCw,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  ShieldAlert,
  Lightbulb,
  ListChecks,
  Info,
  X,
} from "lucide-react";

const SEVERITY_STYLES = {
  CRITICAL: "bg-red-500/20 text-red-300 border-red-500/40",
  HIGH: "bg-orange-500/20 text-orange-300 border-orange-500/40",
  MEDIUM: "bg-yellow-500/15 text-yellow-300 border-yellow-500/35",
  LOW: "bg-blue-500/15 text-blue-300 border-blue-500/35",
};

const CLASSIFICATION_STYLES = {
  DNS: "bg-purple-500/15 text-purple-300 border-purple-500/35",
  TIMEOUT: "bg-amber-500/15 text-amber-300 border-amber-500/35",
  SSL: "bg-rose-500/15 text-rose-300 border-rose-500/35",
  HTTP_4XX: "bg-yellow-500/15 text-yellow-300 border-yellow-500/35",
  HTTP_5XX: "bg-red-500/15 text-red-300 border-red-500/35",
  HTTP: "bg-orange-500/15 text-orange-300 border-orange-500/35",
  SERVER_FAILURE: "bg-red-500/15 text-red-300 border-red-500/35",
  CONNECTION_ERROR: "bg-orange-500/15 text-orange-300 border-orange-500/35",
  UNKNOWN: "bg-zinc-700/40 text-zinc-300 border-zinc-600/50",
};

function formatTimestamp(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

function formatConfidenceScore(confidence) {
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) {
    return "—";
  }
  return `${confidence.toFixed(2)} (${Math.round(confidence * 100)}%)`;
}

export default function IncidentAnalysisPanel({
  state,
  hasLimitedEvidence = false,
  onAnalyze,
  onRegenerateRequest,
  onRegenerateConfirm,
  onRegenerateCancel,
  onRefresh,
  onDismissError,
}) {
  const {
    isLoadingSaved,
    isGenerating,
    analysis,
    error,
    confirmingRegenerate,
  } = state;

  const isCompleted = analysis?.status === "COMPLETED";
  const isFailed = analysis?.status === "FAILED";
  const isPending = analysis?.status === "PENDING";

  return (
    <section
      aria-label="AI Incident Analyst"
      className="bg-card border border-border rounded-xl overflow-hidden shadow-sm"
    >
      {/* Panel Header */}
      <div className="p-5 sm:p-6 border-b border-border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="h-8 w-8 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-300 shrink-0">
              <Sparkles size={16} />
            </span>
            <h2 className="text-lg font-semibold text-white">AI Incident Analyst</h2>
            {analysis?.status && (
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                  isCompleted
                    ? "bg-green-500/15 text-green-300 border-green-500/30"
                    : isPending
                      ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
                      : "bg-red-500/15 text-red-300 border-red-500/30"
                }`}
              >
                {analysis.status}
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-400">
            Structured troubleshooting hypotheses derived from recorded monitoring telemetry.
          </p>
        </div>

        {/* Action Controls */}
        <div className="flex flex-wrap items-center gap-2">
          {!isLoadingSaved && !analysis && (
            <button
              type="button"
              onClick={onAnalyze}
              disabled={isGenerating}
              className="bg-white text-black hover:bg-zinc-200 disabled:opacity-50 disabled:cursor-not-allowed px-4 py-2 rounded-lg text-sm font-semibold transition-colors flex items-center gap-2 cursor-pointer"
            >
              {isGenerating ? (
                <>
                  <RefreshCw size={15} className="animate-spin" />
                  <span>Analyzing...</span>
                </>
              ) : (
                <>
                  <Sparkles size={15} />
                  <span>Analyze with AI</span>
                </>
              )}
            </button>
          )}

          {!isLoadingSaved && isFailed && (
            <button
              type="button"
              onClick={onAnalyze}
              disabled={isGenerating}
              className="bg-white text-black hover:bg-zinc-200 disabled:opacity-50 disabled:cursor-not-allowed px-4 py-2 rounded-lg text-sm font-semibold transition-colors flex items-center gap-2 cursor-pointer"
            >
              {isGenerating ? (
                <>
                  <RefreshCw size={15} className="animate-spin" />
                  <span>Analyzing...</span>
                </>
              ) : (
                <>
                  <RefreshCw size={15} />
                  <span>Retry AI Analysis</span>
                </>
              )}
            </button>
          )}

          {!isLoadingSaved && isPending && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={isGenerating}
              className="bg-accent hover:bg-zinc-800 border border-border text-zinc-200 disabled:opacity-50 px-3.5 py-2 rounded-lg text-xs font-medium transition-colors flex items-center gap-2 cursor-pointer"
            >
              <RefreshCw size={14} className={isGenerating ? "animate-spin" : ""} />
              <span>Refresh Status</span>
            </button>
          )}

          {!isLoadingSaved && isCompleted && !confirmingRegenerate && (
            <button
              type="button"
              onClick={onRegenerateRequest}
              disabled={isGenerating}
              className="bg-accent/70 hover:bg-accent border border-border text-zinc-200 hover:text-white disabled:opacity-50 disabled:cursor-not-allowed px-3.5 py-2 rounded-lg text-xs font-medium transition-colors flex items-center gap-2 cursor-pointer"
            >
              <RefreshCw size={14} className={isGenerating ? "animate-spin" : ""} />
              <span>{isGenerating ? "Regenerating..." : "Regenerate Analysis"}</span>
            </button>
          )}
        </div>
      </div>

      <div className="p-5 sm:p-6 space-y-5">
        {/* Regeneration Confirmation Banner */}
        {confirmingRegenerate && isCompleted && !isGenerating && (
          <div
            role="alertdialog"
            aria-label="Confirm analysis regeneration"
            className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
          >
            <div className="flex items-start gap-2.5 text-xs text-amber-200">
              <AlertTriangle size={16} className="text-amber-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-amber-100">Regenerate AI analysis?</p>
                <p className="text-amber-200/80 mt-0.5">
                  This will run a new AI analysis request and replace the currently saved assessment.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onRegenerateCancel}
                className="px-3 py-1.5 rounded-md bg-accent hover:bg-zinc-800 border border-border text-xs font-medium text-zinc-200 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={onRegenerateConfirm}
                className="px-3 py-1.5 rounded-md bg-white text-black hover:bg-zinc-200 text-xs font-semibold cursor-pointer"
              >
                Confirm Regenerate
              </button>
            </div>
          </div>
        )}

        {/* API / Provider Error Banner */}
        {error && (
          <div
            role="alert"
            className="p-4 rounded-xl bg-red-500/10 border border-red-500/30 flex items-start justify-between gap-3 text-sm text-red-300"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle size={17} className="text-red-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-medium text-red-200">{error.message}</p>
                {error.code && (
                  <p className="text-[11px] text-red-400/80 uppercase tracking-wide">
                    Error code: {error.code}
                  </p>
                )}
              </div>
            </div>
            {onDismissError && (
              <button
                type="button"
                onClick={onDismissError}
                className="text-red-400 hover:text-red-200 p-1 rounded cursor-pointer shrink-0"
                aria-label="Dismiss error"
              >
                <X size={15} />
              </button>
            )}
          </div>
        )}

        {/* Loading Saved State */}
        {isLoadingSaved && (
          <div className="py-12 flex flex-col items-center justify-center text-zinc-400 space-y-3">
            <div className="w-6 h-6 border-2 border-white border-t-transparent rounded-full animate-spin" />
            <p className="text-sm font-medium">Checking for saved AI analysis...</p>
          </div>
        )}

        {/* Active Generation Loading State */}
        {!isLoadingSaved && isGenerating && (
          <div className="p-6 rounded-xl bg-accent/30 border border-border flex items-center gap-4">
            <div className="w-6 h-6 border-2 border-indigo-400 border-t-transparent rounded-full animate-spin shrink-0" />
            <div>
              <p className="text-sm font-medium text-white">
                Analyzing incident telemetry with AI...
              </p>
              <p className="text-xs text-zinc-400 mt-0.5">
                Reviewing persisted incident timestamps, monitor metadata, and recent check logs.
              </p>
            </div>
          </div>
        )}

        {/* Empty State (no saved analysis yet) */}
        {!isLoadingSaved && !isGenerating && !analysis && (
          <div className="py-10 px-4 text-center border border-dashed border-border rounded-xl bg-accent/15 flex flex-col items-center">
            <div className="h-11 w-11 rounded-full bg-indigo-500/10 border border-indigo-500/25 flex items-center justify-center text-indigo-300 mb-3">
              <Sparkles size={20} />
            </div>
            <p className="text-sm font-semibold text-white">No AI analysis generated yet</p>
            <p className="text-xs text-zinc-400 mt-1 max-w-md">
              Click <span className="text-zinc-200 font-medium">Analyze with AI</span> to generate a
              structured failure classification, probable cause hypothesis, and manual
              troubleshooting checks based on recorded monitoring evidence.
            </p>
          </div>
        )}

        {/* Persisted PENDING State */}
        {!isLoadingSaved && !isGenerating && isPending && (
          <div className="p-5 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-start gap-3">
            <Clock size={18} className="text-amber-400 shrink-0 mt-0.5" />
            <div className="text-xs text-amber-200 space-y-1">
              <p className="font-semibold text-amber-100">Analysis currently in progress</p>
              <p>
                An analysis run started at {formatTimestamp(analysis.updatedAt)} is marked as
                PENDING. Use <span className="font-semibold">Refresh Status</span> to check when it
                completes.
              </p>
            </div>
          </div>
        )}

        {/* Persisted FAILED State */}
        {!isLoadingSaved && !isGenerating && isFailed && (
          <div className="p-5 rounded-xl bg-red-500/10 border border-red-500/30 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 text-red-300 font-semibold text-sm">
                <ShieldAlert size={16} />
                <span>Previous AI analysis attempt failed</span>
              </div>
              <span className="text-xs text-zinc-400">
                Updated: {formatTimestamp(analysis.updatedAt)}
              </span>
            </div>
            <p className="text-xs text-red-200/90">
              {analysis.errorMessage || "The AI provider could not complete analysis for this incident."}
            </p>
          </div>
        )}

        {/* Completed Analysis Display */}
        {!isLoadingSaved && isCompleted && (
          <div className="space-y-5">
            {/* Metadata & Badges Grid */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="p-4 rounded-xl bg-accent/30 border border-border space-y-1.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                  Failure Classification
                </p>
                <div>
                  <span
                    className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-bold border ${
                      CLASSIFICATION_STYLES[analysis.classification] ||
                      CLASSIFICATION_STYLES.UNKNOWN
                    }`}
                  >
                    {analysis.classification || "UNKNOWN"}
                  </span>
                </div>
              </div>

              <div className="p-4 rounded-xl bg-accent/30 border border-border space-y-1.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                  Estimated Severity
                </p>
                <div>
                  <span
                    className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-bold border ${
                      SEVERITY_STYLES[analysis.severity] ||
                      "bg-zinc-700/40 text-zinc-300 border-zinc-600/50"
                    }`}
                  >
                    {analysis.severity || "UNKNOWN"}
                  </span>
                </div>
              </div>

              <div className="p-4 rounded-xl bg-accent/30 border border-border space-y-1.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                  Model Confidence Estimate
                </p>
                <p className="text-base font-bold text-white">
                  {formatConfidenceScore(analysis.confidence)}
                </p>
                <p className="text-[11px] text-zinc-400 leading-snug">
                  Self-reported model estimate based on available logs, not a proven accuracy
                  percentage.
                </p>
              </div>
            </div>

            {/* Summary */}
            <div className="p-4 sm:p-5 rounded-xl bg-accent/20 border border-border space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-300">
                <CheckCircle2 size={14} className="text-indigo-400" />
                <span>Incident Summary</span>
              </div>
              <p className="text-sm text-zinc-100 leading-relaxed whitespace-pre-line">
                {analysis.summary}
              </p>
            </div>

            {/* Probable Cause (explicitly framed as AI Hypothesis) */}
            <div className="p-4 sm:p-5 rounded-xl bg-amber-500/[0.06] border border-amber-500/25 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-amber-300">
                  <Lightbulb size={14} className="text-amber-400" />
                  <span>Probable Causes (AI Hypothesis)</span>
                </div>
                <span className="text-[10px] font-medium px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/25">
                  Unverified Hypothesis
                </span>
              </div>
              <p className="text-sm text-zinc-100 leading-relaxed whitespace-pre-line">
                {analysis.probableCause}
              </p>
              <p className="text-[11px] text-amber-200/75 pt-1">
                AI hypotheses infer likely failure modes from monitoring telemetry and are not
                confirmed root causes until verified directly against your infrastructure.
              </p>
            </div>

            {/* Recommended Verification Checks */}
            <div className="p-4 sm:p-5 rounded-xl bg-accent/20 border border-border space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-300">
                  <ListChecks size={14} className="text-green-400" />
                  <span>Recommended Checks</span>
                </div>
                <span className="text-[11px] text-zinc-400">
                  Manual developer verification steps
                </span>
              </div>

              {analysis.recommendations && analysis.recommendations.length > 0 ? (
                <ol className="space-y-2.5">
                  {analysis.recommendations.map((step, index) => (
                    <li
                      key={`${index}-${step.slice(0, 24)}`}
                      className="flex items-start gap-3 text-sm text-zinc-200 bg-card/60 border border-border/80 rounded-lg p-3"
                    >
                      <span className="h-5 w-5 rounded-full bg-zinc-800 border border-border text-[11px] font-bold text-zinc-300 flex items-center justify-center shrink-0 mt-0.5">
                        {index + 1}
                      </span>
                      <span className="leading-relaxed">{step}</span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-xs text-zinc-400">No troubleshooting steps returned.</p>
              )}
            </div>

            {/* Evidence Limitation Disclosure & Timestamp Footer */}
            <div className="p-3.5 rounded-xl bg-zinc-900/60 border border-border/80 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-[11px] text-zinc-400">
              <div className="flex items-start gap-2">
                <Info size={14} className="text-zinc-400 shrink-0 mt-0.5" />
                <span>
                  {hasLimitedEvidence
                    ? "Available monitoring evidence is limited (no HTTP status code recorded for recent probe failures; DNS, TLS, and server logs are not captured). Verify probable causes directly on the target host."
                    : "Analysis is grounded only in persisted monitoring status codes, latencies, and incident timestamps; raw server logs and DNS/TLS traces are not collected."}
                </span>
              </div>
              <div className="shrink-0 text-zinc-500 whitespace-nowrap">
                {analysis.provider && analysis.model
                  ? `${analysis.provider} · ${analysis.model} · `
                  : ""}
                Updated {formatTimestamp(analysis.updatedAt || analysis.createdAt)}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
