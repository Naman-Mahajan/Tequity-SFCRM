/**
 * src/server.ts
 * Production entry point — starts the portal HTTP server and sync worker.
 *
 * Used by Render (or any cloud host) as the long-running process.
 * Start command:  node dist/server.js
 *
 * Environment variables (see .env.example):
 *   PORTAL_PORT          default 3000
 *   SF_BASE_URL          Salesforce / fake-SF base URL
 *   SF_INTEGRATION_USER  identity used for outbound SF calls
 *   SF_WEBHOOK_SECRET    HMAC secret for inbound webhook verification
 *   SF_API_TOKEN         Bearer token for outbound SF API calls
 *   SF_RATE_PER_SECOND   rate cap (default 80 in production)
 */

import express from "express";
import { loadDotEnv, config } from "./config";

// Load .env if present (local dev). On Render, vars are set in the dashboard.
loadDotEnv();

import { webhookRouter } from "./webhookHandler";
import { portalRouter } from "./portalApi";
import { SyncWorker } from "./syncWorker";

const app = express();
app.use(express.json());

// ── Root route ────────────────────────────────────────────────────────────────
app.get("/", (_req, res) => {
  res.json({
    service: "Salesforce ↔ Portal Sync API",
    status: "running",
    endpoints: {
      health:        "GET  /health",
      webhooks:      "POST /webhooks/salesforce",
      editRecord:    "PATCH /api/records/:type/:id",
      getRecord:     "GET  /api/records/:type/:id",
      stats:         "GET  /api/stats",
    },
    fakeSalesforce: process.env.SF_BASE_URL,
  });
});

// ── Health check (Render requires a responding HTTP endpoint) ─────────────────
app.get("/health", (_req, res) => {
  res.json({ status: "ok", ts: new Date().toISOString() });
});

// ── Routes ────────────────────────────────────────────────────────────────────
app.use(webhookRouter); // POST /webhooks/salesforce
app.use(portalRouter);  // PATCH/GET /api/records/:type/:id  GET /api/stats

// ── Sync worker ───────────────────────────────────────────────────────────────
const worker = new SyncWorker({
  sfBaseUrl: config.sfBaseUrl,
  ratePerSecond: config.sfRatePerSecond,
});
worker.start();

// ── Start listening ───────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT ?? String(config.portalPort), 10);
app.listen(PORT, () => {
  console.log(`[Server] Portal API listening on port ${PORT}`);
  console.log(`[Server] SF base URL : ${config.sfBaseUrl}`);
  console.log(`[Server] Rate cap    : ${config.sfRatePerSecond} rps`);
  console.log(`[Server] Integration : ${config.sfIntegrationUser}`);
});
