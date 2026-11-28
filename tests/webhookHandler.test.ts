/**
 * tests/webhookHandler.test.ts
 * Integration tests for the inbound webhook handler (POST /webhooks/salesforce).
 *
 * Spins up a real Express server on a random port for each test suite,
 * sends HTTP requests with node:http, and asserts on HTTP status +
 * in-memory store state.
 *
 * Tests:
 *   1. Bad / missing signature → 401
 *   2. Malformed payload → 400
 *   3. Valid webhook → 202, field applied, history written
 *   4. Duplicate eventId → 202 with status=duplicate, only one history row
 *   5. Out-of-order: newer arrives first, older arrives second → record keeps newer value, both in history
 *   6. Loop detection: changedBy == SF_INTEGRATION_USER → reflection-dropped, no merge
 *   7. Loop detection: tequityIdempotencyKey present → reflection-dropped, no merge
 *   8. HMAC-SHA256 signature verification when SF_WEBHOOK_SECRET is set
 */

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import express from "express";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// Redirect cwd so store.ts writes outbox.json to a tmp dir
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sf-wh-test-"));
process.chdir(TMP);

import { webhookRouter } from "../src/webhookHandler";
import { getRecord, getHistory, resetAll, isEventProcessed } from "../src/store";
import { SF_INTEGRATION_USER } from "../src/fakeSalesforce";

// ── Test server setup ─────────────────────────────────────────────────────────
let server: http.Server;
let baseUrl: string;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(webhookRouter);
  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address() as { port: number };
  baseUrl = `http://localhost:${addr.port}`;
});

after(() => {
  server.close();
  // Best-effort cleanup — Windows may hold the dir open briefly
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

beforeEach(() => resetAll());

// ── HTTP helper ───────────────────────────────────────────────────────────────
function post(
  path: string,
  body: object,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const url = new URL(baseUrl + path);
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(raw),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c: Buffer) => (data += c.toString()));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) })
        );
      }
    );
    req.on("error", reject);
    req.write(raw);
    req.end();
  });
}

