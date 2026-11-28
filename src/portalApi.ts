/**
 * Portal edit API — Interface C (design §2, §6)
 *
 * PATCH /api/records/:objectType/:recordId
 *
 * What this endpoint does (design §6, outbound path, top half):
 *  1. Authenticate: extract editedBy from the Authorization header.
 *     (In the demo we accept a simple "Bearer <email>" token.)
 *  2. Stamp editedAt = UTC now (server clock — not the client's time).
 *  3. Read the current record from the store.
 *  4. Apply the patch to records.fields.
 *  5. Write field_history rows for every changed field.
 *  6. INSERT into outbox (status='pending') so the sync worker picks it up.
 *  7. Return 200 with the updated record.
 *
 * Also exposes:
 *  GET /api/records/:objectType/:recordId  — read a record + its history
 *  GET /api/stats                          — outbox queue depth
 */

import { Router, Request, Response } from "express";
import {
  appendHistory,
  enqueueOutbox,
  getHistory,
  getOutboxStats,
  getRecord,
  upsertRecord,
} from "./store";
import { FieldMap, ObjectType } from "./types";

export const portalRouter = Router();

// ── Authentication helper ────────────────────────────────────────────────────
// In production: validate a JWT or session token.
// In the demo: accept "Bearer <email>" and return the email as the actor.
function extractActor(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer (.+)$/);
  return match ? match[1] : null;
}

// ── PATCH /api/records/:objectType/:recordId ─────────────────────────────────
portalRouter.patch(
  "/api/records/:objectType/:recordId",
  (req: Request, res: Response): void => {
    const editedBy = extractActor(req.headers.authorization);
    if (!editedBy) {
      res.status(401).json({ error: "Missing or invalid Authorization header" });
      return;
    }

    const { objectType, recordId } = req.params;
    const { changedFields } = req.body as { changedFields: FieldMap };

    if (
      !changedFields ||
      typeof changedFields !== "object" ||
      Object.keys(changedFields).length === 0
    ) {
      res.status(400).json({ error: "changedFields must be a non-empty object" });
      return;
    }

    // Server-stamped authoritative time (design §1 assumption A4)
    const editedAt = new Date();

    const existing = getRecord(recordId);

    // Apply patch
    const updated = upsertRecord(
      recordId,
      objectType as ObjectType,
      changedFields,
      null,        // sfUpdatedAt unchanged
      editedAt     // portalUpdatedAt = now
    );

    // Write field history for every changed field
    for (const [fieldName, newValue] of Object.entries(changedFields)) {
      const oldValue = existing?.fields[fieldName] ?? null;
      appendHistory({
        recordId,
        objectType: objectType as ObjectType,
        fieldName,
        oldValue,
        newValue,
        changedBy: editedBy,
        source: "portal",
        occurredAt: editedAt,
      });

      console.log(
        `[Portal] ✎ Edit   ${recordId}.${fieldName} ` +
          `"${oldValue}" → "${newValue}" by ${editedBy}`
      );
    }

    // Enqueue outbound call to Salesforce
    const outboxRow = enqueueOutbox(recordId, objectType as ObjectType, changedFields);
    console.log(
      `[Portal] 📤 Enqueued outboxId=${outboxRow.id} record=${recordId}`
    );

    res.status(200).json({ record: updated });
  }
);

// ── GET /api/records/:objectType/:recordId ───────────────────────────────────
portalRouter.get(
  "/api/records/:objectType/:recordId",
  (req: Request, res: Response): void => {
    const { recordId } = req.params;
    const record = getRecord(recordId);
    if (!record) {
      res.status(404).json({ error: "Record not found" });
      return;
    }
    const history = getHistory(recordId);
    res.json({ record, history });
  }
);

// ── GET /api/stats ───────────────────────────────────────────────────────────
portalRouter.get("/api/stats", (_req: Request, res: Response): void => {
  res.json(getOutboxStats());
});
