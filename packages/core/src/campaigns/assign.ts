/**
 * Sender assignment (1.39): each person gets one mailbox from the campaign's
 * explicitly chosen set, never the sign-in account and never a mailbox that
 * was not chosen. Rendezvous hashing keeps the choice stable: adding or
 * removing one mailbox moves only the people who belonged to it, so the rest
 * keep their reviewed drafts. A held mailbox keeps its people (they are held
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
