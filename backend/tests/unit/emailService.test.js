import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearEmailInterceptor,
  createEmailService,
  resolveFrontendUrl,
  sendEmail,
  sendOutageAlert,
  sendRecoveryAlert,
  setEmailInterceptor,
} from "../../emailService.js";

describe("emailService", () => {
  beforeEach(() => {
    clearEmailInterceptor();
  });

  afterEach(() => {
    clearEmailInterceptor();
    vi.unstubAllEnvs();
  });

  describe("resolveFrontendUrl", () => {
    it("prefers FRONTEND_URL over ALLOWED_ORIGINS and strips trailing slash", () => {
      expect(
        resolveFrontendUrl({
          FRONTEND_URL: "https://pulsemonitor.vercel.app/",
          ALLOWED_ORIGINS: "https://other.example.com",
        })
      ).toBe("https://pulsemonitor.vercel.app");
    });

    it("falls back to first valid ALLOWED_ORIGINS or CORS_ORIGIN entry", () => {
      expect(
        resolveFrontendUrl({
          ALLOWED_ORIGINS: "https://app.example.com, https://backup.example.com",
        })
      ).toBe("https://app.example.com");

      expect(
        resolveFrontendUrl({
          CORS_ORIGIN: "https://legacy.example.com/",
        })
      ).toBe("https://legacy.example.com");
    });

    it("ignores invalid candidates and falls back to localhost default", () => {
      expect(
        resolveFrontendUrl({
          FRONTEND_URL: "javascript:alert(1)",
          ALLOWED_ORIGINS: "*",
        })
      ).toBe("http://localhost:5173");
      expect(resolveFrontendUrl({})).toBe("http://localhost:5173");
    });
  });

  describe("alert emails", () => {
    it("uses FRONTEND_URL in outage and recovery HTML links and escapes monitor metadata", async () => {
      vi.stubEnv("FRONTEND_URL", "https://pulsemonitor.vercel.app");
      const sent = [];
      setEmailInterceptor(async (payload) => {
        sent.push(payload);
        return { success: true, intercepted: true };
      });

      const startedAt = new Date("2026-01-01T10:00:00.000Z");
      const resolvedAt = new Date("2026-01-01T10:02:05.000Z");

      await sendOutageAlert({
        to: "owner@example.com",
        monitorName: `<API & "Core">`,
        monitorUrl: "https://api.example.com/health?a=1&b=2",
        startedAt,
      });

      await sendRecoveryAlert({
        to: "owner@example.com",
        monitorName: `<API & "Core">`,
        monitorUrl: "https://api.example.com/health",
        startedAt,
        resolvedAt,
      });

      expect(sent).toHaveLength(2);
      expect(sent[0].html).toContain('href="https://pulsemonitor.vercel.app/incidents"');
      expect(sent[0].html).not.toContain("localhost:5173");
      expect(sent[0].html).toContain("&lt;API &amp; &quot;Core&quot;&gt;");
      expect(sent[1].html).toContain('href="https://pulsemonitor.vercel.app/incidents"');
      expect(sent[1].html).toContain("2m 5s");
    });

    it("mocks dispatch without RESEND_API_KEY and isolates simulated failures", async () => {
      vi.stubEnv("RESEND_API_KEY", "");
      vi.stubEnv("SIMULATE_EMAIL_FAILURE", "");
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const ok = await sendEmail({ to: "a@b.com", subject: "Test", html: "<p>Hi</p>", text: "Hi" });
      expect(ok).toEqual({ success: true, mocked: true });

      vi.stubEnv("SIMULATE_EMAIL_FAILURE", "true");
      const fail = await sendEmail({ to: "a@b.com", subject: "Test", html: "<p>Hi</p>", text: "Hi" });
      expect(fail.success).toBe(false);
      expect(fail.error).toBeInstanceOf(Error);
      expect(logSpy).toHaveBeenCalled();
    });

    it("never throws when interceptor rejects", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      setEmailInterceptor(async () => {
        throw new Error("Boom");
      });
      const res = await sendEmail({ to: "a@b.com", subject: "Test", html: "x", text: "x" });
      expect(res.success).toBe(false);
    });

    it("binds createEmailService strictly to injected env instead of global process.env", async () => {
      vi.stubEnv("FRONTEND_URL", "https://global-should-not-win.example.com");
      vi.stubEnv("SIMULATE_EMAIL_FAILURE", "true");
      vi.spyOn(console, "log").mockImplementation(() => {});

      const svc = createEmailService({
        FRONTEND_URL: "https://injected.example.com",
        RESEND_API_KEY: "",
        SIMULATE_EMAIL_FAILURE: "false",
      });
      const ok = await svc.sendEmail({ to: "a@b.com", subject: "S", html: "h", text: "t" });
      expect(ok).toEqual({ success: true, mocked: true });

      const sent = [];
      setEmailInterceptor(async (payload) => {
        sent.push(payload);
        return { success: true };
      });
      await svc.sendOutageAlert({
        to: "a@b.com",
        monitorName: "API",
        monitorUrl: "https://api.example.com",
        startedAt: new Date(),
      });
      expect(sent[0].html).toContain('href="https://injected.example.com/incidents"');
      expect(sent[0].html).not.toContain("global-should-not-win");
    });
  });
});
