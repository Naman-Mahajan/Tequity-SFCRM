# Two-Way Sync: Salesforce CRM ↔ Tequity Portal

**Author:** Naman  
**Date:** 2026-11-28  
**Status:** Draft — Round 1 submission

---

## 1. Assumptions and Open Questions

### Assumptions I am locking for this design

| # | Assumption | What changes if the answer goes the other way |
|---|-----------|-----------------------------------------------|
| A1 | Peak edit rate: **20 edits/second** across both systems combined. Quiet-hour rate: 1–2 edits/second. Rationale: 5 M records, a mid-size sales team; 20 eps is aggressive but realistic for a campaign or end-of-quarter push. | At 50 eps the outbox queue drains in ~4× as long after a 6-hour outage; the worker needs a larger batch size and tighter retry backoff to stay under 100 rps. |
| A2 | A webhook carries **changed fields only** (not the full record). The design handles both cases: if a full record arrives, we treat every field in the payload as a changed field and apply the same per-field rule. | Full-record webhooks remove the need to merge patches but make the loop-detection signature larger. |
| A3 | `occurredAt` in the webhook is the **wall-clock time Salesforce recorded the user's save**, not the delivery time. It is the authoritative timestamp for ordering Salesforce-side edits. | If `occurredAt` is delivery time, out-of-order detection becomes unreliable; we would need Salesforce to provide a monotone sequence number. |
| A4 | For portal edits, the **server-assigned UTC timestamp at the moment the HTTP request is validated** is the authoritative time. The portal's clock is NTP-synced; the sample payload has no time field, so we do not trust the client. The actor is the authenticated session identity (`editedBy` from the payload, cross-checked against the session token). | If clocks drift badly (>1 s), last-write-wins resolutions between two rapid portal edits could flip; a logical counter per record would fix that but requires a schema change. |
| A5 | Salesforce exposes a **record-read API** we can call during catch-up after an outage (assumption: standard REST `/sobjects/{type}/{id}`). We use it to reconcile records whose webhooks were lost during the outage window. | If no read API exists, we cannot reconcile missed webhooks; we can only replay what arrived before and after the gap, which leaves a correctness hole. |
| A6 | The Salesforce record API returns a stable machine identity in the response (e.g., `lastModifiedById`) that we can compare with our own integration-user ID to detect our own writes bouncing back. | Without a stable identity we fall back to idempotency-key matching (see §8). |
| A7 | The Salesforce record API accepts a custom header (`X-Tequity-Idempotency-Key`) that we can round-trip through the webhook payload so we can recognise our own writes. This is the primary loop-detection mechanism (A6 is secondary). | If Salesforce strips custom headers and does not echo them in webhooks, we rely solely on the integration-user ID in `changedBy`. |
| A8 | Webhooks are delivered with a shared secret in a header (`X-Salesforce-Signature`), or we verify delivery via mutual TLS. The design requires at least one of these; we reject unsigned requests. | Without authentication on the webhook endpoint, any party can inject fake events. |
| A9 | Salesforce guarantees **at-least-once** delivery but not exactly-once and not ordered. Duplicates and reordering are expected and are handled explicitly. |  |
| A10 | The outbox is stored in **Postgres** (the same cluster as the portal data, in its own schema). An in-memory queue is not durable enough given the 6-hour outage requirement. | A separate message broker (e.g., SQS) could replace the Postgres outbox with higher throughput but adds an operational dependency. |

### Questions I would ask the client before locking the design

1. What is the actual peak edit rate? (Closes A1.)
2. Do webhooks carry changed fields only, or the full record? (Closes A2.)
3. Does Salesforce echo back any field we write in the webhook it delivers for that write? A stable `changedBy` equal to our integration-user ID, or a header we set, would let us detect loops reliably. (Closes A6/A7.)
4. Can we call the Salesforce record-read API during catch-up? Is there a separate audit or event-log API that covers the outage window? (Closes A5.)
5. Is `occurredAt` the time the user saved, or the time Salesforce dispatched the webhook? (Closes A3.)
6. What SLA does the client place on catch-up after a 6-hour outage? The design drains as fast as the rate limit allows; is that acceptable, or is there a hard deadline? 
7. Are deletes in scope eventually? (Out of scope this weekend, but the schema should be tombstone-ready.)
8. Is there a Salesforce sandbox we can point at during development, or do we build our own fake? (The demo uses a fake.)
9. What authentication does the portal use for its own users? The design reads the actor from the validated session, but the scheme (OAuth, SAML, API key) affects implementation.
10. Is the 100 rps cap shared with any other integration, or is it ours alone?

