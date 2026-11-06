/**
 * Security and validation utilities for PulseMonitor.
 */

const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
const ALLOWED_INTERVALS = [1, 5, 15];

/**
 * Escapes special HTML characters to prevent HTML/XSS injection in emails and rendered templates.
 */
export function escapeHtml(str) {
  if (typeof str !== "string") return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Safely parses a route parameter into a positive integer, returning null if invalid.
 */
export function parsePositiveInt(val) {
  if (val === null || val === undefined) return null;
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) return null;
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

/**
 * Validates monitor creation/update payloads.
 */
export function validateMonitorInput(body) {
  if (!body || typeof body !== "object") {
    return { isValid: false, error: "Invalid request payload" };
  }

  const { name, url, interval } = body;

  if (typeof name !== "string" || name.trim().length === 0) {
    return {
      isValid: false,
      error: "Name is required and cannot be empty or whitespace",
    };
  }

  const trimmedName = name.trim();
  if (trimmedName.length > 100) {
    return {
      isValid: false,
      error: "Monitor name cannot exceed 100 characters",
    };
  }

  if (typeof url !== "string" || url.trim().length === 0) {
    return {
      isValid: false,
      error: "URL is required",
    };
  }

  const trimmedUrl = url.trim();
  if (trimmedUrl.length > 2048) {
    return {
      isValid: false,
      error: "URL cannot exceed 2048 characters",
    };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(trimmedUrl);
  } catch {
    return {
      isValid: false,
      error: "Invalid URL format",
    };
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return {
      isValid: false,
      error: "URL must use HTTP or HTTPS protocol",
    };
  }

  if (parsedUrl.username || parsedUrl.password) {
    return {
      isValid: false,
      error: "Credentials in URL are not allowed",
    };
  }

  const numInterval = Number(interval);
  if (!Number.isInteger(numInterval) || !ALLOWED_INTERVALS.includes(numInterval)) {
    return {
      isValid: false,
      error: "Interval must be 1, 5, or 15 minutes",
    };
  }

  return {
    isValid: true,
    data: {
      name: trimmedName,
      url: trimmedUrl,
      interval: numInterval,
    },
  };
}

/**
 * Validates user registration payload.
 * Limits password length to 72 characters to prevent bcrypt CPU exhaustion attacks.
 */
export function validateRegisterInput(body) {
  if (!body || typeof body !== "object") {
    return { isValid: false, error: "Invalid request payload" };
  }

  const { name, email, password } = body;

  if (typeof name !== "string" || name.trim().length === 0) {
    return {
      isValid: false,
      error: "Name is required and cannot be empty",
    };
  }

  const trimmedName = name.trim();
  if (trimmedName.length > 100) {
    return {
      isValid: false,
      error: "Name cannot exceed 100 characters",
    };
  }

  if (typeof email !== "string" || email.trim().length === 0) {
    return {
      isValid: false,
      error: "Email is required",
    };
  }

  const normalizedEmail = email.trim().toLowerCase();
  if (normalizedEmail.length > 254 || !EMAIL_REGEX.test(normalizedEmail)) {
    return {
      isValid: false,
      error: "Invalid email format",
    };
  }

  if (typeof password !== "string" || password.length < 6) {
    return {
      isValid: false,
      error: "Password must be at least 6 characters long",
    };
  }

  if (password.length > 72) {
    return {
      isValid: false,
      error: "Password cannot exceed 72 characters",
    };
  }

  return {
    isValid: true,
    data: {
      name: trimmedName,
      email: normalizedEmail,
      password,
    },
  };
}

/**
 * Validates user login payload.
 */
export function validateLoginInput(body) {
  if (!body || typeof body !== "object") {
    return { isValid: false, error: "Invalid request payload" };
  }

  const { email, password } = body;

  if (typeof email !== "string" || email.trim().length === 0) {
    return {
      isValid: false,
      error: "Email is required",
    };
  }

  const normalizedEmail = email.trim().toLowerCase();
  if (normalizedEmail.length > 254 || !EMAIL_REGEX.test(normalizedEmail)) {
    return {
      isValid: false,
      error: "Invalid email format",
    };
  }

  if (typeof password !== "string" || password.length === 0) {
    return {
      isValid: false,
      error: "Password is required",
    };
  }

  if (password.length > 128) {
    return {
      isValid: false,
      error: "Password is too long",
    };
  }

  return {
    isValid: true,
    data: {
      email: normalizedEmail,
      password,
    },
  };
}

/**
 * Validates whether a string is a well-formed Web Origin (RFC 6454).
 * Origins must be protocol://host[:port] with no trailing slash, path, query, or credentials.
 * Wildcards ('*') and 'null' origins are strictly rejected.
 */
export function isValidOrigin(originStr) {
  if (typeof originStr !== "string") return false;
  const trimmed = originStr.trim();
  if (!trimmed || trimmed === "*" || trimmed === "null") return false;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    // An origin must strictly match parsed.origin (no path, trailing slash, query, or hash)
    return parsed.origin === trimmed;
  } catch {
    return false;
  }
}

