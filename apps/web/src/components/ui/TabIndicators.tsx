import { useEffect } from 'react';

/**
 * One sliding underline per tab row. Every `.view-tabs` or `.subtabs` container gets a single indicator
 * that moves to its selected tab (aria-selected, aria-current="page" or aria-pressed="true", or .active),
 * so switching tabs shows where you went instead of swapping two underlines. Pages need no code: the layer
 * watches the document. The first placement never animates; reduced motion turns the glide off in CSS.
 */
const ROWS = '.view-tabs, .subtabs';
const SELECTED = ':is(.tab, .subtab):is([aria-selected="true"], [aria-current="page"], [aria-pressed="true"], .active)';

function place(row: HTMLElement) {
  let bar = row.querySelector<HTMLElement>(':scope > .tab-indicator');
  const tab = row.querySelector<HTMLElement>(SELECTED);
  if (!bar) {
    bar = document.createElement('span');
    bar.className = 'tab-indicator';
    bar.setAttribute('aria-hidden', 'true');
    row.appendChild(bar);
    row.dataset.indicator = '';
  }
  if (!tab || tab.offsetParent === null) {
    bar.dataset.hidden = '';
    return;
  }
  delete bar.dataset.hidden;
  const inset = 8;
  const x = tab.offsetLeft + inset;
  const w = Math.max(8, tab.offsetWidth - inset * 2);
  const key = `${String(x)}:${String(w)}`;
  if (bar.dataset.key === key) return;
  bar.dataset.key = key;
  bar.style.transform = `translateX(${String(x)}px) scaleX(${String(w / 100)})`;
  if (bar.dataset.ready === undefined) {
    const ready = bar;
    requestAnimationFrame(() => {
      ready.dataset.ready = '';
    });
  }
}

export function TabIndicators() {
  useEffect(() => {
    let frame = 0;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        for (const row of document.querySelectorAll<HTMLElement>(ROWS)) place(row);
      });
    };
    const mo = new MutationObserver((records) => {
      // Ignore the layer's own writes.
      if (records.every((r) => r.target instanceof Element && r.target.classList.contains('tab-indicator'))) return;
      sync();
    });
    mo.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-selected', 'aria-current', 'aria-pressed', 'class'],
    });
    const ro = new ResizeObserver(sync);
    ro.observe(document.body);
    window.addEventListener('resize', sync);
    document.fonts.ready.then(sync).catch(() => undefined);
    sync();
    return () => {
      cancelAnimationFrame(frame);
      mo.disconnect();
      ro.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, []);
  return null;
}
