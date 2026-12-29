import { Resend } from "resend";
import { escapeHtml, isValidOrigin } from "./securityUtils.js";

const DEFAULT_FRONTEND_URL = "http://localhost:5173";

/**
 * Resolves the base frontend URL used in alert email links.
 * Precedence: FRONTEND_URL -> first valid entry in ALLOWED_ORIGINS/CORS_ORIGIN -> localhost default.
 */
export function resolveFrontendUrl(env = process.env) {
  const candidates = [];

  if (typeof env.FRONTEND_URL === "string" && env.FRONTEND_URL.trim()) {
    candidates.push(env.FRONTEND_URL.trim().replace(/\/+$/, ""));
  }

  const rawOrigins =
    typeof env.ALLOWED_ORIGINS === "string" && env.ALLOWED_ORIGINS.trim()
      ? env.ALLOWED_ORIGINS
      : (typeof env.CORS_ORIGIN === "string" && env.CORS_ORIGIN.trim() ? env.CORS_ORIGIN : "");

  if (rawOrigins) {
    for (const entry of rawOrigins.split(",")) {
      const trimmed = entry.trim().replace(/\/+$/, "");
      if (trimmed) candidates.push(trimmed);
    }
  }

  for (const candidate of candidates) {
    if (isValidOrigin(candidate)) {
      return candidate;
    }
    try {
      const parsed = new URL(candidate);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !parsed.username &&
        !parsed.password
      ) {
        return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
      }
    } catch {
      // Ignore invalid candidate and continue to fallback
    }
  }

  return DEFAULT_FRONTEND_URL;
}

const resendClientsByKey = new Map();

function getResendClient(apiKey) {
  if (!apiKey) return null;
  if (!resendClientsByKey.has(apiKey)) {
    resendClientsByKey.set(apiKey, new Resend(apiKey));
  }
  return resendClientsByKey.get(apiKey);
}

// Interceptor hook for automated testing without sending real emails
let emailInterceptor = null;

export function setEmailInterceptor(fn) {
  emailInterceptor = fn;
}

export function clearEmailInterceptor() {
  emailInterceptor = null;
}

export async function sendEmail({ to, subject, html, text, env = process.env }) {
  try {
    // If an interceptor is registered (e.g. during tests), delegate to it
    if (emailInterceptor) {
      return await emailInterceptor({ to, subject, html, text });
    }

    const apiKey = env.RESEND_API_KEY;
    const fromEmail = env.ALERT_FROM_EMAIL || "alerts@pulsemonitor.dev";

    console.log("[EMAIL_OUTBOX]:" + JSON.stringify({ to, subject, text, from: fromEmail }));

    if (env.SIMULATE_EMAIL_FAILURE === "true") {
      console.log(`[EmailService] Simulated delivery failure for ${to}`);
      return { success: false, error: new Error("Simulated Resend API delivery failure") };
    }

    if (!apiKey) {
      console.log(
        `[EmailService] No RESEND_API_KEY configured. Mocked dispatch to ${to}: "${subject}"`
      );
      return { success: true, mocked: true };
    }

    const resend = getResendClient(apiKey);
    const { data, error } = await resend.emails.send({
      from: fromEmail,
      to,
      subject,
      html,
      text: text || html,
    });

    if (error) {
      console.error(`[EmailService] Resend API error sending to ${to}:`, error);
      return { success: false, error };
    }

    console.log(`[EmailService] Alert email successfully sent to ${to} (id: ${data?.id})`);
    return { success: true, data };
  } catch (error) {
    console.error(`[EmailService] Unexpected error sending alert to ${to}:`, error);
    // Never crash the caller or scheduler
    return { success: false, error };
  }
}

