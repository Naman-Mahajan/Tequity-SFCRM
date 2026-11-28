/**
 * Shared types used across the entire sync system.
 */

export type ObjectType = "Contact" | "Customer";

export type FieldMap = Record<string, unknown>;

/** A Salesforce webhook payload (inbound to our system). */
export interface SalesforceWebhook {
  eventId: string;
  recordId: string;
  objectType: ObjectType;
  occurredAt: string; // ISO-8601
  changedBy: string;
  changedFields: FieldMap;
  /** Optional: echoed idempotency key we set on our outbound API call. */
  tequityIdempotencyKey?: string;
}

/** A portal edit payload (from a portal user). */
export interface PortalEdit {
  recordId: string;
  objectType: ObjectType;
  editedBy: string;
  changedFields: FieldMap;
}

/** Current merged state of one record in our store. */
export interface RecordRow {
  recordId: string;
  objectType: ObjectType;
  fields: FieldMap;
  sfUpdatedAt: Date | null;      // latest occurredAt we applied from Salesforce
  portalUpdatedAt: Date | null;  // latest editedAt we applied from portal
  createdAt: Date;
  updatedAt: Date;
}

/** One entry in the field-history log. Never mutated after insert. */
export interface FieldHistoryRow {
  id: string;
  recordId: string;
  objectType: ObjectType;
  fieldName: string;
  oldValue: unknown;
  newValue: unknown;
  changedBy: string;
  source: "salesforce" | "portal" | "salesforce-reflection";
  occurredAt: Date;   // authoritative time of the change
  recordedAt: Date;   // when we wrote this row
  eventId?: string;
  idempotencyKey?: string;
}

/** Outbox states. */
export type OutboxStatus = "pending" | "sending" | "done" | "dead";

/** One pending call to the Salesforce record API. */
export interface OutboxRow {
  id: string;
  recordId: string;
  objectType: ObjectType;
  changedFields: FieldMap;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: Date;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Fake Salesforce record state (used by fake-sf server). */
export interface SfRecord {
  recordId: string;
  objectType: ObjectType;
  fields: FieldMap;
  updatedAt: Date;
  updatedBy: string;
}
