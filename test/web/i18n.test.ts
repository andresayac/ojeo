import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../../web/src/locales/en';
import { es } from '../../web/src/locales/es';

/*
 * Interface text: English is part of the app, Spanish is loaded when chosen;
 * server errors come in English with a code and values, and are shown in the
 * interface language when there is a translation.
 */

type I18n = typeof import('../../web/src/i18n');
let i18n: I18n;

beforeEach(async () => {
  // A fresh module each time: which languages are loaded, and the one on screen, start over.
  vi.resetModules();
  i18n = await import('../../web/src/i18n');
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock('../../web/src/locales/es');
  vi.restoreAllMocks();
});

describe('catalogs', () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  it('have the same keys in every language', () => {
    expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort());
  });

  it('fill the same values in every language', () => {
    const differ = Object.keys(en).filter((key) => placeholders(en[key as keyof typeof en]).join() !== placeholders(es[key as keyof typeof es]).join());
    expect(differ).toEqual([]);
  });

});

describe('t and plural', () => {
  it('fill values into English text, and fall back to the key', () => {
    expect(i18n.t('time.minutes', { n: 5 })).toBe('5 min ago');
    expect(i18n.t('dash.frameError')).toBe('This page could not be drawn: {message}');
    expect(i18n.t('no.such.key' as never)).toBe('no.such.key');
    // A key built from data never reaches what objects inherit.
    expect(i18n.t('constructor' as never)).toBe('constructor');
  });

  it('show English until a chosen language is loaded', async () => {
    i18n.setLanguage('es');
    expect(i18n.currentLanguage()).toBe('es');
    expect(document.documentElement.lang).toBe('es');
    expect(i18n.t('app.error')).toBe(en['app.error']);
    await i18n.loadLanguage('es');
    expect(i18n.t('app.error')).toBe(es['app.error']);
  });

  it('pick the singular or the plural by the language rules', async () => {
    const [one, other] = Object.keys(en).filter((k) => k.endsWith('.one') || k.endsWith('.other')) as (keyof typeof en)[];
    expect(one).toBeDefined();
    expect(i18n.plural(1, one!, other!)).toBe(i18n.t(one!, { n: 1 }));
    expect(i18n.plural(2, one!, other!)).toBe(i18n.t(other!, { n: 2 }));
    expect(i18n.plural(0, one!, other!)).toBe(i18n.t(other!, { n: 0 }));
  });

  it('say how long ago something happened', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
    expect(i18n.relativeTime('2026-12-04T11:59:40Z')).toBe('just now');
    expect(i18n.relativeTime('2026-12-04T11:15:00Z')).toBe('45 min ago');
    expect(i18n.relativeTime('2026-12-04T09:00:00Z')).toBe('3 h ago');
    expect(i18n.relativeTime('2026-12-01T12:00:00Z')).toBe('3 d ago');
  });
});

describe('translateError', () => {
  it('keeps the server English message in English', () => {
    expect(i18n.translateError('Not saved: the draft is at version 5.', 'dashboard.stale', { p2: 5, p3: 4 })).toBe('Not saved: the draft is at version 5.');
  });

  it('translates a known code with its values, once Spanish is loaded', async () => {
    await i18n.loadLanguage('es');
    i18n.setLanguage('es');
    expect(i18n.translateError('Not saved', 'dashboard.stale', { p2: 5, p3: 4 })).toBe(
      'No se ha guardado nada: el borrador ya va por la versión 5, no la 4. Alguien lo guardó después. Vuelve a intentarlo sobre la versión actual.',
    );
    // A value the server did not send stays visible as a gap, rather than "undefined".
    expect(i18n.translateError('Area exists', 'area.exists', { p1: 'Ventas' })).toBe('Ya existe el área «Ventas» en «{p2}».');
    expect(i18n.translateError('Something new', 'brand.new')).toBe('Something new');
    expect(i18n.translateError('No code')).toBe('No code');
    expect(i18n.translateError('Odd code', 'constructor')).toBe('Odd code');
  });
});

describe('choosing the language', () => {
  const languages = (list: string[], language = list[0] ?? '') => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(list);
    vi.spyOn(navigator, 'language', 'get').mockReturnValue(language);
  };

  it('reads language codes, whatever their region or case', () => {
    expect(['es-CO', 'EN', 'en-us', 'fr', '', null, undefined].map((v) => i18n.toLanguage(v))).toEqual(['es', 'en', 'en', null, null, null, null]);
  });

  it('prefers the person choice, then the installation, then the browser, then English', () => {
    languages(['fr-FR', 'es-MX']);
    expect(i18n.chooseLanguage()).toBe('es');
    expect(i18n.chooseLanguage('en-GB')).toBe('en');
    localStorage.setItem('language', 'es');
    expect(i18n.chooseLanguage('en-GB')).toBe('es');
    localStorage.clear();
    languages(['fr-FR'], 'de-DE');
    expect(i18n.chooseLanguage()).toBe('en');
    languages([], 'es-AR');
    expect(i18n.chooseLanguage()).toBe('es');
  });

  it('remembers a language picked, and tells the app to draw again', async () => {
    const changed = vi.fn();
    const stop = i18n.onLanguageChange(changed);
    await i18n.pickLanguage('es');
    expect(localStorage.getItem('language')).toBe('es');
    expect(i18n.currentLanguage()).toBe('es');
    expect(i18n.t('app.error')).toBe(es['app.error']);
    expect(changed).toHaveBeenCalledTimes(1);
    stop();
    await i18n.pickLanguage('en');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('still switches when this browser keeps nothing (private browsing)', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    languages(['es-ES']);
    expect(i18n.chooseLanguage()).toBe('es');
    await i18n.pickLanguage('es');
    expect(i18n.currentLanguage()).toBe('es');
  });

  it('stays in its language when the other cannot be loaded, and tries again next time', async () => {
    let fail = true;
    vi.doMock('../../web/src/locales/es', async (original) => {
      if (fail) throw new Error('offline');
      return original();
    });
    vi.resetModules();
    i18n = await import('../../web/src/i18n');
    await i18n.pickLanguage('es');
    expect(i18n.currentLanguage()).toBe('en');
    expect(localStorage.getItem('language')).toBeNull();
    fail = false;
    vi.resetModules();
    i18n = await import('../../web/src/i18n');
    await i18n.pickLanguage('es');
    expect(i18n.currentLanguage()).toBe('es');
  });
});
