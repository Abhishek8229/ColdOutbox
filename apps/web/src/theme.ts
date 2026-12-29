import { useCallback, useEffect, useState } from 'react';

/**
 * Appearance: light, dark or the device's setting. Kept in localStorage (a display
 * preference only, never anything about the account). public/theme-boot.js applies
 * it before the first paint so the page never flashes the wrong mode.
 */
export type ThemePreference = 'light' | 'dark' | 'system';
const STORE = 'coldoutbox:theme';
const media = () => window.matchMedia('(prefers-color-scheme: dark)');

export function readPreference(): ThemePreference {
  try {
    const value = localStorage.getItem(STORE);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

export function resolved(pref: ThemePreference): 'light' | 'dark' {
  if (pref === 'system') return media().matches ? 'dark' : 'light';
  return pref;
}

function apply(pref: ThemePreference) {
  const mode = resolved(pref);
  document.documentElement.dataset.mode = mode;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', mode);
  // The browser chrome follows the chosen mode, not only the device setting.
  for (const meta of document.querySelectorAll('meta[name="theme-color"]'))
    meta.setAttribute('content', mode === 'dark' ? '#121722' : '#f8fafc');
}

const listeners = new Set<(pref: ThemePreference) => void>();

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => { ready: Promise<void>; finished: Promise<void> };
};

/**
 * Switches the colours with a short transition: where the browser supports view transitions, the new theme
 * spreads as a circle from the control that changed it; elsewhere colours cross-fade for a quarter second.
 * Reduced motion switches at once.
 */
function applyWithTransition(pref: ThemePreference, origin?: { x: number; y: number }) {
  const root = document.documentElement;
  if (resolved(pref) === root.dataset.mode) {
    apply(pref);
    return;
  }
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    apply(pref);
    return;
  }
  const doc = document as ViewTransitionDocument;
  if (typeof doc.startViewTransition === 'function') {
    const x = origin?.x ?? window.innerWidth - 48;
    const y = origin?.y ?? 28;
    const r = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    root.style.setProperty('--theme-x', `${String(Math.round(x))}px`);
    root.style.setProperty('--theme-y', `${String(Math.round(y))}px`);
    root.style.setProperty('--theme-r', `${String(Math.ceil(r))}px`);
    root.dataset.themeSwitch = '';
    const t = doc.startViewTransition(() => {
      apply(pref);
    });
    // The browser skips the animation when the page resizes or another transition starts (for example a phone
    // rotated mid-switch); the theme is already applied then, so that is not an error.
    t.ready.catch(() => undefined);
    void t.finished.finally(() => {
      delete root.dataset.themeSwitch;
    });
    return;
  }
  root.dataset.themeFade = '';
  apply(pref);
  window.setTimeout(() => {
    delete root.dataset.themeFade;
  }, 320);
}

export function setPreference(pref: ThemePreference, origin?: { x: number; y: number }): void {
  try {
    if (pref === 'system') localStorage.removeItem(STORE);
    else localStorage.setItem(STORE, pref);
  } catch {
    // Not remembered; applies to this page only.
  }
  applyWithTransition(pref, origin);
  for (const listener of listeners) listener(pref);
}

export function useTheme(): [ThemePreference, (pref: ThemePreference, origin?: { x: number; y: number }) => void] {
  const [pref, setPref] = useState<ThemePreference>(readPreference);
  useEffect(() => {
    listeners.add(setPref);
    const query = media();
    const onChange = () => {
      if (readPreference() === 'system') applyWithTransition('system');
    };
    query.addEventListener('change', onChange);
    return () => {
      listeners.delete(setPref);
      query.removeEventListener('change', onChange);
    };
  }, []);
  const set = useCallback((next: ThemePreference, origin?: { x: number; y: number }) => {
    setPreference(next, origin);
  }, []);
  return [pref, set];
}
