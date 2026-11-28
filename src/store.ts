/**
 * In-memory store — a faithful structural substitute for the Postgres layer.
 *
 * The same merge logic, history append, outbox state machine, and
 * deduplication table that the design document describes are all here.
 * Only persistence is replaced by Maps and a flat JSON file for the outbox
 * (so a simulated restart survives).
 *
 * Every method that the design describes as a DB transaction is implemented
 * synchronously (Node.js single-thread) so atomicity holds without real
 * transactions.
 */

import fs from "fs";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import {
  FieldHistoryRow,
  FieldMap,
  ObjectType,
  OutboxRow,
  OutboxStatus,
  RecordRow,
} from "./types";

// ── persistence file for the outbox (simulates Postgres durability) ─────────
const OUTBOX_FILE = path.join(process.cwd(), "outbox.json");

function loadOutboxFromDisk(): Map<string, OutboxRow> {
  if (!fs.existsSync(OUTBOX_FILE)) return new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(OUTBOX_FILE, "utf8")) as OutboxRow[];
    const m = new Map<string, OutboxRow>();
    for (const row of raw) {
      // Revive Date objects
      row.nextAttemptAt = new Date(row.nextAttemptAt);
      row.createdAt = new Date(row.createdAt);
      row.updatedAt = new Date(row.updatedAt);
      m.set(row.id, row);
    }
    return m;
  } catch {
    return new Map();
  }
}

function saveOutboxToDisk(outbox: Map<string, OutboxRow>): void {
  const rows = Array.from(outbox.values());
  fs.writeFileSync(OUTBOX_FILE, JSON.stringify(rows, null, 2), "utf8");
}

// ── store state ──────────────────────────────────────────────────────────────

/** records table */
const records = new Map<string, RecordRow>();

/** field_history table */
const fieldHistory: FieldHistoryRow[] = [];

/** processed_events table */
const processedEvents = new Set<string>();

/** outbox table — loaded from disk on startup */
const outbox: Map<string, OutboxRow> = loadOutboxFromDisk();

// On startup, any row stuck in 'sending' (process died mid-flight) is reset.
for (const row of outbox.values()) {
  if (row.status === "sending") {
    row.status = "pending";
    row.updatedAt = new Date();
  }
}
saveOutboxToDisk(outbox);

// ── records ──────────────────────────────────────────────────────────────────

export function getRecord(recordId: string): RecordRow | undefined {
  return records.get(recordId);
}

export function upsertRecord(
  recordId: string,
  objectType: ObjectType,
  patch: FieldMap,
  sfUpdatedAt: Date | null,
  portalUpdatedAt: Date | null
): RecordRow {
  const existing = records.get(recordId);
  const now = new Date();
  if (!existing) {
    const row: RecordRow = {
      recordId,
      objectType,
      fields: { ...patch },
      sfUpdatedAt,
      portalUpdatedAt,
      createdAt: now,
      updatedAt: now,
    };
    records.set(recordId, row);
    return row;
  }

  // Merge patch fields into existing fields
  for (const [k, v] of Object.entries(patch)) {
    existing.fields[k] = v;
  }
  if (sfUpdatedAt && (!existing.sfUpdatedAt || sfUpdatedAt > existing.sfUpdatedAt)) {
    existing.sfUpdatedAt = sfUpdatedAt;
  }
  if (portalUpdatedAt && (!existing.portalUpdatedAt || portalUpdatedAt > existing.portalUpdatedAt)) {
    existing.portalUpdatedAt = portalUpdatedAt;
  }
  existing.updatedAt = now;
  return existing;
}

// ── field history ────────────────────────────────────────────────────────────

export function appendHistory(row: Omit<FieldHistoryRow, "id" | "recordedAt">): FieldHistoryRow {
  const full: FieldHistoryRow = {
    ...row,
    id: uuidv4(),
    recordedAt: new Date(),
  };
  fieldHistory.push(full);
  return full;
}

export function getHistory(recordId: string): FieldHistoryRow[] {
  return fieldHistory
    .filter((r) => r.recordId === recordId)
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
}

// ── processed events (deduplication) ────────────────────────────────────────

export function isEventProcessed(eventId: string): boolean {
  return processedEvents.has(eventId);
}

export function markEventProcessed(eventId: string): void {
  processedEvents.add(eventId);
}

// ── outbox ───────────────────────────────────────────────────────────────────

export function enqueueOutbox(
  recordId: string,
  objectType: ObjectType,
  changedFields: FieldMap
): OutboxRow {
  const now = new Date();
  const row: OutboxRow = {
    id: uuidv4(),
    recordId,
    objectType,
    changedFields,
    status: "pending",
    attempts: 0,
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  };
  outbox.set(row.id, row);
  saveOutboxToDisk(outbox);
  return row;
}

export function getPendingOutbox(limit = 20): OutboxRow[] {
  const now = new Date();
  return Array.from(outbox.values())
    .filter((r) => r.status === "pending" && r.nextAttemptAt <= now)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .slice(0, limit);
}

export function updateOutboxRow(
  id: string,
  patch: Partial<Pick<OutboxRow, "status" | "attempts" | "nextAttemptAt" | "lastError">>
): void {
  const row = outbox.get(id);
  if (!row) return;
  Object.assign(row, patch, { updatedAt: new Date() });
  saveOutboxToDisk(outbox);
}

export function getOutboxStats(): { pending: number; sending: number; done: number; dead: number } {
  const counts = { pending: 0, sending: 0, done: 0, dead: 0 };
  for (const row of outbox.values()) {
    counts[row.status]++;
  }
  return counts;
}

export function getAllOutboxRows(): OutboxRow[] {
  return Array.from(outbox.values());
}

/** Wipe outbox file — used between demo scenarios. */
export function resetOutbox(): void {
  outbox.clear();
  saveOutboxToDisk(outbox);
}

/** Wipe everything — used between demo scenarios. */
export function resetAll(): void {
  records.clear();
  fieldHistory.length = 0;
  processedEvents.clear();
  outbox.clear();
  saveOutboxToDisk(outbox);
}

export function dumpState(): {
  records: RecordRow[];
  history: FieldHistoryRow[];
  outbox: OutboxRow[];
} {
  return {
    records: Array.from(records.values()),
    history: [...fieldHistory],
    outbox: Array.from(outbox.values()),
  };
}
