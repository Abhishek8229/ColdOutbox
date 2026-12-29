import { useEffect, useRef } from 'react';

/**
 * One tooltip for the whole app. Any element with `data-tip` shows it: after a
 * short delay on hover, at once on keyboard focus, and instantly (no animation)
 * when moving between neighbours that already showed one. The element keeps its
 * own accessible name (aria-label or text); the tooltip is visual only.
 * Escape, scrolling or leaving hides it. `data-tip-side` picks right (default) or bottom.
 */
const DELAY_MS = 420;
const WARM_MS = 400;

export function TooltipLayer() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tip = ref.current;
    if (!tip) return;
    let timer = 0;
    let current: HTMLElement | null = null;
    let lastHidden = 0;
    const label = tip.querySelector<HTMLElement>('.tooltip__label');
    const sub = tip.querySelector<HTMLElement>('.tooltip__sub');

    const place = (el: HTMLElement) => {
      const rect = el.getBoundingClientRect();
      const side = el.dataset.tipSide ?? 'right';
      const tw = tip.offsetWidth;
      const th = tip.offsetHeight;
      let x: number;
      let y: number;
      if (side === 'bottom') {
        x = Math.min(window.innerWidth - tw - 8, Math.max(8, rect.left + rect.width / 2 - tw / 2));
        y = rect.bottom + 8;
        if (y + th > window.innerHeight - 8) y = rect.top - th - 8;
      } else {
        x = rect.right + 10;
        y = rect.top + rect.height / 2 - th / 2;
        if (x + tw > window.innerWidth - 8) x = rect.left - tw - 10;
      }
      tip.style.transform = '';
      tip.style.left = `${String(Math.round(x))}px`;
      tip.style.top = `${String(Math.round(Math.max(8, y)))}px`;
    };

    const show = (el: HTMLElement, instant: boolean) => {
      current = el;
      if (label) label.textContent = el.dataset.tip ?? '';
      if (sub) {
        sub.textContent = el.dataset.tipSub ?? '';
        sub.hidden = !el.dataset.tipSub;
      }
      if (instant) tip.dataset.instant = '';
      else delete tip.dataset.instant;
      place(el);
      tip.dataset.state = 'open';
    };
    const hide = () => {
      window.clearTimeout(timer);
      if (tip.dataset.state === 'open') lastHidden = Date.now();
      current = null;
      tip.dataset.state = 'closed';
    };
    const target = (event: Event) =>
      event.target instanceof Element ? event.target.closest<HTMLElement>('[data-tip]') : null;

    const onOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const el = target(event);
      if (!el || el === current || !el.dataset.tip) return;
      window.clearTimeout(timer);
      const warm = tip.dataset.state === 'open' || Date.now() - lastHidden < WARM_MS;
      if (warm) show(el, true);
      else
        timer = window.setTimeout(() => {
          show(el, false);
        }, DELAY_MS);
    };
    const onOut = (event: PointerEvent) => {
      const el = target(event);
      if (!el) return;
      const to = event.relatedTarget instanceof Element ? event.relatedTarget.closest('[data-tip]') : null;
      if (to === el) return;
      hide();
    };
    const onFocus = (event: FocusEvent) => {
      const el = target(event);
      if (!el?.dataset.tip) return;
      if (!(event.target instanceof HTMLElement) || !event.target.matches(':focus-visible')) return;
      window.clearTimeout(timer);
      show(el, Date.now() - lastHidden < WARM_MS);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };
    document.addEventListener('pointerover', onOver);
    document.addEventListener('pointerout', onOut);
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', hide);
    document.addEventListener('pointerdown', hide);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', hide, { capture: true, passive: true });
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointerover', onOver);
      document.removeEventListener('pointerout', onOut);
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('pointerdown', hide);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', hide, { capture: true });
    };
  }, []);
  return (
    <div ref={ref} className="tooltip" data-state="closed" aria-hidden="true">
      <span className="tooltip__label" />
      <span className="tooltip__sub" hidden />
    </div>
  );
}
