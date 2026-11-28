/**
 * Central config — reads process.env, falls back to demo-safe defaults.
 *
 * Call loadDotEnv() at process entry before any other import reads config,
 * or set the variables in the shell before running.  No external dependency
 * is needed; we parse the .env file ourselves.
 */

import fs from "fs";
import path from "path";

// ── Minimal .env parser ───────────────────────────────────────────────────────
export function loadDotEnv(filePath = path.join(process.cwd(), ".env")): void {
  if (!fs.existsSync(filePath)) return;
  for (const raw of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    // Strip optional surrounding quotes from the value
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    // process.env wins — we never override variables already set in the shell
    if (key && !(key in process.env)) process.env[key] = val;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function int(v: string | undefined, fallback: number): number {
  const n = parseInt(v ?? "", 10);
  return isNaN(n) ? fallback : n;
}
function str(v: string | undefined, fallback: string): string {
  return v && v.length > 0 ? v : fallback;
}

// ── Typed config object ───────────────────────────────────────────────────────
export const config = {
  /** TCP port the portal (webhook handler + edit API) listens on. */
  portalPort: int(process.env.PORTAL_PORT, 3000),

  /** TCP port the fake Salesforce server listens on. */
  sfPort: int(process.env.SF_PORT, 3001),

  /** Base URL of the Salesforce record API (fake or real). */
  sfBaseUrl: str(process.env.SF_BASE_URL, "http://localhost:3001"),

  /** URL the Salesforce server delivers webhooks to. Used by fake SF. */
  portalWebhookUrl: str(
    process.env.PORTAL_WEBHOOK_URL,
    "http://localhost:3000/webhooks/salesforce"
  ),

  /**
   * Email / user-id the portal presents when calling the Salesforce API.
   * Any inbound webhook with changedBy equal to this value is a sync
   * reflection and is dropped from the merge path (loop-detection, §9).
   */
  sfIntegrationUser: str(
    process.env.SF_INTEGRATION_USER,
    "sync@tequity-portal.example"
  ),

  /**
   * Shared secret for HMAC-SHA256 verification of inbound webhooks.
   * Empty string → skip verification (demo only; never empty in production).
   */
  sfWebhookSecret: process.env.SF_WEBHOOK_SECRET ?? "",

  /**
   * Bearer token for outbound Salesforce record API calls.
   * In production this is refreshed via an OAuth2 client-credentials flow.
   */
  sfApiToken: str(process.env.SF_API_TOKEN, "demo-token"),

  /**
   * Maximum outbound requests per second to Salesforce.
   * Production target per design: 80 (20 % headroom under the 100 rps cap).
   * Demo default: 5 — makes throttling visible without long waits.
   */
  sfRatePerSecond: int(process.env.SF_RATE_PER_SECOND, 5),
} as const;
