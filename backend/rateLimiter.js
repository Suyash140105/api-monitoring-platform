/**
 * In-memory sliding window rate limiter middleware for Express.
 * Implements strict request throttling without external dependencies.
 */
export function createRateLimiter({
  windowMs = 60 * 1000,
  max = 100,
  message = "Too many requests, please try again later.",
  statusCode = 429,
  keyGenerator,
} = {}) {
  // Store: Map<key, number[]> where number[] is array of request timestamps
  const hits = new Map();

  // Periodic cleanup every minute to prevent memory bloat
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, timestamps] of hits.entries()) {
      const valid = timestamps.filter((t) => now - t < windowMs);
      if (valid.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, valid);
      }
    }
  }, Math.max(windowMs, 30000));

  // Ensure timer does not prevent process exit in tests
  if (cleanupTimer.unref) {
    cleanupTimer.unref();
  }

  const defaultKeyGenerator = (req) => {
    // Prefer req.ip (configured by Express trust proxy), fallback to socket remoteAddress
    return req.ip || req.socket?.remoteAddress || "unknown";
  };

  const getKey = keyGenerator || defaultKeyGenerator;

  const limiter = (req, res, next) => {
    const key = getKey(req);
    const now = Date.now();

    let timestamps = hits.get(key) || [];
    // Filter timestamps within current window
    timestamps = timestamps.filter((t) => now - t < windowMs);

    const remaining = Math.max(0, max - timestamps.length);
    const resetTimeMs = timestamps.length > 0 ? timestamps[0] + windowMs - now : windowMs;
    const resetSeconds = Math.ceil(resetTimeMs / 1000);

    res.setHeader("RateLimit-Limit", max);
    res.setHeader("RateLimit-Remaining", remaining > 0 ? remaining - 1 : 0);
    res.setHeader("RateLimit-Reset", resetSeconds);

    if (timestamps.length >= max) {
      res.setHeader("Retry-After", resetSeconds);
      return res.status(statusCode).json({
        error: message,
      });
    }

    timestamps.push(now);
    hits.set(key, timestamps);
    next();
  };

  // Expose reset method for testing
  limiter.reset = () => {
    hits.clear();
  };

  return limiter;
}
