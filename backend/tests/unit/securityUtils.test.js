import { describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import {
  escapeHtml,
  parsePositiveInt,
  validateMonitorInput,
  validateRegisterInput,
  validateLoginInput,
  isValidOrigin,
  parseAndValidateAllowedOrigins,
  resolveAllowedOrigins,
  parseTrustProxy,
} from "../../securityUtils.js";
import { createRateLimiter } from "../../rateLimiter.js";

describe("securityUtils", () => {
  describe("escapeHtml", () => {
    it("escapes HTML special characters and handles non-strings", () => {
      expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
        "&lt;script&gt;alert(&quot;x&quot; &amp; &#039;y&#039;)&lt;/script&gt;"
      );
      expect(escapeHtml(null)).toBe("");
      expect(escapeHtml(123)).toBe("");
    });
  });

  describe("parsePositiveInt", () => {
    it("accepts valid positive integers and rejects invalid values", () => {
      expect(parsePositiveInt("42")).toBe(42);
      expect(parsePositiveInt(" 7 ")).toBe(7);
      expect(parsePositiveInt(1)).toBe(1);
      expect(parsePositiveInt("0")).toBeNull();
      expect(parsePositiveInt("-1")).toBeNull();
      expect(parsePositiveInt("1.5")).toBeNull();
      expect(parsePositiveInt("abc")).toBeNull();
      expect(parsePositiveInt("9999999999999999999999")).toBeNull();
      expect(parsePositiveInt(null)).toBeNull();
      expect(parsePositiveInt(undefined)).toBeNull();
    });
  });

  describe("validateMonitorInput", () => {
    it("rejects null, empty names, oversized names, bad protocols, credentials, and bad intervals", () => {
      expect(validateMonitorInput(null).isValid).toBe(false);
      expect(validateMonitorInput({ name: "   ", url: "https://example.com", interval: 5 }).isValid).toBe(false);
      expect(validateMonitorInput({ name: "a".repeat(101), url: "https://example.com", interval: 5 }).isValid).toBe(false);
      expect(validateMonitorInput({ name: "API", url: "", interval: 5 }).isValid).toBe(false);
      expect(validateMonitorInput({ name: "API", url: "x".repeat(2049), interval: 5 }).isValid).toBe(false);
      expect(validateMonitorInput({ name: "API", url: "not-a-url", interval: 5 }).isValid).toBe(false);
      expect(validateMonitorInput({ name: "API", url: "ftp://example.com", interval: 5 }).isValid).toBe(false);
      expect(validateMonitorInput({ name: "API", url: "javascript:alert(1)", interval: 5 }).isValid).toBe(false);
      expect(validateMonitorInput({ name: "API", url: "http://user:pass@example.com", interval: 5 }).isValid).toBe(false);
      expect(validateMonitorInput({ name: "API", url: "https://example.com", interval: 3 }).isValid).toBe(false);
      expect(validateMonitorInput({ name: "API", url: "https://example.com", interval: -5 }).isValid).toBe(false);
    });

    it("accepts and trims valid monitor input for allowed intervals", () => {
      for (const interval of [1, 5, 15]) {
        const res = validateMonitorInput({
          name: "  Production API  ",
          url: "  https://api.example.com/health  ",
          interval: String(interval),
        });
        expect(res).toEqual({
          isValid: true,
          data: {
            name: "Production API",
            url: "https://api.example.com/health",
            interval,
          },
        });
      }
    });
  });

  describe("validateRegisterInput & validateLoginInput", () => {
    it("validates register input including bcrypt 72-character limit", () => {
      expect(validateRegisterInput(null).isValid).toBe(false);
      expect(validateRegisterInput({ name: "", email: "a@b.com", password: "password123" }).isValid).toBe(false);
      expect(validateRegisterInput({ name: "a".repeat(101), email: "a@b.com", password: "password123" }).isValid).toBe(false);
      expect(validateRegisterInput({ name: "User", email: "bad-email", password: "password123" }).isValid).toBe(false);
      expect(validateRegisterInput({ name: "User", email: "u@example.com", password: "123" }).isValid).toBe(false);
      expect(validateRegisterInput({ name: "User", email: "u@example.com", password: "a".repeat(73) }).isValid).toBe(false);

      const ok = validateRegisterInput({
        name: "  Jane Doe ",
        email: "  Jane@Example.COM ",
        password: "a".repeat(72),
      });
      expect(ok.isValid).toBe(true);
      expect(ok.data.name).toBe("Jane Doe");
      expect(ok.data.email).toBe("jane@example.com");
    });

    it("validates login input and normalizes email", () => {
      expect(validateLoginInput(null).isValid).toBe(false);
      expect(validateLoginInput({ email: "", password: "pw" }).isValid).toBe(false);
      expect(validateLoginInput({ email: "bad", password: "pw" }).isValid).toBe(false);
      expect(validateLoginInput({ email: "u@example.com", password: "" }).isValid).toBe(false);
      expect(validateLoginInput({ email: "u@example.com", password: "x".repeat(129) }).isValid).toBe(false);

      const ok = validateLoginInput({ email: " USER@Example.com ", password: "pw" });
      expect(ok).toEqual({ isValid: true, data: { email: "user@example.com", password: "pw" } });
    });
  });

  describe("CORS origin validation", () => {
    it("accepts strict RFC 6454 origins and rejects wildcards, paths, queries, and credentials", () => {
      expect(isValidOrigin("https://pulsemonitor.vercel.app")).toBe(true);
      expect(isValidOrigin("http://localhost:5173")).toBe(true);
      expect(isValidOrigin("https://app.example.com:8443")).toBe(true);
      expect(isValidOrigin("*")).toBe(false);
      expect(isValidOrigin("null")).toBe(false);
      expect(isValidOrigin("https://example.com/")).toBe(false);
      expect(isValidOrigin("https://example.com/app")).toBe(false);
      expect(isValidOrigin("https://example.com?foo=1")).toBe(false);
      expect(isValidOrigin("https://user:pass@example.com")).toBe(false);
      expect(isValidOrigin("ftp://example.com")).toBe(false);
    });

    it("parses and deduplicates ALLOWED_ORIGINS", () => {
      const ok = parseAndValidateAllowedOrigins(
        "https://a.example.com, https://b.example.com, https://a.example.com"
      );
      expect(ok.isValid).toBe(true);
      expect(ok.origins).toEqual(["https://a.example.com", "https://b.example.com"]);
      expect(parseAndValidateAllowedOrigins("").isValid).toBe(false);
      expect(parseAndValidateAllowedOrigins("https://ok.com, *").isValid).toBe(false);
      expect(parseAndValidateAllowedOrigins(null).isValid).toBe(false);
    });

    it("resolves dev defaults, production strictness, and legacy CORS_ORIGIN fallback", () => {
      const dev = resolveAllowedOrigins({ NODE_ENV: "development" });
      expect(dev.isValid).toBe(true);
      expect(dev.origins).toContain("http://localhost:5173");
      expect(dev.origins).toContain("http://127.0.0.1:5173");

      const devMerged = resolveAllowedOrigins({
        NODE_ENV: "development",
        ALLOWED_ORIGINS: "https://preview.example.com",
      });
      expect(devMerged.origins).toContain("https://preview.example.com");
      expect(devMerged.origins).toContain("http://localhost:5173");

      const prodMissing = resolveAllowedOrigins({ NODE_ENV: "production" });
      expect(prodMissing.isValid).toBe(false);

      const prodValid = resolveAllowedOrigins({
        NODE_ENV: "production",
        ALLOWED_ORIGINS: "https://pulsemonitor.vercel.app",
      });
      expect(prodValid).toEqual({
        isValid: true,
        origins: ["https://pulsemonitor.vercel.app"],
      });

      const prodLegacy = resolveAllowedOrigins({
        NODE_ENV: "production",
        CORS_ORIGIN: "https://legacy.example.com",
      });
      expect(prodLegacy).toEqual({
        isValid: true,
        origins: ["https://legacy.example.com"],
      });
    });
  });

  describe("parseTrustProxy", () => {
    it("parses valid hop counts and rejects unconditional true or invalid values", () => {
      expect(parseTrustProxy(undefined)).toEqual({ isValid: true, trustProxy: false, hops: 0 });
      expect(parseTrustProxy("")).toEqual({ isValid: true, trustProxy: false, hops: 0 });
      expect(parseTrustProxy("false")).toEqual({ isValid: true, trustProxy: false, hops: 0 });
      expect(parseTrustProxy("0")).toEqual({ isValid: true, trustProxy: false, hops: 0 });
      expect(parseTrustProxy("1")).toEqual({ isValid: true, trustProxy: 1, hops: 1 });
      expect(parseTrustProxy("2")).toEqual({ isValid: true, trustProxy: 2, hops: 2 });
      expect(parseTrustProxy("true").isValid).toBe(false);
      expect(parseTrustProxy("abc").isValid).toBe(false);
      expect(parseTrustProxy("-1").isValid).toBe(false);
      expect(parseTrustProxy("25").isValid).toBe(false);
    });
  });

  describe("createRateLimiter", () => {
    it("throttles requests past max, emits headers, isolates keys, and respects trust proxy", async () => {
      const app = express();
      app.set("trust proxy", 1);
      const limiter = createRateLimiter({ windowMs: 60_000, max: 2, message: "Limited" });
      app.get("/ping", limiter, (_req, res) => res.json({ ok: true }));

      const r1 = await request(app).get("/ping").set("X-Forwarded-For", "203.0.113.1");
      const r2 = await request(app).get("/ping").set("X-Forwarded-For", "203.0.113.1");
      const r3 = await request(app).get("/ping").set("X-Forwarded-For", "203.0.113.1");
      const otherClient = await request(app).get("/ping").set("X-Forwarded-For", "203.0.113.2");

      expect(r1.status).toBe(200);
      expect(r1.headers["ratelimit-limit"]).toBe("2");
      expect(r1.headers["ratelimit-remaining"]).toBe("1");
      expect(r2.status).toBe(200);
      expect(r2.headers["ratelimit-remaining"]).toBe("0");
      expect(r3.status).toBe(429);
      expect(r3.headers["retry-after"]).toBeTruthy();
      expect(r3.body.error).toBe("Limited");
      expect(otherClient.status).toBe(200);

      limiter.reset();
      const afterReset = await request(app).get("/ping").set("X-Forwarded-For", "203.0.113.1");
      expect(afterReset.status).toBe(200);
    });
  });
});
