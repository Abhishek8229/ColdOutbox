/**
 * Pure helpers for the documentation check. They parse Markdown text only and
 * never touch the network, so the check is deterministic in CI.
 */

export interface LinkProblem {
  file: string;
  line: number;
  target: string;
  reason: string;
}

export interface ScopeRegister {
  confirmed: Map<string, string>;
  postponed: Set<string>;
  rejected: Set<string>;
}

export interface ScopeExpectations {
  confirmed: number;
  postponed: number;
  rejected: number;
}

const FEATURE_ID = /^\d\.\d{2}$/;
const STAGE = /^S(0\d|10)$/;

/** GitHub-style heading anchor slug. */
export function slugify(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[`*_~]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');
}

/** Collect every heading anchor in a Markdown document, numbering duplicates like GitHub. */
export function collectAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match?.[1]) continue;
    const base = slugify(match[1]);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

export interface MarkdownLink {
  line: number;
  target: string;
}

/** Inline Markdown links outside fenced code blocks and inline code spans. */
export function extractLinks(markdown: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  let inFence = false;
  markdown.split(/\r?\n/).forEach((raw, index) => {
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const line = raw.replace(/`[^`]*`/g, '');
    for (const match of line.matchAll(/\[(?:[^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      if (match[1]) links.push({ line: index + 1, target: match[1] });
    }
  });
  return links;
}

export function isExternal(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target);
}

/**
 * Parse the PRD feature register. Confirmed rows live in section 5 tables with
 * a stage column. Postponed and rejected rows list comma-separated IDs.
 */
export function parseScopeRegister(prd: string): ScopeRegister {
  const confirmed = new Map<string, string>();
  const postponed = new Set<string>();
  const rejected = new Set<string>();
  let section: 'none' | 'register' | 'postponed' | 'rejected' = 'none';

  for (const line of prd.split(/\r?\n/)) {
    if (/^##\s+5\.\s/.test(line)) section = 'register';
    else if (/^###\s+Postponed\b/.test(line)) section = 'postponed';
    else if (/^###\s+Rejected\b/.test(line)) section = 'rejected';
    else if (/^##\s+\d+\.\s/.test(line)) section = 'none';

    if (!line.startsWith('|')) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    const first = cells[0] ?? '';

    if (section === 'register' && FEATURE_ID.test(first)) {
      const stage = cells.at(-1) ?? '';
      if (confirmed.has(first)) throw new Error(`Duplicate confirmed feature ID ${first}`);
      confirmed.set(first, stage);
    } else if (section === 'postponed' || section === 'rejected') {
      const ids = first.split(',').map((id) => id.trim());
      if (!ids.every((id) => FEATURE_ID.test(id))) continue;
      const target = section === 'postponed' ? postponed : rejected;
      for (const id of ids) {
        if (target.has(id)) throw new Error(`Duplicate ${section} feature ID ${id}`);
        target.add(id);
      }
    }
  }
  return { confirmed, postponed, rejected };
}

/** Return human-readable problems; an empty array means the register is consistent. */
export function validateScopeRegister(register: ScopeRegister, expected: ScopeExpectations): string[] {
  const problems: string[] = [];
  const { confirmed, postponed, rejected } = register;

  if (confirmed.size !== expected.confirmed) {
    problems.push(`Expected ${expected.confirmed} confirmed features, found ${confirmed.size}`);
  }
  if (postponed.size !== expected.postponed) {
    problems.push(`Expected ${expected.postponed} postponed features, found ${postponed.size}`);
  }
  if (rejected.size !== expected.rejected) {
    problems.push(`Expected ${expected.rejected} rejected features, found ${rejected.size}`);
  }

  for (const id of confirmed.keys()) {
    if (postponed.has(id) || rejected.has(id)) problems.push(`Feature ${id} is both confirmed and excluded`);
  }
  for (const id of postponed) {
    if (rejected.has(id)) problems.push(`Feature ${id} is both postponed and rejected`);
  }
  for (const [id, stage] of confirmed) {
    if (!STAGE.test(stage)) problems.push(`Feature ${id} has invalid stage "${stage}"`);
  }

  const postmaster = confirmed.get('2.06');
  if (postmaster !== 'S10')
    problems.push(`Google Postmaster Tools (2.06) must be the last stage S10, found ${postmaster ?? 'missing'}`);
  for (const [id, stage] of confirmed) {
    if (id !== '2.06' && stage === 'S10')
      problems.push(`Only Google Postmaster Tools may be scheduled in S10, found ${id}`);
  }
  return problems;
}
