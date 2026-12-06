import { en, type MessageKey } from './locales/en';

/**
 * Interface text. English is the reference catalog; every language has the
 * same keys. Errors from the server come in English with a code, and are
 * shown in the interface language when a translation exists.
 *
 * English is part of the app; every other language is a file of its own,
 * loaded once, when it is chosen: before the first paint for the language the
 * app starts in, before the switch for one picked later.
 */

export type { MessageKey };

/** Languages of the interface, each named in its own language. */
export const LANGUAGES = { en: 'English', es: 'Español' } as const;
export type Language = keyof typeof LANGUAGES;

interface Catalog {
  messages: Record<MessageKey, string>;
  /** Server errors by code; English needs none (the server writes in English). */
  errors?: Record<string, string>;
}

const catalogs: Partial<Record<Language, Catalog>> = { en: { messages: en } };
const loaders: Record<Exclude<Language, 'en'>, () => Promise<Catalog>> = {
  es: () => import('./locales/es').then((m) => ({ messages: m.es, errors: m.errorsEs })),
};
const loading = new Map<Language, Promise<void>>();
const STORAGE_KEY = 'language';
const CHANGE_EVENT = 'app-language';

let current: Language = 'en';

/** Loads a language's text, once; a failed load can be tried again. */
export function loadLanguage(language: Language): Promise<void> {
  if (catalogs[language] || language === 'en') return Promise.resolve();
  let pending = loading.get(language);
  if (!pending) {
    pending = loaders[language]().then(
      (catalog) => {
        catalogs[language] = catalog;
      },
      (err: unknown) => {
        loading.delete(language);
        throw err;
      },
    );
    loading.set(language, pending);
  }
  return pending;
}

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

/** Sets the language of the interface; its text must be loaded already (loadLanguage), else English shows. */
export function setLanguage(language: Language) {
  current = language;
  document.documentElement.lang = language;
}

export function currentLanguage(): Language {
  return current;
}

/**
 * Changes the language once its text is loaded, remembers it in this browser
 * and tells the app to draw again. If the text cannot be loaded (offline), the
 * language stays as it was.
 */
export async function pickLanguage(language: Language): Promise<void> {
  try {
    await loadLanguage(language);
  } catch {
    return;
  }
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

/** Own keys only: a key built from data ("role." + something) must never reach Object.prototype. */
const lookup = (catalog: Record<string, string>, key: string): string | undefined => (Object.hasOwn(catalog, key) ? catalog[key] : undefined);

/** A message in the interface language; the English one if that language lacks it, else the key itself. */
export function t(key: MessageKey, vars: Record<string, string | number> = {}): string {
  const messages = catalogs[current]?.messages;
  return fill((messages && lookup(messages, key)) ?? lookup(en, key) ?? String(key), vars);
}

/** The singular or the plural message for a count, by the language's rules; {n} is the count. */
export function plural(n: number, one: MessageKey, other: MessageKey, vars: Record<string, string | number> = {}): string {
  return t(new Intl.PluralRules(current).select(n) === 'one' ? one : other, { n, ...vars });
}

/** How long a dataset's results are kept, in words: null is the platform's default. */
export function keptFor(seconds: number | null): string {
  if (seconds === null) return t('team.datasets.keep.default');
  if (seconds === 0) return t('team.datasets.keep.none');
  if (seconds < 60) return t('team.datasets.keep.seconds', { n: seconds });
  if (seconds < 3600) return plural(seconds / 60, 'team.datasets.keep.minutes.one', 'team.datasets.keep.minutes.other');
  if (seconds < 86400) return plural(seconds / 3600, 'team.datasets.keep.hours.one', 'team.datasets.keep.hours.other');
  return plural(seconds / 86400, 'team.datasets.keep.days.one', 'team.datasets.keep.days.other');
}

/** A server error in the interface language, when there is a translation for its code. */
export function translateError(message: string, code?: string, params?: Record<string, unknown>): string {
  const catalog = catalogs[current]?.errors;
  const template = code && catalog ? lookup(catalog, code) : undefined;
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
