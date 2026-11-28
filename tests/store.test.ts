/**
 * tests/store.test.ts
 * Unit tests for every exported function in src/store.ts.
 *
 * store.ts writes outbox.json to process.cwd() as a side-effect.
 * We redirect cwd to os.tmpdir() so tests never touch the project root,
 * and call resetAll() before every test to start with a clean slate.
 */

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// ── Redirect cwd before store.ts loads ───────────────────────────────────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sf-store-test-"));
process.chdir(TMP);

import {
  resetAll,
  getRecord,
  upsertRecord,
  appendHistory,
  getHistory,
  isEventProcessed,
  markEventProcessed,
  enqueueOutbox,
  getPendingOutbox,
  updateOutboxRow,
  getOutboxStats,
  getAllOutboxRows,
  dumpState,
} from "../src/store";

before(() => resetAll());
beforeEach(() => resetAll());

// ─────────────────────────────────────────────────────────────────────────────
// records
// ─────────────────────────────────────────────────────────────────────────────

test("getRecord returns undefined for unknown id", () => {
  assert.equal(getRecord("missing"), undefined);
});

test("upsertRecord creates a new record", () => {
  const rec = upsertRecord("r1", "Contact", { phone: "123" }, null, null);
  assert.equal(rec.recordId, "r1");
  assert.equal(rec.fields.phone, "123");
  assert.equal(rec.objectType, "Contact");
});

test("upsertRecord merges fields into existing record", () => {
  upsertRecord("r1", "Contact", { phone: "123" }, null, null);
  upsertRecord("r1", "Contact", { city: "Delhi" }, null, null);
  const rec = getRecord("r1")!;
  assert.equal(rec.fields.phone, "123");
  assert.equal(rec.fields.city, "Delhi");
});

test("upsertRecord overwrites a field on subsequent call", () => {
  upsertRecord("r1", "Contact", { phone: "111" }, null, null);
  upsertRecord("r1", "Contact", { phone: "999" }, null, null);
  assert.equal(getRecord("r1")!.fields.phone, "999");
});

test("upsertRecord advances sfUpdatedAt only when newer", () => {
  const t1 = new Date("2026-01-01T00:00:00Z");
  const t2 = new Date("2026-01-02T00:00:00Z");
  upsertRecord("r1", "Contact", {}, t2, null);
  upsertRecord("r1", "Contact", {}, t1, null); // older — should not overwrite
  assert.equal(getRecord("r1")!.sfUpdatedAt!.toISOString(), t2.toISOString());
});

test("upsertRecord advances portalUpdatedAt only when newer", () => {
  const t1 = new Date("2026-01-01T00:00:00Z");
  const t2 = new Date("2026-01-02T00:00:00Z");
  upsertRecord("r1", "Contact", {}, null, t2);
  upsertRecord("r1", "Contact", {}, null, t1);
  assert.equal(getRecord("r1")!.portalUpdatedAt!.toISOString(), t2.toISOString());
});

// ─────────────────────────────────────────────────────────────────────────────
// field history
// ─────────────────────────────────────────────────────────────────────────────

test("appendHistory adds a row with generated id and recordedAt", () => {
  const row = appendHistory({
    recordId: "r1",
    objectType: "Contact",
    fieldName: "phone",
    oldValue: null,
    newValue: "123",
    changedBy: "user@example.com",
    source: "salesforce",
    occurredAt: new Date(),
  });
  assert.ok(typeof row.id === "string" && row.id.length > 0);
  assert.ok(row.recordedAt instanceof Date);
});

test("getHistory returns rows sorted by occurredAt ascending", () => {
  const t1 = new Date("2026-01-01T00:00:00Z");
  const t2 = new Date("2026-01-02T00:00:00Z");
  appendHistory({ recordId: "r1", objectType: "Contact", fieldName: "phone", oldValue: null, newValue: "B", changedBy: "u", source: "salesforce", occurredAt: t2 });
  appendHistory({ recordId: "r1", objectType: "Contact", fieldName: "phone", oldValue: null, newValue: "A", changedBy: "u", source: "salesforce", occurredAt: t1 });
  const hist = getHistory("r1");
  assert.equal(hist[0].newValue, "A");
  assert.equal(hist[1].newValue, "B");
});

