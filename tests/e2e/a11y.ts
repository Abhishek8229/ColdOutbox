import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

/** WCAG 2.2 AA rules plus axe best practices. */
export async function expectAccessible(page: Page): Promise<void> {
  // Let entrance transitions finish first: a fading element has a lower contrast while it fades.
  // Endless loops (loading shimmer) are left running.
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity),
  );
  // Check the page at rest at the top: content scrolled under the sticky top bar would otherwise count as
  // overlapping the bar's buttons (target-size), which only describes the scroll position.
  await page.evaluate(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  });
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .analyze();
  expect(
    results.violations.map(
      (v) => `${v.id}: ${v.help} (${String(v.nodes.length)}) ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
    ),
  ).toEqual([]);
}

/** The page fits its viewport without sideways scrolling. */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const { overflow, offenders } = await page.evaluate(() => {
    const width = window.innerWidth;
    // Name the outermost elements that reach past the edge outside any scroller, so a failure says what to fix.
    const offenders: string[] = [];
    for (const el of document.querySelectorAll('body *')) {
      if (el.getBoundingClientRect().right <= width + 1) continue;
      let clipped = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== 'visible') {
          clipped = true;
          break;
        }
      }
      if (!clipped || ['absolute', 'fixed'].includes(getComputedStyle(el).position))
        offenders.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')}`);
    }
    return { overflow: document.documentElement.scrollWidth - width, offenders: offenders.slice(0, 5) };
  });
  expect(overflow, `wider than the viewport: ${offenders.join(', ')}`).toBeLessThanOrEqual(0);
}