---

## 2. Systems, Callers, Network Boundary, and Interfaces

```
Sales user                              Finance / CS user
    |                                         |
    | HTTPS (browser/app)                     | HTTPS (browser/app)
    v                                         v
Salesforce CRM                          Tequity Portal API
(their app, their DB)                   (our Express service)
    |                                         |
    |                                         v
    |                                    PostgreSQL
    |                                    (our DB)
    |
    |  Path A — inbound
    |  POST /webhooks/salesforce
    |  HTTPS, JSON body, signed
    +------------------------------->  Webhook Handler
    |                                  (validates, enqueues)
    |
    |  Path B — outbound
    |  PATCH /sobjects/{type}/{id}
    |  HTTPS, JSON body, OAuth2 bearer
    <-------------------------------+  Sync Worker
                                       (reads outbox, calls SF, marks done)
```

**Two services or one?**  
The webhook handler and the sync worker run in the **same Node.js process** for this exercise. In production they would be separate services so they scale independently (the handler is I/O-bound on HTTP accept; the worker is I/O-bound on HTTP emit and rate-limited). The boundary between them is the **outbox table in Postgres**: the handler writes rows; the worker reads and drains them. No in-process queue crosses that boundary.

### Interface A — Salesforce → Portal (inbound webhook)

```
POST /webhooks/salesforce
Headers:
  X-Salesforce-Signature: <HMAC-SHA256 of body with shared secret>
  Content-Type: application/json

Body (minimum fields; we may receive more):
{
  "eventId":      string,   // globally unique per Salesforce event
  "recordId":     string,   // Salesforce record ID
  "objectType":   "Contact" | "Customer",
  "occurredAt":   ISO-8601 string,  // time of the user's save in Salesforce
  "changedBy":    string,   // email of the Salesforce user
  "changedFields": { [fieldName: string]: unknown }
}

Success response: 202 Accepted  (we acknowledge receipt, not completion)
Error responses:  400 Bad Request (missing/invalid fields)
                  401 Unauthorized (bad signature)
                  5xx only on a hard crash — we never return 5xx for
                       business-logic issues so Salesforce does not retry
                       something we already stored.
```

### Interface B — Portal → Salesforce (outbound record API)

```
PATCH https://[instance].salesforce.com/services/data/v59.0/sobjects/{type}/{id}
Headers:
  Authorization: Bearer <OAuth2 access token>
  Content-Type: application/json
  X-Tequity-Idempotency-Key: <outbox_row_id>   // for loop detection

Body:
  { [fieldName: string]: value, ... }   // only changed fields

Success: 204 No Content
Rate-limit: 429 Too Many Requests  → back off, keep row in outbox
Error 4xx (except 429): log, move row to dead-letter, do not retry
Error 5xx / timeout: retry with exponential backoff (capped at 60 s)
```

### Interface C — Portal user → Portal API (edit endpoint)

```
PATCH /api/records/:objectType/:recordId
Headers:
  Authorization: Bearer <portal session token>
  Content-Type: application/json

Body:
{
  "changedFields": { [fieldName: string]: unknown }
}

The server stamps editedAt = UTC now, editedBy = authenticated identity.
Response: 200 OK with the merged record, or 409 Conflict (optimistic lock).
```

---

## 3. Subproblems in Build Order

The order reflects risk. Each subproblem unblocks the next and surfaces the hardest unknowns first.

