import type { MailProvider } from '../mail/sync.ts';

/**
 * Sets of sending addresses, so that SPF terms can be compared with the ranges a provider sends from.
 *
 * Besides real IPv4 and IPv6 ranges a set can hold a provider by name. That stands for "this
 * provider's addresses, whichever they are" when its record could not be read: its own include and
 * terms that match everyone cover it, while an address term only may.
 */

type Range = readonly [bigint, bigint];

export interface AddressSet {
  v4: readonly Range[];
  v6: readonly Range[];
  /** One bit per provider held by name. */
  named: number;
}

export const IP_BITS = { ipv4: 32, ipv6: 128 } as const;
type Family = keyof typeof IP_BITS;

const NAMED: Record<MailProvider, number> = { google: 1, microsoft: 2 };
const EVERY_NAME = NAMED.google | NAMED.microsoft;
const everyAddress = (family: Family): Range[] => [[0n, (1n << BigInt(IP_BITS[family])) - 1n]];

export const NONE: AddressSet = { v4: [], v6: [], named: 0 };
export const EVERYONE: AddressSet = { v4: everyAddress('ipv4'), v6: everyAddress('ipv6'), named: EVERY_NAME };
export const named = (provider: MailProvider): AddressSet => ({ v4: [], v6: [], named: NAMED[provider] });
/** Real addresses of one family, or of both, without any name. */
export const addressesOnly = (set: AddressSet): AddressSet => ({ v4: set.v4, v6: set.v6, named: 0 });
export const everyOf = (family: Family): AddressSet =>
  family === 'ipv4' ? { ...NONE, v4: EVERYONE.v4 } : { ...NONE, v6: EVERYONE.v6 };

export const isEmpty = (set: AddressSet): boolean => set.v4.length === 0 && set.v6.length === 0 && set.named === 0;

/** Sorted, with overlapping and adjoining ranges joined. */
function tidy(ranges: Range[]): Range[] {
  ranges.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out: Range[] = [];
  for (const [lo, hi] of ranges) {
    const last = out.at(-1);
    if (last && lo <= last[1] + 1n) {
      if (hi > last[1]) out[out.length - 1] = [last[0], hi];
    } else out.push([lo, hi]);
  }
  return out;
}

function overlap(a: readonly Range[], b: readonly Range[]): Range[] {
  const out: Range[] = [];
  let i = 0;
  let j = 0;
  for (;;) {
    const x = a[i];
    const y = b[j];
    if (!x || !y) return out;
    const lo = x[0] > y[0] ? x[0] : y[0];
    const hi = x[1] < y[1] ? x[1] : y[1];
    if (lo <= hi) out.push([lo, hi]);
    if (x[1] < y[1]) i += 1;
    else j += 1;
  }
}

function without(a: readonly Range[], b: readonly Range[]): Range[] {
  const out: Range[] = [];
  let j = 0;
  for (const [start, hi] of a) {
    let lo = start;
    while (j < b.length && (b[j] as Range)[1] < lo) j += 1;
    for (let k = j; k < b.length && (b[k] as Range)[0] <= hi; k += 1) {
      const [from, to] = b[k] as Range;
      if (from > lo) out.push([lo, from - 1n]);
      lo = to + 1n;
    }
    if (lo <= hi) out.push([lo, hi]);
  }
  return out;
}

export const union = (...sets: AddressSet[]): AddressSet => ({
  v4: tidy(sets.flatMap((s) => s.v4)),
  v6: tidy(sets.flatMap((s) => s.v6)),
  named: sets.reduce((bits, s) => bits | s.named, 0),
});
export const intersect = (a: AddressSet, b: AddressSet): AddressSet => ({
  v4: overlap(a.v4, b.v4),
  v6: overlap(a.v6, b.v6),
  named: a.named & b.named,
});
export const subtract = (a: AddressSet, b: AddressSet): AddressSet => ({
  v4: without(a.v4, b.v4),
  v6: without(a.v6, b.v6),
  named: a.named & ~b.named,
});

function ipv4Number(value: string): bigint | null {
  const parts = value.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
  return parts.reduce((n, p) => (n << 8n) | BigInt(p), 0n);
}

function ipv6Number(value: string): bigint | null {
  let v = value;
  const v4 = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(v)?.[1];
  if (v4) {
    const n = ipv4Number(v4);
    if (n === null) return null;
    v = `${v.slice(0, -v4.length)}${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`;
  }
  const halves = v.split('::');
  if (halves.length > 2) return null;
  const [head = [], tail = []] = halves.map((h) => (h === '' ? [] : h.split(':')));
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n);
}

/** The block of `prefix` bits around one address, or null when the address cannot be read. */
export function block(address: string, prefix: number): AddressSet | null {
  const family: Family = address.includes(':') ? 'ipv6' : 'ipv4';
  const n = family === 'ipv4' ? ipv4Number(address) : ipv6Number(address);
  if (n === null) return null;
  const host = (1n << BigInt(IP_BITS[family] - prefix)) - 1n;
  const range: Range = [n & ~host, n | host];
  return family === 'ipv4' ? { ...NONE, v4: [range] } : { ...NONE, v6: [range] };
}