/**
 * Parses and validates a comma-separated list of allowed origins.
 */
export function parseAndValidateAllowedOrigins(rawOriginsStr) {
  if (typeof rawOriginsStr !== "string") {
    return { isValid: false, origins: [], error: "ALLOWED_ORIGINS must be a string" };
  }

  const entries = rawOriginsStr.split(",").map((s) => s.trim()).filter(Boolean);
  if (entries.length === 0) {
    return { isValid: false, origins: [], error: "ALLOWED_ORIGINS cannot be empty" };
  }

  for (const entry of entries) {
    if (!isValidOrigin(entry)) {
      return {
        isValid: false,
        origins: [],
        error: `Invalid origin in ALLOWED_ORIGINS: "${entry}". Origins must be in the format protocol://host[:port] without paths, query strings, or wildcards.`,
      };
    }
  }

  return { isValid: true, origins: Array.from(new Set(entries)) };
}

/**
 * Resolves the effective CORS allowed origins based on environment.
 * In production:
 *   - ALLOWED_ORIGINS (or legacy CORS_ORIGIN) is mandatory and strictly validated.
 *   - Localhost defaults are NEVER included.
 * In development:
 *   - Localhost defaults (http://localhost:5173, http://127.0.0.1:5173) are included.
 *   - Any configured ALLOWED_ORIGINS or CORS_ORIGIN are validated and merged.
 */
export function resolveAllowedOrigins(env = process.env) {
  const isProduction = env.NODE_ENV === "production";
  // Support ALLOWED_ORIGINS with backward-compatible fallback to legacy CORS_ORIGIN
  const rawOrigins =
    typeof env.ALLOWED_ORIGINS === "string" && env.ALLOWED_ORIGINS.trim()
      ? env.ALLOWED_ORIGINS
      : (typeof env.CORS_ORIGIN === "string" && env.CORS_ORIGIN.trim() ? env.CORS_ORIGIN : null);

  if (isProduction) {
    if (!rawOrigins) {
      return {
        isValid: false,
        origins: [],
        error: "ALLOWED_ORIGINS (or legacy CORS_ORIGIN) environment variable is required and cannot be empty in production",
      };
    }
    return parseAndValidateAllowedOrigins(rawOrigins);
  }

  // Development / Test environment defaults
  const devDefaults = ["http://localhost:5173", "http://127.0.0.1:5173"];
  if (rawOrigins) {
    const parsed = parseAndValidateAllowedOrigins(rawOrigins);
    if (!parsed.isValid) {
      return parsed;
    }
    return {
      isValid: true,
      origins: Array.from(new Set([...devDefaults, ...parsed.origins])),
    };
  }

  return { isValid: true, origins: devDefaults };
}

/**
 * Validates and parses the TRUST_PROXY environment variable.
 * Requirements:
 *   - Default: false (0 hops, trust no proxies).
 *   - Numeric hop count: 0 (disabled), 1, 2, ...
 *   - String "false" or "0" disables proxy trust.
 *   - Unconditional "true" is rejected to prevent trusting arbitrary client headers.
 */
export function parseTrustProxy(val) {
  if (val === undefined || val === null || (typeof val === "string" && val.trim() === "")) {
    return { isValid: true, trustProxy: false, hops: 0 };
  }

  const str = String(val).trim().toLowerCase();

  if (str === "false" || str === "0") {
    return { isValid: true, trustProxy: false, hops: 0 };
  }

  if (str === "true") {
    return {
      isValid: false,
      trustProxy: false,
      hops: 0,
      error: 'Unconditional "trust proxy = true" is forbidden. Specify a positive integer hop count (e.g., TRUST_PROXY=1) or disable with "0" or "false".',
    };
  }

  if (!/^\d+$/.test(str)) {
    return {
      isValid: false,
      trustProxy: false,
      hops: 0,
      error: `Invalid TRUST_PROXY configuration: "${val}". Must be a non-negative integer hop count (e.g., 0, 1, 2) or "false".`,
    };
  }

  const hops = Number(str);
  if (!Number.isSafeInteger(hops) || hops < 0 || hops > 20) {
    return {
      isValid: false,
      trustProxy: false,
      hops: 0,
      error: `Invalid TRUST_PROXY hop count: ${hops}. Maximum supported proxy hop count is 20.`,
    };
  }

  return { isValid: true, trustProxy: hops, hops };
}
