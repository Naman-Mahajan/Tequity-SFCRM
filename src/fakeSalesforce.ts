/**
 * Fake Salesforce CRM server.
 *
 * Simulates the Salesforce record API (PATCH /sobjects/:type/:id)
 * and fires webhooks back to our portal endpoint when records change.
 *
 * Also exposes:
 *   GET  /sobjects/:type/:id          — record read (used for catch-up)
 *   POST /admin/create                — seed a record (test helper)
 *   POST /admin/down                  — go offline (simulate outage)
 *   POST /admin/up                    — come back online
 *   GET  /admin/records               — dump all records
 *
 * The integration-user identity is SF_INTEGRATION_USER. Any PATCH from
 * that identity sets changedBy to that value in the webhook, which the
 * portal uses for loop detection.
 */

import express, { Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { config } from "./config";
import { FieldMap, ObjectType, SalesforceWebhook, SfRecord } from "./types";

export const SF_PORT = config.sfPort;
export const SF_INTEGRATION_USER = config.sfIntegrationUser;

/** URL of our portal's webhook endpoint — fake SF will POST here. */
let PORTAL_WEBHOOK_URL = config.portalWebhookUrl;

const app = express();
app.use(express.json());

const sfRecords = new Map<string, SfRecord>();
let isDown = false;
let webhookDeliveryEnabled = true;

// ── Admin endpoints ──────────────────────────────────────────────────────────

app.post("/admin/create", (req: Request, res: Response) => {
  const { recordId, objectType, fields, createdBy } = req.body as {
    recordId: string;
    objectType: ObjectType;
    fields: FieldMap;
    createdBy: string;
  };
  const record: SfRecord = {
    recordId,
    objectType,
    fields,
    updatedAt: new Date(),
    updatedBy: createdBy,
  };
  sfRecords.set(recordId, record);

  // Fire a creation webhook to the portal
  const webhook: SalesforceWebhook = {
    eventId: `evt_${uuidv4()}`,
    recordId,
    objectType,
    occurredAt: record.updatedAt.toISOString(),
    changedBy: createdBy,
    changedFields: { ...fields },
  };
  deliverWebhook(webhook);

  res.json({ ok: true, record });
});

app.post("/admin/down", (_req: Request, res: Response) => {
  isDown = true;
  webhookDeliveryEnabled = false;
  console.log("[FakeSF] ⬇  Going OFFLINE — API will return 503");
  res.json({ ok: true, status: "offline" });
});

app.post("/admin/up", (_req: Request, res: Response) => {
  isDown = false;
  webhookDeliveryEnabled = true;
  console.log("[FakeSF] ⬆  Coming ONLINE");
  res.json({ ok: true, status: "online" });
});

app.get("/admin/records", (_req: Request, res: Response) => {
  res.json(Array.from(sfRecords.values()));
});

app.post("/admin/setWebhookUrl", (req: Request, res: Response) => {
  PORTAL_WEBHOOK_URL = req.body.url as string;
  res.json({ ok: true, url: PORTAL_WEBHOOK_URL });
});

// ── Salesforce record API ────────────────────────────────────────────────────

/** GET /sobjects/:type/:id — record read for catch-up reconciliation */
app.get("/sobjects/:type/:id", (req: Request, res: Response) => {
  if (isDown) { res.status(503).json({ error: "Service unavailable" }); return; }
  const record = sfRecords.get(req.params.id);
  if (!record) { res.status(404).json({ error: "Not found" }); return; }
  res.json(record);
});

/**
 * PATCH /sobjects/:type/:id — update a record.
 *
 * We read X-Tequity-Idempotency-Key and echo it in the webhook so the
 * portal can detect the reflection (loop detection, design §9).
 */
app.patch("/sobjects/:type/:id", (req: Request, res: Response) => {
  if (isDown) { res.status(503).json({ error: "Service unavailable" }); return; }

  const recordId = req.params.id;
  const idempotencyKey = req.headers["x-tequity-idempotency-key"] as string | undefined;
  const changedFields = req.body as FieldMap;

  // The caller must include X-SF-Changed-By so we know who made the edit.
  // In a real Salesforce integration this comes from the OAuth token identity.
  const changedBy = (req.headers["x-sf-changed-by"] as string) ?? SF_INTEGRATION_USER;

  let record = sfRecords.get(recordId);
  if (!record) {
    // Create on first PATCH (upsert behaviour)
    record = {
      recordId,
      objectType: req.params.type as ObjectType,
      fields: {},
      updatedAt: new Date(),
      updatedBy: changedBy,
    };
    sfRecords.set(recordId, record);
  }

  // Apply the patch
  for (const [k, v] of Object.entries(changedFields)) {
    record.fields[k] = v;
  }
  record.updatedAt = new Date();
  record.updatedBy = changedBy;

  // Fire webhook back to portal (simulates Salesforce's outbound notification)
  const webhook: SalesforceWebhook = {
    eventId: `evt_${uuidv4()}`,
    recordId,
    objectType: record.objectType,
    occurredAt: record.updatedAt.toISOString(),
    changedBy,
    changedFields: { ...changedFields },
    tequityIdempotencyKey: idempotencyKey,
  };
  deliverWebhook(webhook);

  res.status(204).send();
});

// ── Webhook delivery ─────────────────────────────────────────────────────────

function deliverWebhook(webhook: SalesforceWebhook): void {
  if (!webhookDeliveryEnabled) {
    console.log(`[FakeSF] Webhook suppressed (offline): ${webhook.eventId}`);
    return;
  }

  // Fire-and-forget; real Salesforce delivers asynchronously
  setImmediate(async () => {
    try {
      const { default: http } = await import("http");
      const body = JSON.stringify(webhook);
      const url = new URL(PORTAL_WEBHOOK_URL);
      const opts = {
        hostname: url.hostname,
        port: parseInt(url.port || "80"),
        path: url.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          // In production this would be HMAC-SHA256; in the demo we skip it.
          "X-Salesforce-Signature": "demo-skip-verify",
        },
      };

      await new Promise<void>((resolve) => {
        const req = http.request(opts, (res) => {
          res.resume(); // drain
          console.log(`[FakeSF] Webhook ${webhook.eventId} → ${res.statusCode}`);
          resolve();
        });
        req.on("error", (err) => {
          console.error(`[FakeSF] Webhook delivery failed: ${err.message}`);
          resolve();
        });
        req.write(body);
        req.end();
      });
    } catch (err) {
      console.error("[FakeSF] Unexpected webhook error:", err);
    }
  });
}

/** Deliver a webhook twice (simulates duplicate delivery). */
export function deliverDuplicate(webhook: SalesforceWebhook): void {
  deliverWebhook(webhook);
  setTimeout(() => deliverWebhook(webhook), 200);
}

/** Deliver webhooks in reverse order (simulates out-of-order delivery). */
export function deliverOutOfOrder(w1: SalesforceWebhook, w2: SalesforceWebhook): void {
  // w2 (the later event) arrives first
  deliverWebhook(w2);
  setTimeout(() => deliverWebhook(w1), 300);
}

export function startFakeSalesforce(port = SF_PORT): Promise<void> {
  return new Promise((resolve) => {
    app.listen(port, () => {
      console.log(`[FakeSF] Listening on port ${port}`);
      resolve();
    });
  });
}

export { app as fakeSfApp };
