/**
 * tests/syncWorker.test.ts
 * Integration tests for the outbound sync worker.
 *
 * We spin up a tiny HTTP server that acts as the fake Salesforce API and
 * control what status code it returns.  The worker is instantiated with
 * that server as its sfBaseUrl.
 *
 * Tests:
 *   1. 204 response → outbox row marked done
 *   2. 429 response → row stays pending with incremented attempts + future nextAttemptAt
 *   3. 4xx (non-429) response → row marked dead
 *   4. 5xx response → row re-queued as pending with incremented attempts
 *   5. Worker respects rate cap (N tokens → N calls in first second, then throttled)
 *   6. Worker picks up rows enqueued after start (not just at startup)
 */

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// Redirect cwd so store.ts writes outbox.json to a tmp dir
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sf-worker-test-"));
process.chdir(TMP);

import { SyncWorker } from "../src/syncWorker";
import {
  enqueueOutbox,
  getAllOutboxRows,
  getOutboxStats,
  resetAll,
  updateOutboxRow,
} from "../src/store";

// ── Fake SF server ────────────────────────────────────────────────────────────
let fakeServer: http.Server;
let fakeBaseUrl: string;
let responseCode = 204; // tests set this to control what fake SF returns

before(async () => {
  fakeServer = http.createServer((_req, res) => {
    res.writeHead(responseCode);
    res.end();
  });
  await new Promise<void>((r) => fakeServer.listen(0, r));
  const addr = fakeServer.address() as { port: number };
  fakeBaseUrl = `http://localhost:${addr.port}`;
});

after(() => {
  fakeServer.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

beforeEach(() => {
  resetAll();
  responseCode = 204;
});

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(
  pred: () => boolean,
  timeoutMs = 3000,
  intervalMs = 50
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await wait(intervalMs);
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test("204 response marks the outbox row as done", async () => {
  responseCode = 204;
  enqueueOutbox("r1", "Contact", { city: "Delhi" });

  const worker = new SyncWorker({ sfBaseUrl: fakeBaseUrl, ratePerSecond: 50 });
  worker.start();

  await waitUntil(() => getOutboxStats().done === 1);
  worker.stop();

  const row = getAllOutboxRows()[0];
  assert.equal(row.status, "done");
});

test("200 response also marks the outbox row as done", async () => {
  responseCode = 200;
  enqueueOutbox("r1", "Contact", { city: "Noida" });

  const worker = new SyncWorker({ sfBaseUrl: fakeBaseUrl, ratePerSecond: 50 });
  worker.start();

  await waitUntil(() => getOutboxStats().done === 1);
  worker.stop();

  assert.equal(getAllOutboxRows()[0].status, "done");
});

test("429 response keeps row pending with incremented attempts", async () => {
  responseCode = 429;
  enqueueOutbox("r1", "Contact", { city: "X" });

  const worker = new SyncWorker({ sfBaseUrl: fakeBaseUrl, ratePerSecond: 50 });
  worker.start();

  // Wait for at least one attempt
  await waitUntil(() => getAllOutboxRows()[0].attempts >= 1);
  worker.stop();

  const row = getAllOutboxRows()[0];
  assert.equal(row.status, "pending");
  assert.ok(row.attempts >= 1);
  assert.ok(row.nextAttemptAt > new Date(), "nextAttemptAt should be in the future");
  assert.ok(row.lastError?.includes("429"));
});

test("4xx (non-429) response moves row to dead-letter", async () => {
  responseCode = 400;
  enqueueOutbox("r1", "Contact", { city: "X" });

  const worker = new SyncWorker({ sfBaseUrl: fakeBaseUrl, ratePerSecond: 50 });
  worker.start();

  await waitUntil(() => getOutboxStats().dead === 1);
  worker.stop();

  const row = getAllOutboxRows()[0];
  assert.equal(row.status, "dead");
  assert.ok(row.lastError?.includes("400"));
});

test("5xx response re-queues row as pending with incremented attempts", async () => {
  responseCode = 503;
  enqueueOutbox("r1", "Contact", { city: "X" });

  const worker = new SyncWorker({ sfBaseUrl: fakeBaseUrl, ratePerSecond: 50 });
  worker.start();

  await waitUntil(() => getAllOutboxRows()[0].attempts >= 1);
  worker.stop();

  const row = getAllOutboxRows()[0];
  assert.equal(row.status, "pending");
  assert.ok(row.attempts >= 1);
});

test("worker picks up rows enqueued after it starts", async () => {
  responseCode = 204;
  const worker = new SyncWorker({ sfBaseUrl: fakeBaseUrl, ratePerSecond: 50 });
  worker.start();

  // Enqueue after worker is already running
  await wait(50);
  enqueueOutbox("r2", "Contact", { city: "Late" });

  await waitUntil(() => getOutboxStats().done === 1);
  worker.stop();

  assert.equal(getAllOutboxRows()[0].status, "done");
});

test("worker does not process rows whose nextAttemptAt is in the future", async () => {
  responseCode = 204;
  const row = enqueueOutbox("r1", "Contact", { city: "X" });
  // Push nextAttemptAt 10 seconds into the future
  updateOutboxRow(row.id, {
    nextAttemptAt: new Date(Date.now() + 10_000),
  });

  const worker = new SyncWorker({ sfBaseUrl: fakeBaseUrl, ratePerSecond: 50 });
  worker.start();

  await wait(400); // give the worker several ticks
  worker.stop();

  assert.equal(getAllOutboxRows()[0].status, "pending"); // still pending
});

test("rate limiter caps throughput to ratePerSecond", async () => {
  responseCode = 204;
  const CAP = 3; // 3 rps cap
  // Enqueue 6 rows — should take at least 1 second to drain all 6
  for (let i = 0; i < 6; i++) enqueueOutbox(`r${i}`, "Contact", { n: i });

  const worker = new SyncWorker({ sfBaseUrl: fakeBaseUrl, ratePerSecond: CAP });
  worker.start();

  const start = Date.now();
  await waitUntil(() => getOutboxStats().done === 6, 10_000);
  const elapsed = Date.now() - start;
  worker.stop();

  // 6 calls at 3 rps must take at least (6/3 - 1) = 1 second
  // We use 800 ms as the threshold to absorb timing jitter
  assert.ok(elapsed >= 800, `Expected >= 800 ms, got ${elapsed} ms`);
});
