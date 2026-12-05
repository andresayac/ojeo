import { useEffect, useLayoutEffect, useState } from 'react';

export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'theme';
const DARK = '(prefers-color-scheme: dark)';

function readChoice(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

const resolve = (choice: ThemeChoice, systemDark: boolean): 'light' | 'dark' => (choice === 'system' ? (systemDark ? 'dark' : 'light') : choice);

/** A page embedded in another site may be asked for a theme (?theme=light or dark), whatever this browser chose. */
function askedTheme(): 'light' | 'dark' | null {
  if (!location.pathname.startsWith('/embed/')) return null;
  const v = new URLSearchParams(location.search).get('theme');
  return v === 'light' || v === 'dark' ? v : null;
}

/** Puts the theme on the page before anything is drawn, so a dark page never flashes white first. */
export function applyStoredTheme() {
  document.documentElement.dataset['theme'] = askedTheme() ?? resolve(readChoice(), matchMedia(DARK).matches);
}

/** The chosen theme (system, light or dark) and the one actually shown. */
export function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>(readChoice);
  const [systemDark, setSystemDark] = useState(() => matchMedia(DARK).matches);

  useEffect(() => {
    const mq = matchMedia(DARK);
    const update = () => setSystemDark(mq.matches);
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  const [asked] = useState(askedTheme);
  const resolved = asked ?? resolve(choice, systemDark);

  // Before the browser paints the change.
  useLayoutEffect(() => {
    document.documentElement.dataset['theme'] = resolved;
  }, [resolved]);

  const set = (next: ThemeChoice) => {
    setChoice(next);
    try {
      if (next === 'system') localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, next);
    } catch {
      // Storage blocked: the choice lasts for this visit.
    }
  };

  return { choice, resolved, set };
}
