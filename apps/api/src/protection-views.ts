import type { HoldView, RecipientEventView } from '@coldoutbox/contracts';
import { canRelease, holdApplies, todayUtc, type FailureReason, type Role } from '@coldoutbox/core';
import type { HoldRow, RecipientEventRow } from '@coldoutbox/db';

/** PostgreSQL text timestamps as ISO 8601. */
const iso = (value: string | null): string | null => (value ? new Date(value).toISOString() : null);

/** What a hold covers, in words. A recipient hold never shows its address hash. */
export function holdTarget(h: HoldRow): string {
  if (h.scope === 'lead') return h.lead ? (h.lead.name ?? h.lead.email) : 'An address on no current lead';
  if (h.scope === 'company') return h.targetKey.startsWith('name:') ? h.targetKey.slice(5) : h.targetKey;
  return h.targetKey;
}

export function toHoldView(h: HoldRow, role: Role | null, today = todayUtc()): HoldView {
  return {
    id: h.id,
    scope: h.scope,
    reason: h.reason,
    source: h.source,
    target: holdTarget(h),
    detail: h.detail,
    note: h.note,
    untilOn: h.untilOn,
    applies: h.releasedAt === null && holdApplies(h, today),
    createdAt: iso(h.createdAt) ?? '',
    createdBy: h.createdByName,
    releasedAt: iso(h.releasedAt),
    releasedBy: h.releasedByName,
    releaseNote: h.releaseNote,
    lead: h.lead,
    canRelease: h.releasedAt === null && role !== null && canRelease(role, h.scope, h.reason),
  };
}

export function toEventView(e: RecipientEventRow): RecipientEventView {
  return {
    id: e.id,
    kind: e.kind,
    category: e.category,
    reason: (e.reasonCode as FailureReason | null) ?? null,
    statusCode: e.statusCode,
    returnOn: e.returnOn,
    occurredAt: iso(e.occurredAt) ?? '',
    mailboxEmail: e.mailboxEmail,
    recipientDomain: e.recipientDomain,
    lead: e.lead,
  };
}
