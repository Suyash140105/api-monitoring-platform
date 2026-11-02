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
