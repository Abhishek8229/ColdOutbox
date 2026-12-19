/**
 * Documentation check: relative links and anchors resolve, and the PRD scope
 * register still holds exactly 72 confirmed, 6 postponed and 32 rejected IDs.
 * Markdown style is checked separately by markdownlint-cli2.
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  collectAnchors,
  extractLinks,
  isExternal,
  parseScopeRegister,
  validateScopeRegister,
  type LinkProblem,
} from './lib/docs-check.ts';

const root = resolve(import.meta.dirname, '..');
const skipDirs = new Set([
  'node_modules',
  '.git',
  'dist',
  'coverage',
  'test-results',
  'playwright-report',
  '.tools',
  '.pnpm-store',
  'reports',
]);

function markdownFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (skipDirs.has(entry) || entry.startsWith('.hallmark')) continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) found.push(...markdownFiles(full));
    else if (entry.toLowerCase().endsWith('.md')) found.push(full);
  }
  return found;
}

const anchorCache = new Map<string, Set<string>>();
function anchorsFor(file: string): Set<string> {
  let anchors = anchorCache.get(file);
  if (!anchors) {
    anchors = collectAnchors(readFileSync(file, 'utf8'));
    anchorCache.set(file, anchors);
  }
  return anchors;
}

const problems: LinkProblem[] = [];
const files = markdownFiles(root);
let linkCount = 0;

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const { line, target } of extractLinks(text)) {
    if (isExternal(target)) continue;
    linkCount += 1;
    const [pathPart = '', anchor] = target.split('#');
    const targetFile = pathPart === '' ? file : resolve(dirname(file), decodeURIComponent(pathPart));
    const rel = relative(root, file);
    if (!existsSync(targetFile)) {
      problems.push({ file: rel, line, target, reason: 'target does not exist' });
      continue;
    }
    if (anchor && targetFile.toLowerCase().endsWith('.md') && !anchorsFor(targetFile).has(anchor)) {
      problems.push({ file: rel, line, target, reason: `anchor #${anchor} not found` });
    }
  }
}

const register = parseScopeRegister(readFileSync(join(root, 'PRD.md'), 'utf8'));
const scopeProblems = validateScopeRegister(register, { confirmed: 72, postponed: 6, rejected: 32 });

for (const p of problems) console.error(`${p.file}:${p.line} ${p.target} — ${p.reason}`);
for (const p of scopeProblems) console.error(`PRD.md scope — ${p}`);

console.log(
  `Checked ${files.length} Markdown files and ${linkCount} relative links. ` +
    `Scope register: ${register.confirmed.size} confirmed, ${register.postponed.size} postponed, ${register.rejected.size} rejected.`,
);

if (problems.length > 0 || scopeProblems.length > 0) {
  console.error(`Documentation check failed with ${problems.length + scopeProblems.length} problem(s).`);
  process.exit(1);
}
console.log('Documentation check passed.');
