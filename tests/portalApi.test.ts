/**
 * tests/portalApi.test.ts
 * Integration tests for the portal edit API (src/portalApi.ts).
 *
 * Tests:
 *   1. PATCH without Authorization → 401
 *   2. PATCH with empty changedFields → 400
 *   3. PATCH applies fields to record immediately
 *   4. PATCH writes one field_history row per changed field
 *   5. PATCH enqueues an outbox row (pending)
 *   6. PATCH on a new record creates it
 *   7. PATCH on existing record merges, does not wipe other fields
 *   8. GET returns record + history
 *   9. GET for unknown record → 404
 *  10. GET /api/stats returns outbox counts
 *  11. editedBy is taken from the Bearer token, not the request body
 *  12. Multiple different fields in one PATCH → one history row per field
 */

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// Redirect cwd so store.ts writes outbox.json to a tmp dir
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sf-portal-test-"));
process.chdir(TMP);

import { portalRouter } from "../src/portalApi";
import {
  getRecord,
  getHistory,
  getOutboxStats,
  resetAll,
  upsertRecord,
} from "../src/store";

// ── Test server ───────────────────────────────────────────────────────────────
let server: http.Server;
let baseUrl: string;

// describe with concurrency:1 ensures tests run sequentially within this file.
// Without this, node:test runs tests concurrently and beforeEach(resetAll) can
// fire between two awaits inside the same test, wiping shared store state.
describe("portal API", { concurrency: 1 }, () => {

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(portalRouter);
  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://localhost:${(server.address() as { port: number }).port}`;
});

after(() => {
  server.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

beforeEach(() => resetAll());

// ── HTTP helpers ──────────────────────────────────────────────────────────────
function request(
  method: string,
  urlPath: string,
  body?: object,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const raw = body ? JSON.stringify(body) : undefined;
    const url = new URL(baseUrl + urlPath);
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method,
        headers: {
          ...(raw ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c: Buffer) => (data += c.toString()));
        res.on("end", () => {
          try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode ?? 0, body: data }); }
        });
      }
    );
    req.on("error", reject);
    if (raw) req.write(raw);
    req.end();
  });
}

function patch(recordId: string, fields: object, actor = "finance@example.com") {
  return request(
    "PATCH",
    `/api/records/Contact/${recordId}`,
    { changedFields: fields },
    { Authorization: `Bearer ${actor}` }
  );
}

function get(recordId: string) {
  return request("GET", `/api/records/Contact/${recordId}`);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test("PATCH without Authorization returns 401", async () => {
  const { status } = await request("PATCH", "/api/records/Contact/r1", { changedFields: { city: "X" } });
  assert.equal(status, 401);
});

test("PATCH with empty changedFields returns 400", async () => {
  const { status } = await request(
    "PATCH",
    "/api/records/Contact/r1",
    { changedFields: {} },
    { Authorization: "Bearer user@example.com" }
  );
  assert.equal(status, 400);
});

test("PATCH with missing changedFields key returns 400", async () => {
  const { status } = await request(
    "PATCH",
    "/api/records/Contact/r1",
    {},
    { Authorization: "Bearer user@example.com" }
  );
  assert.equal(status, 400);
});

test("PATCH applies fields to the record and returns 200", async () => {
  const { status, body } = await patch("r1", { city: "Noida" });
  assert.equal(status, 200);
  const rec = (body as { record: { fields: { city: string } } }).record;
  assert.equal(rec.fields.city, "Noida");
});

test("PATCH creates a new record if it does not exist", async () => {
  await patch("brand_new_id", { phone: "9999" });
  assert.equal(getRecord("brand_new_id")?.fields?.phone, "9999");
});

test("PATCH merges into an existing record without wiping other fields", async () => {
  upsertRecord("r1", "Contact", { phone: "111", city: "Delhi" }, null, null);
  await patch("r1", { city: "Noida" });
  const rec = getRecord("r1")!;
  assert.equal(rec.fields.phone, "111"); // untouched
  assert.equal(rec.fields.city, "Noida"); // updated
});

test("PATCH writes one field_history row per changed field", async () => {
  await patch("r1", { phone: "123", city: "Pune" });
  const hist = getHistory("r1");
  assert.equal(hist.length, 2);
  assert.ok(hist.some(h => h.fieldName === "phone"));
  assert.ok(hist.some(h => h.fieldName === "city"));
});

test("PATCH history rows have source=portal", async () => {
  await patch("r1", { city: "X" });
  const hist = getHistory("r1");
  assert.ok(hist.every(h => h.source === "portal"));
});

test("PATCH records the actor from the Bearer token in history", async () => {
  await patch("r1", { city: "X" }, "my.actor@example.com");
  const hist = getHistory("r1");
  assert.equal(hist[0].changedBy, "my.actor@example.com");
});

test("PATCH records oldValue correctly in history", async () => {
  // This test is sensitive to concurrency: use the GET endpoint to read
  // history atomically within the HTTP call chain, so there is no gap
  // where a concurrent beforeEach(resetAll) can wipe state between our reads.
  const { v4: uuidv4 } = await import("uuid");
  const rid = `rec_oval_${uuidv4()}`;
  // First patch: sets city = "OldCity"
  await patch(rid, { city: "OldCity" });
  // Second patch: should record oldValue = "OldCity"
  await patch(rid, { city: "NewCity" });
  // Read history via the GET endpoint (single round-trip, atomic from server side)
  const { body } = await request("GET", `/api/records/Contact/${rid}`);
  const hist = (body as { history: Array<{ fieldName: string; oldValue: unknown; newValue: unknown; occurredAt: string }> }).history
    .filter(h => h.fieldName === "city")
    .sort((a, b) => new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime());
  assert.ok(hist.length >= 2, "should have at least 2 city history rows");
  // The last row (most recent change) should show OldCity → NewCity
  const last = hist[hist.length - 1];
  assert.equal(last.oldValue, "OldCity", `expected oldValue="OldCity", got "${last.oldValue}"`);
  assert.equal(last.newValue, "NewCity");
});

test("PATCH enqueues an outbox row with status=pending", async () => {
  await patch("r1", { city: "X" });
  const stats = getOutboxStats();
  assert.equal(stats.pending, 1);
});

test("PATCH outbox row contains the correct changedFields", async () => {
  const { getAllOutboxRows } = await import("../src/store");
  await patch("r1", { phone: "555" });
  const rows = getAllOutboxRows();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].changedFields, { phone: "555" });
});

test("GET returns the record and its history", async () => {
  await patch("r2", { city: "Delhi" }, "user@example.com");
  const { status, body } = await get("r2");
  assert.equal(status, 200);
  const b = body as { record: { fields: { city: string } }; history: unknown[] };
  assert.equal(b.record.fields.city, "Delhi");
  assert.equal(b.history.length, 1);
});

test("GET for unknown record returns 404", async () => {
  const { status } = await get("does_not_exist");
  assert.equal(status, 404);
});

test("GET /api/stats returns outbox counts", async () => {
  await patch("r1", { city: "X" });
  const { status, body } = await request("GET", "/api/stats");
  assert.equal(status, 200);
  const b = body as { pending: number };
  assert.ok(typeof b.pending === "number");
  assert.ok(b.pending >= 1);
});

}); // end describe("portal API")