1. **Durable storage** — schema for records, field history, processed-event log, and outbox. Everything else depends on this.
2. **Inbound path (webhook → DB)** — accept, validate, deduplicate, merge, record history. This is the highest-risk path: ordering and idempotency bugs are silent.
3. **Outbound path (DB → Salesforce API)** — read outbox, rate-limit, call SF, mark done. The rate limiter must be correct before we connect to real Salesforce.
4. **Loop detection** — a webhook we sent must not trigger a second outbound call. This sits between inbound and outbound; both need it to be solid before they are correct.
5. **Portal edit endpoint** — applies a patch, writes history, enqueues outbound. Depends on the outbox (step 3).
6. **Conflict resolution** — last-write-wins per field by `occurredAt` / `editedAt`. Depends on history table (step 1).
7. **Outage catch-up** — on reconnect, read the Salesforce audit API for the gap window; apply as if webhooks arrived. Depends on all prior steps.
8. **Observability** — three metrics, alerting thresholds.

---

## 4. Data We Store

### 4a. Schema (PostgreSQL, production target)

```sql
-- ── records ────────────────────────────────────────────────────────────────
-- One row per Salesforce record. Stores the current merged value.
CREATE TABLE records (
  record_id       TEXT        NOT NULL,          -- Salesforce ID
  object_type     TEXT        NOT NULL,          -- 'Contact' | 'Customer'
  fields          JSONB       NOT NULL DEFAULT '{}',
  sf_updated_at   TIMESTAMPTZ,                   -- latest occurredAt we applied
  portal_updated_at TIMESTAMPTZ,                 -- latest portal editedAt we applied
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (record_id)
);

-- ── field_history ──────────────────────────────────────────────────────────
-- Append-only. One row per field per change. Never updated or deleted.
CREATE TABLE field_history (
  id              BIGSERIAL   PRIMARY KEY,
  record_id       TEXT        NOT NULL REFERENCES records(record_id),
  object_type     TEXT        NOT NULL,
  field_name      TEXT        NOT NULL,
  old_value       JSONB,
  new_value       JSONB       NOT NULL,
  changed_by      TEXT        NOT NULL,          -- email or system identity
  source          TEXT        NOT NULL,          -- 'salesforce' | 'portal'
  occurred_at     TIMESTAMPTZ NOT NULL,          -- authoritative time of the change
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now(), -- when we wrote this row
  event_id        TEXT,                          -- Salesforce eventId if source='salesforce'
  idempotency_key TEXT                           -- outbox row ID if source='portal'
);

CREATE INDEX field_history_record ON field_history(record_id, occurred_at DESC);

-- ── processed_events ──────────────────────────────────────────────────────
-- Deduplication log for Salesforce webhooks.
-- A row means: we have fully processed this eventId.
CREATE TABLE processed_events (
  event_id    TEXT        PRIMARY KEY,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── outbox ────────────────────────────────────────────────────────────────
-- Rows written by the portal edit path; consumed by the sync worker.
-- Durable across process restarts.
CREATE TABLE outbox (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  record_id       TEXT        NOT NULL,
  object_type     TEXT        NOT NULL,
  changed_fields  JSONB       NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'pending',
                                       -- 'pending' | 'sending' | 'done' | 'dead'
  attempts        INT         NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX outbox_pending ON outbox(next_attempt_at)
  WHERE status = 'pending';
```

### 4b. In-memory store (demo substitute for Postgres)

The demo uses a TypeScript `Map`-based store that implements the same interface as the Postgres layer. It is a faithful structural substitute — the merge logic, history append, and outbox state machine are identical. Only persistence is absent; the demo simulates a restart by using a JSON flat-file for the outbox.

---

## 5. The Inbound Path: Webhook → Our Database

```
Salesforce
  │
  │  POST /webhooks/salesforce
  ▼
┌─────────────────────────────────────────────────┐
│ 1. Verify signature (HMAC-SHA256 / mTLS)        │  → 401 if bad
│ 2. Parse and validate required fields            │  → 400 if malformed
│ 3. Check processed_events for eventId            │  → 202 immediately (duplicate)
│ 4. Begin DB transaction                          │
│    a. INSERT INTO processed_events               │
│    b. For each changed field:                    │
│       i.  Read current field value from records  │
│       ii. Compare occurredAt with sf_updated_at  │
│       iii.If occurredAt > current sf_updated_at: │
│              apply field, write field_history    │
│       iv. If occurredAt ≤ sf_updated_at:         │
│              write field_history only (keep old  │
│              value, record the late arrival)     │
│    c. UPDATE records.sf_updated_at               │
│ 5. Commit                                        │
│ 6. Return 202                                    │
└─────────────────────────────────────────────────┘
```