test("getHistory filters by recordId", () => {
  appendHistory({ recordId: "r1", objectType: "Contact", fieldName: "phone", oldValue: null, newValue: "1", changedBy: "u", source: "salesforce", occurredAt: new Date() });
  appendHistory({ recordId: "r2", objectType: "Contact", fieldName: "phone", oldValue: null, newValue: "2", changedBy: "u", source: "salesforce", occurredAt: new Date() });
  assert.equal(getHistory("r1").length, 1);
  assert.equal(getHistory("r2").length, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// processed events (deduplication)
// ─────────────────────────────────────────────────────────────────────────────

test("isEventProcessed returns false for unseen event", () => {
  assert.equal(isEventProcessed("evt_new"), false);
});

test("markEventProcessed then isEventProcessed returns true", () => {
  markEventProcessed("evt_42");
  assert.equal(isEventProcessed("evt_42"), true);
});

test("marking same event twice is idempotent", () => {
  markEventProcessed("evt_dup");
  markEventProcessed("evt_dup");
  assert.equal(isEventProcessed("evt_dup"), true); // no throw
});

// ─────────────────────────────────────────────────────────────────────────────
// outbox
// ─────────────────────────────────────────────────────────────────────────────

test("enqueueOutbox creates a pending row", () => {
  const row = enqueueOutbox("r1", "Contact", { city: "Noida" });
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 0);
  assert.equal(row.recordId, "r1");
  assert.deepEqual(row.changedFields, { city: "Noida" });
});

test("enqueueOutbox persists row to outbox.json", () => {
  enqueueOutbox("r1", "Contact", { city: "Noida" });
  const raw = JSON.parse(fs.readFileSync(path.join(TMP, "outbox.json"), "utf8")) as { id: string }[];
  assert.equal(raw.length, 1);
});

test("getPendingOutbox returns only pending rows whose nextAttemptAt has passed", () => {
  enqueueOutbox("r1", "Contact", { city: "A" });
  const future = new Date(Date.now() + 60_000);
  const row2 = enqueueOutbox("r2", "Contact", { city: "B" });
  updateOutboxRow(row2.id, { nextAttemptAt: future });
  const pending = getPendingOutbox();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].recordId, "r1");
});

test("getPendingOutbox respects the limit argument", () => {
  for (let i = 0; i < 5; i++) enqueueOutbox(`r${i}`, "Contact", {});
  assert.equal(getPendingOutbox(3).length, 3);
});

test("updateOutboxRow changes status and persists", () => {
  const row = enqueueOutbox("r1", "Contact", {});
  updateOutboxRow(row.id, { status: "done" });
  const all = getAllOutboxRows();
  assert.equal(all.find(r => r.id === row.id)!.status, "done");
});

test("getOutboxStats counts each status correctly", () => {
  const r1 = enqueueOutbox("r1", "Contact", {});
  const r2 = enqueueOutbox("r2", "Contact", {});
  const r3 = enqueueOutbox("r3", "Contact", {});
  updateOutboxRow(r2.id, { status: "done" });
  updateOutboxRow(r3.id, { status: "dead" });
  const stats = getOutboxStats();
  assert.equal(stats.pending, 1);
  assert.equal(stats.done, 1);
  assert.equal(stats.dead, 1);
  assert.equal(stats.sending, 0);
});

test("resetAll clears records, history, processedEvents, and outbox", () => {
  upsertRecord("r1", "Contact", { phone: "1" }, null, null);
  appendHistory({ recordId: "r1", objectType: "Contact", fieldName: "phone", oldValue: null, newValue: "1", changedBy: "u", source: "portal", occurredAt: new Date() });
  markEventProcessed("evt_1");
  enqueueOutbox("r1", "Contact", {});
  resetAll();
  assert.equal(getRecord("r1"), undefined);
  assert.equal(getHistory("r1").length, 0);
  assert.equal(isEventProcessed("evt_1"), false);
  assert.equal(getOutboxStats().pending, 0);
});

test("dumpState returns consistent snapshot", () => {
  upsertRecord("r1", "Contact", { phone: "1" }, null, null);
  enqueueOutbox("r1", "Contact", { phone: "1" });
  const snap = dumpState();
  assert.equal(snap.records.length, 1);
  assert.equal(snap.outbox.length, 1);
});