function validWebhook(overrides: object = {}): object {
  return {
    eventId: `evt_${Date.now()}`,
    recordId: "rec_001",
    objectType: "Contact",
    occurredAt: new Date().toISOString(),
    changedBy: "sales.user@client.example",
    changedFields: { phone: "+919876543210" },
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test("missing X-Salesforce-Signature returns 401", async () => {
  const { status } = await post("/webhooks/salesforce", validWebhook(), {});
  assert.equal(status, 401);
});

test("wrong signature returns 401", async () => {
  const { status } = await post("/webhooks/salesforce", validWebhook(), {
    "X-Salesforce-Signature": "bad-sig",
  });
  assert.equal(status, 401);
});

test("missing required field (eventId) returns 400", async () => {
  const payload = validWebhook();
  delete (payload as Record<string, unknown>).eventId;
  const { status } = await post("/webhooks/salesforce", payload, {
    "X-Salesforce-Signature": "demo-skip-verify",
  });
  assert.equal(status, 400);
});

test("missing changedFields returns 400", async () => {
  const payload = validWebhook();
  delete (payload as Record<string, unknown>).changedFields;
  const { status } = await post("/webhooks/salesforce", payload, {
    "X-Salesforce-Signature": "demo-skip-verify",
  });
  assert.equal(status, 400);
});

test("valid webhook returns 202 and applies field to record", async () => {
  const { status, body } = await post(
    "/webhooks/salesforce",
    validWebhook({ recordId: "rec_002", changedFields: { phone: "111" } }),
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );
  assert.equal(status, 202);
  assert.equal((body as { status: string }).status, "accepted");
  assert.equal(getRecord("rec_002")?.fields?.phone, "111");
});

test("valid webhook writes one field_history row", async () => {
  await post(
    "/webhooks/salesforce",
    validWebhook({ recordId: "rec_003", changedFields: { city: "Mumbai" } }),
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );
  const hist = getHistory("rec_003");
  assert.equal(hist.length, 1);
  assert.equal(hist[0].fieldName, "city");
  assert.equal(hist[0].newValue, "Mumbai");
  assert.equal(hist[0].source, "salesforce");
});

test("valid webhook marks eventId as processed", async () => {
  const eventId = "evt_processed_check";
  await post(
    "/webhooks/salesforce",
    validWebhook({ eventId }),
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );
  assert.equal(isEventProcessed(eventId), true);
});

test("duplicate webhook returns status=duplicate and writes no extra history", async () => {
  const wh = validWebhook({ recordId: "rec_dup", changedFields: { phone: "777" } });
  await post("/webhooks/salesforce", wh, { "X-Salesforce-Signature": "demo-skip-verify" });
  const { status, body } = await post("/webhooks/salesforce", wh, {
    "X-Salesforce-Signature": "demo-skip-verify",
  });
  assert.equal(status, 202);
  assert.equal((body as { status: string }).status, "duplicate");
  assert.equal(getHistory("rec_dup").length, 1); // only one row total
});

test("out-of-order: newer webhook first → record keeps newer value", async () => {
  const recordId = "rec_oo";
  const tNewer = new Date().toISOString();
  const tOlder = new Date(Date.now() - 10_000).toISOString();

  // Newer arrives first
  await post(
    "/webhooks/salesforce",
    validWebhook({ recordId, occurredAt: tNewer, changedFields: { phone: "NEWER" } }),
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );
  // Older arrives second
  await post(
    "/webhooks/salesforce",
    validWebhook({ recordId, occurredAt: tOlder, changedFields: { phone: "OLDER" } }),
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );

  assert.equal(getRecord(recordId)?.fields?.phone, "NEWER");
  assert.equal(getHistory(recordId).length, 2); // both in history
});

test("out-of-order: both events appear in history regardless of arrival order", async () => {
  const recordId = "rec_oo2";
  const tNewer = new Date().toISOString();
  const tOlder = new Date(Date.now() - 5_000).toISOString();

  await post("/webhooks/salesforce", validWebhook({ recordId, occurredAt: tNewer, changedFields: { phone: "N" } }), { "X-Salesforce-Signature": "demo-skip-verify" });
  await post("/webhooks/salesforce", validWebhook({ recordId, occurredAt: tOlder, changedFields: { phone: "O" } }), { "X-Salesforce-Signature": "demo-skip-verify" });

  const hist = getHistory(recordId);
  assert.ok(hist.some(h => h.newValue === "N"), "NEWER in history");
  assert.ok(hist.some(h => h.newValue === "O"), "OLDER in history");
});

test("loop detection: changedBy == SF_INTEGRATION_USER → reflection-dropped", async () => {
  const recordId = "rec_loop";
  // First set a real value so there is something to reflect
  await post(
    "/webhooks/salesforce",
    validWebhook({ recordId, changedFields: { city: "Delhi" } }),
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );

  const { body } = await post(
    "/webhooks/salesforce",
    validWebhook({ recordId, changedBy: SF_INTEGRATION_USER, changedFields: { city: "Reflected" } }),
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );

  assert.equal((body as { status: string }).status, "reflection-dropped");
  // Record should still hold the original value, not "Reflected"
  assert.equal(getRecord(recordId)?.fields?.city, "Delhi");
  // But history should have a reflection row
  const hist = getHistory(recordId);
  assert.ok(hist.some(h => h.source === "salesforce-reflection"));
});

test("loop detection: tequityIdempotencyKey present → reflection-dropped", async () => {
  const recordId = "rec_loop2";
  await post(
    "/webhooks/salesforce",
    validWebhook({ recordId, changedFields: { city: "Original" } }),
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );

  const { body } = await post(
    "/webhooks/salesforce",
    validWebhook({ recordId, tequityIdempotencyKey: "some-outbox-id", changedFields: { city: "ShouldNotApply" } }),
    { "X-Salesforce-Signature": "demo-skip-verify" }
  );

  assert.equal((body as { status: string }).status, "reflection-dropped");
  assert.equal(getRecord(recordId)?.fields?.city, "Original");
});

test("HMAC-SHA256 signature is accepted when SF_WEBHOOK_SECRET is set", async () => {
  // The verifySignature function inside webhookHandler reads config.sfWebhookSecret
  // at call time (not at module load time), so we can test it by temporarily setting
  // the secret, sending a request with a correctly-computed HMAC, and then resetting.
  //
  // Because config is a const object (as const), we cast through unknown to mutate
  // it only for this test. This is acceptable in a test context.
  const cfg = require("../src/config").config as { sfWebhookSecret: string };
  const original = cfg.sfWebhookSecret;

  const secret = "test-secret-abc";
  (cfg as unknown as Record<string, string>).sfWebhookSecret = secret;

  try {
    const payload = validWebhook({ recordId: "rec_hmac", eventId: `evt_hmac_${Date.now()}` });
    const payloadStr = JSON.stringify(payload);
    const sig = crypto.createHmac("sha256", secret).update(payloadStr).digest("hex");

    const { status: goodStatus } = await post("/webhooks/salesforce", payload, {
      "X-Salesforce-Signature": sig,
    });
    assert.equal(goodStatus, 202, "valid HMAC sig should return 202");

    // A bad signature should be rejected
    const payload2 = validWebhook({ recordId: "rec_hmac2", eventId: `evt_hmac2_${Date.now()}` });
    const { status: badStatus } = await post("/webhooks/salesforce", payload2, {
      "X-Salesforce-Signature": "wrong-sig",
    });
    assert.equal(badStatus, 401, "wrong sig should return 401");
  } finally {
    (cfg as unknown as Record<string, string>).sfWebhookSecret = original;
  }
});