**Idempotency key:** `eventId`. We insert it into `processed_events` inside the same transaction that writes the merge. If Salesforce delivers the same event twice, the second delivery finds the row in `processed_events` and returns 202 without touching `records` or `field_history`.

**Out-of-order arrival:** Each field in `records.fields` is merged independently. We compare the incoming `occurredAt` to the last Salesforce timestamp we applied to that record (`sf_updated_at`). If the incoming event is older, we still write to `field_history` (so the history is complete) but we do not overwrite the current field value. The current value remains the one from the more-recent event.

**What we do NOT do on the inbound path:** We do not write to the outbox. A webhook represents a Salesforce-originated change. Writing it back to Salesforce would create a loop.

---

## 6. The Outbound Path: Portal Edit → Salesforce API Call

```
Portal user
  │
  │  PATCH /api/records/:type/:id
  ▼
┌──────────────────────────────────────────────────┐
│ Portal Edit Handler                              │
│  1. Authenticate user; extract editedBy          │
│  2. Stamp editedAt = UTC now (server clock)      │
│  3. Begin DB transaction                         │
│     a. Read current field values from records    │
│     b. Apply patch to records.fields             │
│     c. Write field_history rows                  │
│     d. INSERT INTO outbox (status='pending')     │
│  4. Commit                                       │
│  5. Return 200 with merged record                │
└──────────────────────────────────────────────────┘
          │
          │ (async, separate tick)
          ▼
┌──────────────────────────────────────────────────┐
│ Sync Worker (polls outbox every 500 ms)          │
│  1. SELECT pending rows WHERE next_attempt_at    │
│     ≤ now ORDER BY created_at LIMIT batch_size   │
│  2. Mark each row status='sending'               │
│  3. For each row:                                │
│     a. Acquire rate-limiter token (≤ 80 rps cap) │
│     b. PATCH Salesforce record API               │
│        Header: X-Tequity-Idempotency-Key: row.id │
│     c. 204 → mark status='done'                  │
│        429 → mark status='pending',              │
│               next_attempt_at = now + backoff    │
│        4xx → mark status='dead', log             │
│        5xx/timeout → attempts++, backoff, retry  │
│  4. Sleep until next poll                        │
└──────────────────────────────────────────────────┘
```

**Rate limit:** We self-cap at **80 rps** (20% headroom below the 100 rps cap). We use a token-bucket refilled at 80 tokens/second. Retries consume tokens the same as first attempts, so retry storms are automatically smoothed.

**Persistence across restarts:** Outbox rows live in Postgres. On startup the worker sets any `status='sending'` rows back to `status='pending'` (they were in-flight when the process died; we re-attempt them). `done` rows are archived or deleted after 7 days.

**Outage handling:** While Salesforce is unreachable, outbox rows accumulate with `status='pending'`. The worker's retry backoff caps at 60 seconds, so it keeps probing without hammering. When Salesforce comes back, the worker drains normally, subject to the rate limit.

---

## 7. Conflict Resolution: Both Sides Change the Same Record

**Rule: last-write-wins per field, using the authoritative timestamp for each source.**

- For a Salesforce-originated change, the authoritative timestamp is `occurredAt`.
- For a portal-originated change, the authoritative timestamp is `editedAt` (server-stamped at the moment of the validated HTTP request).

When a field is updated by both sides and we process them in either order, we apply whichever has the later timestamp to `records.fields`. Both changes are written to `field_history`. No change is lost from the audit log.

