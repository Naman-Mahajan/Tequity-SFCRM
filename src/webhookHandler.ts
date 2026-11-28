/**
 * Inbound webhook handler — Salesforce → Portal
 *
 * Design §5 (inbound path):
 *
 *  1. Verify signature  → 401 if bad          (skipped in demo; flag set)
 *  2. Validate fields   → 400 if malformed
 *  3. Duplicate check   → 202 if already seen  (processed_events)
 *  4. Loop detection    → if changedBy == integration user OR
 *                         tequityIdempotencyKey is present,
 *                         write history as 'salesforce-reflection', skip merge
 *  5. Per-field merge   → apply only if occurredAt > sfUpdatedAt
 *  6. Append history    → always, for every changed field
 *  7. Mark event done   → insert into processed_events
 *  8. Return 202
 *
 * We never return 5xx for business-logic failures so Salesforce does not
 * retry something we already stored.
 */

import crypto from "crypto";
import { Router, Request, Response } from "express";
import { config } from "./config";
import { SF_INTEGRATION_USER } from "./fakeSalesforce";
import {
  appendHistory,
  getRecord,
  isEventProcessed,
  markEventProcessed,
  upsertRecord,
} from "./store";
import { ObjectType, SalesforceWebhook } from "./types";

export const webhookRouter = Router();

// Signature verification:
//  • If SF_WEBHOOK_SECRET is set, verify HMAC-SHA256(rawBody, secret).
//  • If it is empty (demo mode), accept the magic string "demo-skip-verify".
function verifySignature(req: Request): boolean {
  const sig = req.headers["x-salesforce-signature"] as string | undefined;
  if (!sig) return false;

  if (config.sfWebhookSecret) {
    const expected = crypto
      .createHmac("sha256", config.sfWebhookSecret)
      .update(JSON.stringify(req.body))
      .digest("hex");
    // Use timingSafeEqual to prevent timing attacks
    try {
      return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    } catch {
      return false; // buffers different length → not equal
    }
  }

  return sig === "demo-skip-verify";
}

function isValidWebhook(body: unknown): body is SalesforceWebhook {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.eventId === "string" &&
    typeof b.recordId === "string" &&
    typeof b.objectType === "string" &&
    typeof b.occurredAt === "string" &&
    typeof b.changedBy === "string" &&
    typeof b.changedFields === "object" &&
    b.changedFields !== null
  );
}

webhookRouter.post("/webhooks/salesforce", (req: Request, res: Response): void => {
  // ── 1. Signature check ───────────────────────────────────────────────────
  if (!verifySignature(req)) {
    console.log("[Webhook] ✗ Bad signature");
    res.status(401).json({ error: "Invalid signature" });
    return;
  }

  // ── 2. Schema validation ─────────────────────────────────────────────────
  if (!isValidWebhook(req.body)) {
    console.log("[Webhook] ✗ Malformed payload");
    res.status(400).json({ error: "Malformed webhook payload" });
    return;
  }

  const wh = req.body as SalesforceWebhook;
  const occurredAt = new Date(wh.occurredAt);

  // ── 3. Deduplication ─────────────────────────────────────────────────────
  if (isEventProcessed(wh.eventId)) {
    console.log(`[Webhook] ⟳ Duplicate eventId=${wh.eventId} — ignoring`);
    res.status(202).json({ status: "duplicate" });
    return;
  }

  // ── 4. Loop detection ─────────────────────────────────────────────────────
  // A webhook is a reflection of our own outbound write if:
  //   a) changedBy equals the portal integration-user identity, OR
  //   b) it carries the idempotency key we set on the outbound call.
  const isOurOwnWrite =
    wh.changedBy === SF_INTEGRATION_USER ||
    typeof wh.tequityIdempotencyKey === "string";

  if (isOurOwnWrite) {
    console.log(
      `[Webhook] 🔄 Reflection detected eventId=${wh.eventId} ` +
        `changedBy=${wh.changedBy} — writing history only, skipping merge`
    );
    // Write history so the audit log is complete, but do NOT touch
    // records.fields and do NOT enqueue an outbox row.
    for (const [fieldName, newValue] of Object.entries(wh.changedFields)) {
      const existing = getRecord(wh.recordId);
      appendHistory({
        recordId: wh.recordId,
        objectType: wh.objectType as ObjectType,
        fieldName,
        oldValue: existing?.fields[fieldName] ?? null,
        newValue,
        changedBy: wh.changedBy,
        source: "salesforce-reflection",
        occurredAt,
        eventId: wh.eventId,
        idempotencyKey: wh.tequityIdempotencyKey,
      });
    }
    markEventProcessed(wh.eventId);
    res.status(202).json({ status: "reflection-dropped" });
    return;
  }

  // ── 5 & 6. Per-field merge + history ─────────────────────────────────────
  // "atomic" in the in-memory store because Node is single-threaded.
  const existing = getRecord(wh.recordId);
  const currentSfUpdatedAt = existing?.sfUpdatedAt ?? null;
  const fieldsToApply: Record<string, unknown> = {};

  for (const [fieldName, newValue] of Object.entries(wh.changedFields)) {
    const oldValue = existing?.fields[fieldName] ?? null;
    const isNewer =
      currentSfUpdatedAt === null || occurredAt > currentSfUpdatedAt;

    if (isNewer) {
      fieldsToApply[fieldName] = newValue;
      console.log(
        `[Webhook] ✓ Apply  ${wh.recordId}.${fieldName} ` +
          `"${oldValue}" → "${newValue}" (occurredAt=${wh.occurredAt})`
      );
    } else {
      console.log(
        `[Webhook] ⏮ Late   ${wh.recordId}.${fieldName} ` +
          `occurredAt=${wh.occurredAt} < sfUpdatedAt=${currentSfUpdatedAt?.toISOString()} — history only`
      );
    }

    // Always write history regardless of ordering
    appendHistory({
      recordId: wh.recordId,
      objectType: wh.objectType as ObjectType,
      fieldName,
      oldValue,
      newValue,
      changedBy: wh.changedBy,
      source: "salesforce",
      occurredAt,
      eventId: wh.eventId,
    });
  }

  // Apply the merged patch and update sfUpdatedAt
  if (Object.keys(fieldsToApply).length > 0) {
    upsertRecord(
      wh.recordId,
      wh.objectType as ObjectType,
      fieldsToApply,
      occurredAt,
      null
    );
  }

  // ── 7. Mark event processed ───────────────────────────────────────────────
  markEventProcessed(wh.eventId);

  res.status(202).json({ status: "accepted" });
});
