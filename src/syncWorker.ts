/**
 * Outbound sync worker — Portal → Salesforce
 *
 * Design §6 (outbound path):
 *
 *  Polls the outbox every POLL_INTERVAL_MS for pending rows.
 *  For each row:
 *    1. Acquire a token from the rate limiter (≤ cap rps).
 *    2. PATCH the Salesforce record API.
 *    3. 204 → mark done.
 *       429 → back off, re-queue.
 *       4xx → dead-letter.
 *       5xx/timeout → retry with exponential backoff (capped at MAX_BACKOFF_MS).
 *
 *  On startup, any row stuck in 'sending' (process died mid-flight)
 *  is reset to 'pending' — this is done in store.ts at module load time.
 *
 *  The rate cap is passed in at construction so the demo can run a lower
 *  cap (e.g. 5 rps) to make the throttle visible.
 */

import http from "http";
import { config } from "./config";
import { TokenBucket } from "./rateLimiter";
import { SF_INTEGRATION_USER } from "./fakeSalesforce";
import {
  getPendingOutbox,
  updateOutboxRow,
  getOutboxStats,
} from "./store";
import { OutboxRow } from "./types";

const POLL_INTERVAL_MS = 200;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 60_000;
const BATCH_SIZE = 20;

export interface SyncWorkerOptions {
  /** Salesforce base URL, e.g. "http://localhost:3001" */
  sfBaseUrl: string;
  /** Maximum requests per second to Salesforce (design: 80 in prod). */
  ratePerSecond: number;
}

export class SyncWorker {
  private bucket: TokenBucket;
  private sfBaseUrl: string;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: SyncWorkerOptions) {
    this.sfBaseUrl = opts.sfBaseUrl;
    this.bucket = new TokenBucket(opts.ratePerSecond);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    console.log(
      `[Worker] Started — rate cap ${this.bucket["capacity"]} rps, ` +
        `SF base URL ${this.sfBaseUrl}`
    );
    this.scheduleNext();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }

  private scheduleNext(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => this.tick(), POLL_INTERVAL_MS);
  }

  private async tick(): Promise<void> {
    try {
      const rows = getPendingOutbox(BATCH_SIZE);
      if (rows.length > 0) {
        console.log(`[Worker] Processing ${rows.length} outbox row(s)`);
      }

      // Mark all as 'sending' before we start (so a crash mid-batch is safe)
      for (const row of rows) {
        updateOutboxRow(row.id, { status: "sending" });
      }

      await Promise.all(rows.map((row) => this.processRow(row)));
    } catch (err) {
      console.error("[Worker] Tick error:", err);
    } finally {
      this.scheduleNext();
    }
  }

  private async processRow(row: OutboxRow): Promise<void> {
    // Acquire a rate-limit token before the network call
    await this.bucket.acquire();

    try {
      const statusCode = await this.patchSalesforce(row);

      if (statusCode === 204 || statusCode === 200) {
        console.log(`[Worker] ✓ Done   outboxId=${row.id} record=${row.recordId}`);
        updateOutboxRow(row.id, { status: "done" });
        return;
      }

      if (statusCode === 429) {
        // Rate-limited — Salesforce is asking us to slow down
        const backoff = backoffMs(row.attempts);
        console.log(
          `[Worker] ⏳ 429    outboxId=${row.id} — back off ${backoff} ms`
        );
        updateOutboxRow(row.id, {
          status: "pending",
          attempts: row.attempts + 1,
          nextAttemptAt: new Date(Date.now() + backoff),
          lastError: "HTTP 429 Too Many Requests",
        });
        return;
      }

      if (statusCode >= 400 && statusCode < 500) {
        // Non-retriable client error
        console.error(
          `[Worker] ✗ Dead   outboxId=${row.id} HTTP ${statusCode} — moving to dead-letter`
        );
        updateOutboxRow(row.id, {
          status: "dead",
          lastError: `HTTP ${statusCode}`,
        });
        return;
      }

      // 5xx or unexpected: retry with backoff
      throw new Error(`HTTP ${statusCode}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const backoff = backoffMs(row.attempts);
      console.log(
        `[Worker] ✗ Retry  outboxId=${row.id} err="${msg}" attempts=${row.attempts + 1} backoff=${backoff} ms`
      );
      updateOutboxRow(row.id, {
        status: "pending",
        attempts: row.attempts + 1,
        nextAttemptAt: new Date(Date.now() + backoff),
        lastError: msg,
      });
    }
  }

  private patchSalesforce(row: OutboxRow): Promise<number> {
    return new Promise((resolve) => {
      const body = JSON.stringify(row.changedFields);
      const path = `/sobjects/${row.objectType}/${row.recordId}`;
      const url = new URL(this.sfBaseUrl);

      const opts: http.RequestOptions = {
        hostname: url.hostname,
        port: parseInt(url.port || "80"),
        path,
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          // Loop detection: Salesforce will echo this in the webhook it fires
          "X-Tequity-Idempotency-Key": row.id,
          // Tells fake SF who made the call (loop detection via changedBy)
          "X-SF-Changed-By": SF_INTEGRATION_USER,
          Authorization: `Bearer ${config.sfApiToken}`,
        },
      };

      const req = http.request(opts, (res) => {
        res.resume(); // drain body
        resolve(res.statusCode ?? 0);
      });

      req.on("error", () => resolve(0)); // 0 → retry path
      req.setTimeout(10_000, () => {
        req.destroy();
        resolve(0);
      });

      req.write(body);
      req.end();
    });
  }

  /** Expose stats for observability. */
  stats(): ReturnType<typeof getOutboxStats> {
    return getOutboxStats();
  }
}

function backoffMs(attempts: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** attempts, MAX_BACKOFF_MS);
}