**Two portal users editing the same field simultaneously:**  
Both writes arrive at our API. The one that commits first wins the DB row; the second sees the updated `portal_updated_at` and still writes its own `field_history` row. We send both changes to Salesforce as separate outbox entries. Salesforce applies them in arrival order; the last one Salesforce receives becomes Salesforce's current value. Both are in `field_history`. This is the same last-write-wins rule applied consistently.

**Two Salesforce users editing the same field:**  
Both webhooks arrive. We apply them by `occurredAt` order. Both are in `field_history`.

**Edits to different fields of the same record:**  
Each field is merged independently. Both survive in `records.fields` and in `field_history`. This is the core invariant: a field-level merge, not a record-level replace.

---

## 8. Duplicate Webhooks and Out-of-Order Webhooks

### Duplicate webhook

**Rule:** If `eventId` is already in `processed_events`, return 202 immediately and touch nothing else.

The insert into `processed_events` and the merge into `records` happen in the same database transaction. If the process crashes after the transaction commits, re-delivery finds the row and is harmlessly dropped. If the process crashes before the transaction commits, neither row exists and re-delivery is processed normally.

### Out-of-order webhook

**Rule:** Always write to `field_history`. Only update `records.fields` if `occurredAt` is strictly after `sf_updated_at` for that record.

Example: webhook for event E2 (`occurredAt = T+10`) arrives before webhook for E1 (`occurredAt = T+2`).

1. E2 arrives. `sf_updated_at` is null (or T-something). `T+10 > T-something` → apply field, set `sf_updated_at = T+10`.
2. E1 arrives. `T+2 < T+10` → do NOT apply field (would roll back a newer value). DO write to `field_history` so the edit is on record.

Result: `records.fields` holds the value from T+10 (correct current value). `field_history` has both entries ordered by `occurred_at`, showing the full edit sequence.

**Edge case:** Two webhooks with the same `occurredAt` for the same field. We treat the one we process first as current; the second writes to `field_history` only. This is a tie-break, not a loss of data.

---

## 9. The Sync Loop Rule

**The problem:** Portal edits an Salesforce record → we call the Salesforce API → Salesforce fires a webhook back to us → we process it as a new change → we write an outbox row → we call Salesforce again → infinite loop.

**The rule:** On the inbound webhook path, before writing any outbox row, check whether `changedBy` equals the portal's integration-user identity. If it does, the webhook is a reflection of our own write. We write to `field_history` (for the audit log) but we do NOT write to the outbox and we do NOT update `records.fields` with the reflected value (our outbound write already set it).

**Primary mechanism — changedBy check:**  
Salesforce sets `changedBy` to the identity of whoever called the API. When we call the Salesforce record API, we authenticate as the portal integration user (e.g. `sync@tequity-portal.example`). If a webhook arrives with `changedBy = "sync@tequity-portal.example"`, it is our own write bouncing back. We drop it from the merge path.

**Secondary mechanism — idempotency key:**  
We set `X-Tequity-Idempotency-Key: <outbox_row_id>` on every outbound API call. If Salesforce echoes this in the webhook (assumption A7), we match `eventId` → `outbox_row_id` and also confirm the loop. If A7 does not hold, the `changedBy` check alone is sufficient.

**Why we still write to field_history:** The fact that we sent the change to Salesforce and Salesforce accepted it is a meaningful audit event. The history row records `source='salesforce-reflection'` so it is distinguishable from a genuine Salesforce-user edit.

---

## 10. The 6-Hour Salesforce Outage

### What is on disk when Salesforce goes down

- `records` table: the last merged state of every record, as of the last successful webhook or portal edit before the outage.
- `outbox` table: any portal edits made during the outage accumulate here with `status='pending'`. These are durable.
- `field_history`: complete up to the last processed event before the outage.

Portal users continue working normally. Their edits land in Postgres and in the outbox. They see up-to-date data in the portal (their own edits are applied immediately to `records`). They cannot see Salesforce-side changes made during the outage, because we receive no webhooks.

Salesforce users continue working normally inside Salesforce. We receive no webhooks during the outage. Those changes are invisible to us until we reconcile.

### How we drain after reconnect

**Step 1 — flush the outbox.**  
The sync worker resumes at 80 rps. It drains pending rows in created-at order.

