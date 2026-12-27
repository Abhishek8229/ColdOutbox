/**
 * Sender assignment (1.39): each person gets one mailbox from the campaign's
 * explicitly chosen set, never the sign-in account and never a mailbox that
 * was not chosen. Campaigns use alancedAssignment (equal counts, stable,
 * existing messages keep their mailbox); ssignSender is the per-person
 * rendezvous ranking it builds on. A held mailbox keeps its people (they are held
 * too); work is never moved to another mailbox to get around a restriction.
 */

/** A stable 32-bit hash of a string (FNV-1a with a final mix). Same input, same number, on every machine. */
export function stableHash(value: string): number {
  return fnv1a(value);
}

function fnv1a(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // Final avalanche so similar IDs spread evenly.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Index into `mailboxIds` of the mailbox assigned to a lead, or -1 when none is chosen. */
export function assignSender(campaignId: string, leadId: string, mailboxIds: readonly string[]): number {
  let best = -1;
  let bestScore = -1;
  for (let i = 0; i < mailboxIds.length; i += 1) {
    const score = fnv1a(`${campaignId}:${leadId}:${mailboxIds[i] ?? ''}`);
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Stable equal assignment: every person in `leadIds` gets an index into `mailboxIds` (or -1 when none is
 * chosen), and the mailboxes' counts differ by at most one. People in `pinned` (those who already have a
 * campaign message) keep that mailbox for good, or -1 when it is no longer chosen: nobody is ever moved
 * off a mailbox they were given. Everyone else is spread over the remaining room.
 *
 * Deterministic and order-independent for the same inputs: each person ranks the mailboxes by the same
 * rendezvous score as `assignSender`, people are placed strongest preference first, and each takes their
 * best-ranked mailbox that still has room. So a person keeps their mailbox when the audience or the
 * selection changes unless balance requires otherwise, and only a few people move. The first chosen
 * mailboxes take the remainder (71 over two: 36 and 35).
 */
export function balancedAssignment(
  campaignId: string,
  leadIds: readonly string[],
  mailboxIds: readonly string[],
  pinned: ReadonlyMap<string, string> = new Map(),
): Map<string, number> {
  const out = new Map<string, number>();
  const people = [...new Set(leadIds)];
  const k = mailboxIds.length;
  if (k === 0) {
    for (const id of people) out.set(id, -1);
    return out;
  }
  const index = new Map(mailboxIds.map((id, i) => [id, i]));
  const counts = mailboxIds.map(() => 0);
  const free: { id: string; scores: number[]; best: number }[] = [];
  for (const id of people) {
    const pin = pinned.get(id);
    if (pin !== undefined) {
      const i = index.get(pin) ?? -1;
      out.set(id, i);
      if (i >= 0) counts[i] = (counts[i] ?? 0) + 1;
      continue;
    }
    const scores = mailboxIds.map((m) => fnv1a(`${campaignId}:${id}:${m}`));
    free.push({ id, scores, best: Math.max(...scores) });
  }
  const total = counts.reduce((a, b) => a + b, 0) + free.length;
  const base = Math.floor(total / k);
  const extra = total % k;
  const room = counts.map((c, i) => Math.max(0, base + (i < extra ? 1 : 0) - c));
  free.sort((a, b) => b.best - a.best || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const p of free) {
    let pick = -1;
    for (let i = 0; i < k; i += 1) {
      if ((room[i] ?? 0) <= 0) continue;
      if (pick < 0 || (p.scores[i] ?? 0) > (p.scores[pick] ?? 0)) pick = i;
    }
    // Only when kept people already overfill some mailboxes: the least loaded one, by preference.
    if (pick < 0)
      for (let i = 0; i < k; i += 1)
        if (
          pick < 0 ||
          (counts[i] ?? 0) < (counts[pick] ?? 0) ||
          ((counts[i] ?? 0) === (counts[pick] ?? 0) && (p.scores[i] ?? 0) > (p.scores[pick] ?? 0))
        )
          pick = i;
    out.set(p.id, pick);
    counts[pick] = (counts[pick] ?? 0) + 1;
    room[pick] = (room[pick] ?? 0) - 1;
  }
  return out;
}
