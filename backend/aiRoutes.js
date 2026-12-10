import express from "express";
import { parsePositiveInt } from "./securityUtils.js";
import { AiServiceError } from "./aiService.js";

/**
 * Creates Express router for authenticated incident AI analysis endpoints.
 * Mounted at /api/incidents in server.js.
 */
export function createAiIncidentRouter({
  requireAuth,
  aiAnalyst,
  analysisLimiter,
} = {}) {
  const router = express.Router();
  const writeMiddlewares = analysisLimiter ? [requireAuth, analysisLimiter] : [requireAuth];

  function validateEmptyOrObjectBody(request) {
    if (request.body === undefined || request.body === null) {
      return true;
    }
    return typeof request.body === "object" && !Array.isArray(request.body);
  }

  function handleRouteError(error, response, next) {
    if (error instanceof AiServiceError) {
      return response.status(error.statusCode).json({
        error: error.message,
        code: error.code,
      });
    }
    return next(error);
  }

  // Retrieve saved AI analysis for an owned incident
  router.get("/:id/analysis", requireAuth, async (request, response, next) => {
    try {
      const incidentId = parsePositiveInt(request.params.id);
      if (!incidentId) {
        return response.status(400).json({ error: "Invalid incident ID" });
      }

      const analysis = await aiAnalyst.getSavedAnalysis({
        incidentId,
        userId: request.user.id,
      });

      return response.status(200).json(analysis);
    } catch (error) {
      return handleRouteError(error, response, next);
    }
  });

  // Request AI analysis for an owned incident (idempotent if already COMPLETED)
  router.post("/:id/analysis", ...writeMiddlewares, async (request, response, next) => {
    try {
      const incidentId = parsePositiveInt(request.params.id);
      if (!incidentId) {
        return response.status(400).json({ error: "Invalid incident ID" });
      }

      if (!validateEmptyOrObjectBody(request)) {
        return response.status(400).json({ error: "Invalid request payload" });
      }

      const { analysis, created } = await aiAnalyst.analyzeIncident({
        incidentId,
        userId: request.user.id,
        regenerate: false,
      });

      return response.status(created ? 201 : 200).json(analysis);
    } catch (error) {
      return handleRouteError(error, response, next);
    }
  });

  // Controlled regeneration of AI analysis for an owned incident
  router.post("/:id/analysis/regenerate", ...writeMiddlewares, async (request, response, next) => {
    try {
      const incidentId = parsePositiveInt(request.params.id);
      if (!incidentId) {
        return response.status(400).json({ error: "Invalid incident ID" });
      }

      if (!validateEmptyOrObjectBody(request)) {
        return response.status(400).json({ error: "Invalid request payload" });
      }

      const { analysis } = await aiAnalyst.analyzeIncident({
        incidentId,
        userId: request.user.id,
        regenerate: true,
      });

      return response.status(200).json(analysis);
    } catch (error) {
      return handleRouteError(error, response, next);
    }
  });

  return router;
}
