/**
 * demo.ts — exercises the four rules from the design document.
 *
 * Run with:  npm run demo:cjs
 *
 * Config is read from a .env file if present (see .env.example).
 * Without a .env file the defaults in src/config.ts are demo-safe,
 * so a fresh checkout works with just: npm install && npm run demo:cjs
 *
 * What it shows, in order:
 *   Scenario 1 — Duplicate webhook       (design §8, Rule 1)
 *   Scenario 2 — Out-of-order webhook    (design §8, Rule 2)
 *   Scenario 3 — Sync loop prevention    (design §9, Rule 3)
 *   Scenario 4 — 6-hour outage + restart (design §10, Rule 4)
 */

// Load .env before anything else reads process.env
import { loadDotEnv, config } from "./config";
loadDotEnv();

import express from "express";
import http from "http";
import { startFakeSalesforce } from "./fakeSalesforce";
import { portalRouter } from "./portalApi";
import { webhookRouter } from "./webhookHandler";
import { SyncWorker } from "./syncWorker";
import {
  dumpState,
  getHistory,
  getRecord,
  resetAll,
} from "./store";
import { SalesforceWebhook } from "./types";
import { v4 as uuidv4 } from "uuid";
import fs from "fs";
import path from "path";

// ── Ports / URLs from config ──────────────────────────────────────────────────
const PORTAL_PORT    = config.portalPort;
const SF_PORT        = config.sfPort;
const SF_BASE        = config.sfBaseUrl;
const PORTAL_WEBHOOK = config.portalWebhookUrl;

// ── Colour helpers ────────────────────────────────────────────────────────────
const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  dim: "\x1b[2m",
};

function header(title: string): void {
  console.log(`\n${C.bold}${C.cyan}${"─".repeat(60)}${C.reset}`);
  console.log(`${C.bold}${C.cyan}  ${title}${C.reset}`);
  console.log(`${C.bold}${C.cyan}${"─".repeat(60)}${C.reset}`);
}

function pass(msg: string): void {
  console.log(`${C.green}  ✓ PASS${C.reset}  ${msg}`);
}

function fail(msg: string): void {
  console.log(`${C.red}  ✗ FAIL${C.reset}  ${msg}`);
}

function info(msg: string): void {
  console.log(`${C.dim}         ${msg}${C.reset}`);
}

function assert(cond: boolean, msg: string): void {
  if (cond) pass(msg);
  else fail(msg);
}

// ── HTTP helpers ─────────────────────────────────────────────────────────────

