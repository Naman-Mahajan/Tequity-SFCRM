/**
 * src/fakeSfServer.ts
 * Standalone entry point for the fake Salesforce server on Render.
 *
 * Deploy this as a separate Render Web Service.
 * It listens on process.env.PORT (Render sets this automatically).
 *
 * After both services are deployed, set these env vars on the portal service:
 *   SF_BASE_URL          = https://your-fake-sf.onrender.com
 *   PORTAL_WEBHOOK_URL   = https://your-portal.onrender.com/webhooks/salesforce
 *
 * And set this env var on THIS fake-sf service:
 *   PORTAL_WEBHOOK_URL   = https://your-portal.onrender.com/webhooks/salesforce
 */

import express from "express";
import { fakeSfApp } from "./fakeSalesforce";

// fakeSalesforce.ts already builds the full express app — we just need to
// listen on the correct port that Render injects.
const PORT = parseInt(process.env.PORT ?? "3001", 10);

fakeSfApp.listen(PORT, () => {
  console.log(`[FakeSF] Listening on port ${PORT}`);
  console.log(`[FakeSF] Webhook delivery URL: ${process.env.PORTAL_WEBHOOK_URL ?? "(not set yet)"}`);
});
