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

export function setPreference(pref: ThemePreference): void {
  try {
    if (pref === 'system') localStorage.removeItem(STORE);
    else localStorage.setItem(STORE, pref);
  } catch {
    // Not remembered; applies to this page only.
  }
  apply(pref);
  for (const listener of listeners) listener(pref);
}

export function useTheme(): [ThemePreference, (pref: ThemePreference) => void] {
  const [pref, setPref] = useState<ThemePreference>(readPreference);
  useEffect(() => {
    listeners.add(setPref);
    const query = media();
    const onChange = () => {
      if (readPreference() === 'system') apply('system');
    };
    query.addEventListener('change', onChange);
    return () => {
      listeners.delete(setPref);
      query.removeEventListener('change', onChange);
    };
  }, []);
  const set = useCallback((next: ThemePreference) => {
    setPreference(next);
  }, []);
  return [pref, set];
}