function httpRequest(
  method: string,
  url: string,
  body?: object,
  extraHeaders?: Record<string, string>
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const bodyStr = body ? JSON.stringify(body) : undefined;
    const opts: http.RequestOptions = {
      hostname: parsed.hostname,
      port: parseInt(parsed.port || "80"),
      path: parsed.pathname + parsed.search,
      method,
      headers: {
        "Content-Type": "application/json",
        ...(bodyStr ? { "Content-Length": Buffer.byteLength(bodyStr) } : {}),
        ...extraHeaders,
      },
    };

    const req = http.request(opts, (res) => {
      let data = "";
      res.on("data", (chunk: Buffer) => { data += chunk.toString(); });
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode ?? 0, body: data });
        }
      });
    });

    req.on("error", reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

// ── Portal server factory ────────────────────────────────────────────────────

function buildPortalApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(webhookRouter);
  app.use(portalRouter);
  return app;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`\n${C.bold}${C.magenta}Salesforce ↔ Portal Sync — Demo${C.reset}`);
  console.log(`${C.dim}Rate cap: ${config.sfRatePerSecond} rps  |  SF: ${SF_BASE}  |  Portal: http://localhost:${PORTAL_PORT}${C.reset}`);

  // Clean up any leftover outbox file from a previous run
  const outboxFile = path.join(process.cwd(), "outbox.json");
  if (fs.existsSync(outboxFile)) fs.unlinkSync(outboxFile);

  // Start fake Salesforce
  await startFakeSalesforce(SF_PORT);

  // Tell fake SF where to deliver webhooks
  await httpRequest("POST", `${SF_BASE}/admin/setWebhookUrl`, { url: PORTAL_WEBHOOK });

  // Start portal (webhook handler + edit API)
  const portalApp = buildPortalApp();
  await new Promise<void>((r) => portalApp.listen(PORTAL_PORT, r));
  console.log(`[Portal] Listening on port ${PORTAL_PORT}`);

  // Start sync worker — rate cap from SF_RATE_PER_SECOND (default 5 in demo mode)
  const worker = new SyncWorker({ sfBaseUrl: SF_BASE, ratePerSecond: config.sfRatePerSecond });
  worker.start();

  // ══════════════════════════════════════════════════════════════════════════
  // SCENARIO 1 — Duplicate webhook
  // ══════════════════════════════════════════════════════════════════════════
  header("Scenario 1 — Duplicate Webhook");
  resetAll();

  const dupRecordId = `rec_dup_${uuidv4().slice(0, 8)}`;
  const dupEventId = `evt_dup_${uuidv4().slice(0, 8)}`;

  const dupWebhook: SalesforceWebhook = {
    eventId: dupEventId,
    recordId: dupRecordId,
    objectType: "Contact",
    occurredAt: new Date().toISOString(),
    changedBy: "sales.user@client.example",
    changedFields: { phone: "+919876543210" },
  };

  info(`Sending webhook ${dupEventId} once…`);
  const r1 = await httpRequest(
    "POST",
    `${PORTAL_WEBHOOK}`,
    dupWebhook,
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );
  info(`First delivery → HTTP ${r1.status}`);

  info(`Sending the same webhook ${dupEventId} again…`);
  const r2 = await httpRequest(
    "POST",
    `${PORTAL_WEBHOOK}`,
    dupWebhook,
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );
  info(`Second delivery → HTTP ${r2.status} body=${JSON.stringify(r2.body)}`);

  const rec1 = getRecord(dupRecordId);
  const hist1 = getHistory(dupRecordId);

  assert(r1.status === 202, "First delivery accepted (202)");
  assert(r2.status === 202, "Second delivery accepted (202) — not 500");
  assert(
    (r2.body as Record<string, string>).status === "duplicate",
    "Second delivery returns status=duplicate"
  );
  assert(
    rec1?.fields?.phone === "+919876543210",
    `Record has correct phone value`
  );
  assert(
    hist1.filter((h) => h.fieldName === "phone").length === 1,
    "Only ONE history entry written (not two)"
  );

  // ══════════════════════════════════════════════════════════════════════════
  // SCENARIO 2 — Out-of-order webhook
  // ══════════════════════════════════════════════════════════════════════════
  header("Scenario 2 — Out-of-Order Webhook");
  resetAll();

  const ooRecordId = `rec_oo_${uuidv4().slice(0, 8)}`;

  // E2 happened LATER (T+10s) but arrives FIRST
  const tEarlier = new Date(Date.now() - 10_000);
  const tLater = new Date();

  const webhookE2: SalesforceWebhook = {
    eventId: `evt_e2_${uuidv4().slice(0, 8)}`,
    recordId: ooRecordId,
    objectType: "Contact",
    occurredAt: tLater.toISOString(),
    changedBy: "sales.user@client.example",
    changedFields: { phone: "NEWER_VALUE" },
  };
  const webhookE1: SalesforceWebhook = {
    eventId: `evt_e1_${uuidv4().slice(0, 8)}`,
    recordId: ooRecordId,
    objectType: "Contact",
    occurredAt: tEarlier.toISOString(),
    changedBy: "sales.user@client.example",
    changedFields: { phone: "OLDER_VALUE" },
  };

  info(`Sending E2 (occurredAt=${tLater.toISOString()}) first…`);
  await httpRequest("POST", PORTAL_WEBHOOK, webhookE2, {
    "X-Salesforce-Signature": "demo-skip-verify",
  });
  info(`Sending E1 (occurredAt=${tEarlier.toISOString()}) second (arrives late)…`);
  await httpRequest("POST", PORTAL_WEBHOOK, webhookE1, {
    "X-Salesforce-Signature": "demo-skip-verify",
  });

  const rec2 = getRecord(ooRecordId);
  const hist2 = getHistory(ooRecordId);

  assert(
    rec2?.fields?.phone === "NEWER_VALUE",
    `Record holds the NEWER value ("NEWER_VALUE"), not the late-arriving older one`
  );
  assert(
    hist2.length === 2,
    "Both events appear in history (complete audit trail)"
  );
  assert(
    hist2.some((h) => h.newValue === "OLDER_VALUE"),
    "OLDER_VALUE is in history"
  );
  assert(
    hist2.some((h) => h.newValue === "NEWER_VALUE"),
    "NEWER_VALUE is in history"
  );

  // ══════════════════════════════════════════════════════════════════════════
  // SCENARIO 3 — Sync loop prevention
  // ══════════════════════════════════════════════════════════════════════════
  header("Scenario 3 — Sync Loop Prevention");
  resetAll();

  const loopRecordId = `rec_loop_${uuidv4().slice(0, 8)}`;

  // Seed the record in fake SF so the PATCH target exists
  await httpRequest("POST", `${SF_BASE}/admin/create`, {
    recordId: loopRecordId,
    objectType: "Contact",
    fields: { city: "Mumbai" },
    createdBy: "sales.user@client.example",
  });

  // Wait for the creation webhook to be processed by the portal
  await sleep(500);
  resetAll(); // clear the seed state so we start clean for the loop test

  info(
    `Finance user edits city → "Delhi" on record ${loopRecordId}…`
  );
  await httpRequest(
    "PATCH",
    `http://localhost:${PORTAL_PORT}/api/records/Contact/${loopRecordId}`,
    { changedFields: { city: "Delhi" } },
    { Authorization: "Bearer finance.user@client.example" }
  );

  // Worker needs time to send the outbox row to fake SF,
  // which will fire a reflection webhook back to our handler.
  info("Waiting for worker to flush outbox and reflection webhook to arrive…");
  await sleep(3000);

  const rec3 = getRecord(loopRecordId);
  const hist3 = getHistory(loopRecordId);

  const reflections = hist3.filter((h) => h.source === "salesforce-reflection");
  const outboxEntries = dumpState().outbox.filter(
    (o) => o.recordId === loopRecordId && o.status === "done"
  );

  info(`history entries: ${hist3.length}`);
  info(`reflection entries: ${reflections.length}`);
  info(`outbox done rows: ${outboxEntries.length}`);
  info(`record city: ${rec3?.fields?.city}`);

  assert(
    rec3?.fields?.city === "Delhi",
    `Record city stays "Delhi" (not reset by the reflection webhook)`
  );
  assert(
    reflections.length >= 1,
    "Reflection webhook written to history (audit trail preserved)"
  );
  assert(
    outboxEntries.length === 1,
    "Only ONE outbound call made — no loop (outbox has exactly 1 done row)"
  );

  // ══════════════════════════════════════════════════════════════════════════
  // SCENARIO 4 — 6-hour outage + restart
  // ══════════════════════════════════════════════════════════════════════════
  header("Scenario 4 — Outage + Restart (Outbox Durability)");
  resetAll();

  const outageRecordId = `rec_out_${uuidv4().slice(0, 8)}`;

  // Take fake SF offline
  info("Taking Salesforce OFFLINE…");
  await httpRequest("POST", `${SF_BASE}/admin/down`, {});

  // Portal user edits while SF is down — enqueues in outbox
  info(
    `Finance user edits city → "Noida" while SF is offline…`
  );
  await httpRequest(
    "PATCH",
    `http://localhost:${PORTAL_PORT}/api/records/Contact/${outageRecordId}`,
    { changedFields: { city: "Noida" } },
    { Authorization: "Bearer finance.user@client.example" }
  );

  // Give the worker a moment to try (and fail) the first attempt
  await sleep(800);

  // Verify the row is still pending (not lost)
  const statsBefore = worker.stats();
  info(`Outbox stats before restart: ${JSON.stringify(statsBefore)}`);
  assert(
    (statsBefore.pending + statsBefore.sending) >= 1,
    "Outbox row is still queued while SF is down (not lost)"
  );

  // Simulate a process restart: re-read the outbox from disk.
  // In the demo, store.ts loads outbox.json at module-load time, so we
  // simulate a restart by reading the file directly and confirming it has
  // the pending row.
  const outboxFile2 = path.join(process.cwd(), "outbox.json");
  const rawOutbox = JSON.parse(fs.readFileSync(outboxFile2, "utf8")) as Array<{
    id: string;
    status: string;
    recordId: string;
  }>;
  const survivedRestart = rawOutbox.some(
    (r) => r.recordId === outageRecordId && (r.status === "pending" || r.status === "sending")
  );
  assert(
    survivedRestart,
    "Outbox row is on disk — survives a process restart"
  );

  // Bring SF back online
  info("Bringing Salesforce back ONLINE…");
  await httpRequest("POST", `${SF_BASE}/admin/up`, {});

  // Re-seed fake SF so the PATCH target exists (normally SF had this record all along)
  await httpRequest("POST", `${SF_BASE}/admin/create`, {
    recordId: outageRecordId,
    objectType: "Contact",
    fields: {},
    createdBy: "system",
  });

  info("Waiting for worker to drain backlog…");
  await sleep(3000);

  const statsAfter = worker.stats();
  info(`Outbox stats after drain: ${JSON.stringify(statsAfter)}`);

  const sfRecordsResp = await httpRequest("GET", `${SF_BASE}/admin/records`, undefined);
  const sfRecords = sfRecordsResp.body as Array<{
    recordId: string;
    fields: Record<string, unknown>;
  }>;
  const sfRecord = sfRecords.find((r) => r.recordId === outageRecordId);
  info(`SF record after drain: ${JSON.stringify(sfRecord?.fields)}`);

  assert(statsAfter.pending === 0, "No pending rows remain after drain");
  assert(
    sfRecord?.fields?.city === "Noida",
    `Salesforce now shows city="Noida" (backlog drained successfully)`
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Summary
  // ══════════════════════════════════════════════════════════════════════════
  header("Demo Complete");
  console.log(`\n  All four rules exercised:`);
  console.log(`  1. Duplicate webhook       — idempotency via processed_events`);
  console.log(`  2. Out-of-order webhook    — field-level last-write-wins by occurredAt`);
  console.log(`  3. Sync loop prevention    — changedBy == integration user → history only`);
  console.log(`  4. Outage + restart        — durable outbox, drains on reconnect`);
  console.log();

  worker.stop();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
