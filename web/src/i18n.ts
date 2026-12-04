import { en, type MessageKey } from './locales/en';
import { es, errorsEs } from './locales/es';

/**
 * Interface text. English is the reference catalog; every language has the
 * same keys. Errors from the server come in English with a code, and are
 * shown in the interface language when a translation exists.
 */

export type { MessageKey };

/** Languages of the interface, each named in its own language. */
export const LANGUAGES = { en: 'English', es: 'Español' } as const;
export type Language = keyof typeof LANGUAGES;

const catalogs: Record<Language, Record<MessageKey, string>> = { en, es };
const errorCatalogs: Partial<Record<Language, Record<string, string>>> = { es: errorsEs };
const STORAGE_KEY = 'language';
const CHANGE_EVENT = 'app-language';

let current: Language = 'en';

export function toLanguage(value: string | null | undefined): Language | null {
  const code = (value ?? '').split('-')[0]?.toLowerCase() ?? '';
  return code in LANGUAGES ? (code as Language) : null;
}

/** The language this person picked in this browser, if any. */
function savedLanguage(): Language | null {
  try {
    return toLanguage(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * The interface language: the person's choice; else the installation's
 * language (LOCALE); else the browser's; else English.
 */
export function chooseLanguage(installationLocale?: string | null): Language {
  return (
    savedLanguage() ??
    toLanguage(installationLocale) ??
    (navigator.languages ?? []).map(toLanguage).find((l): l is Language => l !== null) ??
    toLanguage(navigator.language) ??
    'en'
  );
}

export function setLanguage(language: Language) {
  current = language;
  document.documentElement.lang = language;
}

export function currentLanguage(): Language {
  return current;
}

/** Changes the language, remembers it in this browser and tells the app to draw again. */
export function pickLanguage(language: Language) {
  try {
    localStorage.setItem(STORAGE_KEY, language);
  } catch {
    // Private browsing: the choice lasts until the page closes.
  }
  setLanguage(language);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function onLanguageChange(callback: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, callback);
  return () => window.removeEventListener(CHANGE_EVENT, callback);
}

function fill(template: string, vars: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_m, name: string) => String(vars[name] ?? `{${name}}`));
}

export function t(key: MessageKey, vars: Record<string, string | number> = {}): string {
  return fill(catalogs[current][key], vars);
}

/** A server error in the interface language, when there is a translation for its code. */
export function translateError(message: string, code?: string, params?: Record<string, unknown>): string {
  const template = code ? errorCatalogs[current]?.[code] : undefined;
  return template ? fill(template, params ?? {}) : message;
}

export function relativeTime(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return t('time.justNow');
  if (minutes < 60) return t('time.minutes', { n: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('time.hours', { n: hours });
  return t('time.days', { n: Math.round(hours / 24) });
}
