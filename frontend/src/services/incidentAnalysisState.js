/**
 * Pure state machine and transition helpers for the AI Incident Analyst UI.
 * Shared between React UI components and automated state/integration tests.
 */

export const initialAnalysisUiState = {
  isLoadingSaved: true,
  isGenerating: false,
  analysis: null,
  error: null,
  confirmingRegenerate: false,
};

export function analysisUiReducer(state, action) {
  switch (action.type) {
    case "LOAD_START":
      return {
        ...state,
        isLoadingSaved: true,
        error: null,
      };
    case "LOAD_SUCCESS":
      return {
        ...state,
        isLoadingSaved: false,
        analysis: action.analysis,
        error: null,
      };
    case "LOAD_ERROR":
      return {
        ...state,
        isLoadingSaved: false,
        error: action.error,
      };
    case "GENERATE_START":
      return {
        ...state,
        isGenerating: true,
        error: null,
        confirmingRegenerate: false,
      };
    case "GENERATE_SUCCESS":
      return {
        ...state,
        isGenerating: false,
        analysis: action.analysis,
        error: null,
        confirmingRegenerate: false,
      };
    case "GENERATE_ERROR":
      return {
        ...state,
        isGenerating: false,
        error: action.error,
        confirmingRegenerate: false,
      };
    case "REQUEST_REGENERATE_CONFIRM":
      return {
        ...state,
        confirmingRegenerate: true,
      };
    case "CANCEL_REGENERATE_CONFIRM":
      return {
        ...state,
        confirmingRegenerate: false,
      };
    case "CLEAR_ERROR":
      return {
        ...state,
        error: null,
      };
    default:
      return state;
  }
}