**Step 2 — reconcile missed webhooks.**  
We call the Salesforce record-read API (or audit log API, per assumption A5) for every record that has an open outbox entry, or that any portal user touched during the outage. We apply the reconciled data via the same inbound merge logic. This fills the gap left by lost webhooks.

If no audit API is available (A5 fails), we cannot automatically reconcile; we flag those records as `needs_review` and alert the team.

### Arithmetic — how long to drain the backlog

**Assumptions for the calculation:**
- Peak edit rate during the outage: 20 edits/second (assumption A1), all from the portal (Salesforce is unreachable so no inbound webhooks require outbound calls).
- Outage duration: 6 hours.
- Worker drain rate: 80 rps.

**Outbox rows accumulated:**
```
20 edits/s × 6 hours × 3600 s/hour = 432,000 rows
```

**Time to drain at 80 rps:**
```
432,000 rows ÷ 80 rows/s = 5,400 seconds = 90 minutes
```

**Worst case with retries (assume 10% of rows need one retry):**
```
432,000 × 1.1 = 475,200 effective calls
475,200 ÷ 80 rps = 5,940 seconds ≈ 99 minutes
```

So the backlog drains in roughly **90–100 minutes** after Salesforce comes back, while the portal remains fully usable throughout.

---

## 11. Three Numbers to Watch

| Metric | Description | Alert threshold | Why |
|--------|-------------|-----------------|-----|
| **Outbox queue depth** | Count of `outbox` rows with `status='pending'` | > 50,000 rows | At 80 rps drain rate, 50 k rows = ~10 min of lag. If the queue grows without bound, the worker is stuck or Salesforce is down. |
| **Webhook processing error rate** | Percentage of inbound webhooks that return 4xx or 5xx in the last 60 s | > 1% | A spike here means malformed payloads, a signature key rotation, or a Salesforce-side format change. |
| **Outbound dead-letter count** | Count of `outbox` rows with `status='dead'` in the last hour | > 10 rows/hour | Dead rows are API calls that failed with a non-retriable 4xx. Each one is a lost sync. Even a handful demands investigation. |

---

## 12. What We Are Leaving Out This Weekend

- **Deletes.** The schema has no tombstone mechanism. Adding a `deleted_at` column to `records` and a delete path through the outbox is a one-day task.
- **Salesforce authentication (OAuth2 token refresh).** The demo hardcodes a token. Production needs a refresh-token loop and secret storage.
- **Webhook signature verification.** The demo skips HMAC checking. Production needs the shared secret in a vault.
- **Catch-up reconciliation via Salesforce audit API.** The demo simulates it; a real implementation depends on the specific Salesforce API endpoint available (closes A5).
- **Second region / HA.** One Postgres primary, one worker. No failover.
- **Load test against real Salesforce.**
- **A visual user interface.**
- **Pagination** on the Salesforce record-read API during catch-up (records > 2000).
- **Soft deletes and archival** of old outbox and processed_events rows (they grow forever in the current schema).
- **Field-level access control** (e.g., finance users should not be able to edit `owner`).

---

## Appendix: Data-Flow Diagrams for the Four Key Rules

### Rule 1 — Duplicate webhook
```
SF sends evt_1001 ──► Handler ──► processed_events has evt_1001? YES ──► 202, done
                                                                    NO  ──► merge + insert + 202
```

### Rule 2 — Out-of-order webhook
```
E2 (T+10) arrives, applied → sf_updated_at = T+10
E1 (T+2)  arrives → T+2 < T+10 → history only, records.fields unchanged
```

### Rule 3 — Sync loop
```
Portal edit → outbox → worker → SF API (changedBy = sync-user)
                                       │
                     SF fires webhook ◄┘
                     changedBy == sync-user? YES → history only, no outbox
```

### Rule 4 — 6-hour outage
```
T=0h  Salesforce goes down. Outbox starts filling.
T=6h  Salesforce back up.
       Worker drains 432,000 rows at 80 rps ≈ 90 min.
       Reconcile missed webhooks via SF audit API.
T=7.5h All caught up. Queue depth = 0.
```