export async function sendOutageAlert({ to, monitorName, monitorUrl, startedAt, env = process.env }) {
  const safeName = escapeHtml(monitorName);
  const safeUrl = escapeHtml(monitorUrl);
  const safeIncidentsUrl = escapeHtml(`${resolveFrontendUrl(env)}/incidents`);
  const formattedTime = new Date(startedAt).toUTCString();
  const subject = `[PulseMonitor] Monitor Down — ${safeName}`;
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background-color: #09090b; color: #f4f4f5; border: 1px solid #27272a; border-radius: 12px;">
      <h2 style="color: #ef4444; margin-top: 0;">🔴 Alert: Monitor Down</h2>
      <p style="color: #a1a1aa; font-size: 14px;">One of your monitored services failed a health check and is currently unreachable.</p>
      
      <div style="background-color: #18181b; padding: 16px; border-radius: 8px; border: 1px solid #27272a; margin: 20px 0;">
        <p style="margin: 6px 0;"><strong>Service Name:</strong> ${safeName}</p>
        <p style="margin: 6px 0;"><strong>Target URL:</strong> <a href="${safeUrl}" style="color: #3b82f6;">${safeUrl}</a></p>
        <p style="margin: 6px 0;"><strong>Current Status:</strong> <span style="color: #ef4444; font-weight: bold;">Down</span></p>
        <p style="margin: 6px 0;"><strong>Incident Started:</strong> ${formattedTime}</p>
      </div>

      <p style="font-size: 13px; color: #a1a1aa;">
        Please inspect your server logs or open your PulseMonitor dashboard to investigate.
      </p>
      
      <div style="margin-top: 24px;">
        <a href="${safeIncidentsUrl}" style="display: inline-block; background-color: #ffffff; color: #000000; font-weight: 600; padding: 10px 18px; border-radius: 6px; text-decoration: none; font-size: 13px;">View Incidents in PulseMonitor</a>
      </div>
    </div>
  `;

  return sendEmail({
    to,
    subject,
    html,
    text: `[PulseMonitor] Alert: ${safeName} is Down.\nTarget URL: ${safeUrl}\nIncident Started: ${formattedTime}\nStatus: Down\nPlease inspect your server logs or open PulseMonitor.`,
    env,
  });
}

export async function sendRecoveryAlert({ to, monitorName, monitorUrl, startedAt, resolvedAt, env = process.env }) {
  const safeName = escapeHtml(monitorName);
  const safeUrl = escapeHtml(monitorUrl);
  const safeIncidentsUrl = escapeHtml(`${resolveFrontendUrl(env)}/incidents`);
  const startTime = new Date(startedAt).toUTCString();
  const recoverTime = new Date(resolvedAt).toUTCString();
  const durationMs = Math.max(0, new Date(resolvedAt).getTime() - new Date(startedAt).getTime());
  const diffSec = Math.floor(durationMs / 1000);
  let durationStr = `${diffSec}s`;
  if (diffSec >= 60) {
    const min = Math.floor(diffSec / 60);
    const sec = diffSec % 60;
    durationStr = `${min}m ${sec}s`;
  }

  const subject = `[PulseMonitor] Monitor Recovered — ${safeName}`;
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background-color: #09090b; color: #f4f4f5; border: 1px solid #27272a; border-radius: 12px;">
      <h2 style="color: #22c55e; margin-top: 0;">🟢 Resolved: Monitor Recovered</h2>
      <p style="color: #a1a1aa; font-size: 14px;">Your service responded successfully to health checks and has returned to operational status.</p>
      
      <div style="background-color: #18181b; padding: 16px; border-radius: 8px; border: 1px solid #27272a; margin: 20px 0;">
        <p style="margin: 6px 0;"><strong>Service Name:</strong> ${safeName}</p>
        <p style="margin: 6px 0;"><strong>Target URL:</strong> <a href="${safeUrl}" style="color: #3b82f6;">${safeUrl}</a></p>
        <p style="margin: 6px 0;"><strong>Current Status:</strong> <span style="color: #22c55e; font-weight: bold;">Healthy</span></p>
        <p style="margin: 6px 0;"><strong>Incident Started:</strong> ${startTime}</p>
        <p style="margin: 6px 0;"><strong>Incident Resolved:</strong> ${recoverTime}</p>
        <p style="margin: 6px 0;"><strong>Total Downtime:</strong> ${durationStr}</p>
      </div>

      <div style="margin-top: 24px;">
        <a href="${safeIncidentsUrl}" style="display: inline-block; background-color: #ffffff; color: #000000; font-weight: 600; padding: 10px 18px; border-radius: 6px; text-decoration: none; font-size: 13px;">View Dashboard</a>
      </div>
    </div>
  `;

  return sendEmail({
    to,
    subject,
    html,
    text: `[PulseMonitor] Resolved: ${safeName} has Recovered.\nTarget URL: ${safeUrl}\nIncident Started: ${startTime}\nResolved: ${recoverTime}\nTotal Downtime: ${durationStr}\nStatus: Healthy.`,
    env,
  });
}

/**
 * Creates an email service bound to a specific env object so injected configuration
 * in createApp({ env }) does not fall back to global process.env.
 */
export function createEmailService(env = process.env) {
  return {
    sendEmail: (params) => sendEmail({ ...params, env }),
    sendOutageAlert: (params) => sendOutageAlert({ ...params, env }),
    sendRecoveryAlert: (params) => sendRecoveryAlert({ ...params, env }),
  };
}
