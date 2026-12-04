import { Component, useCallback, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import type { Delivery } from './api';
import { currentLanguage, LANGUAGES, pickLanguage, t, type Language } from './i18n';

/** Small pieces shared by several pages. */

export function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-small"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? t('connect.copied') : t('connect.copy')}
    </button>
  );
}

/** Loads data once and on demand; keeps the last good value while reloading. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(load, deps);
  const reload = useCallback(async () => {
    try {
      setData(await run());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
    }
  }, [run]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, reload };
}

/** Runs an action, shows its error, and reports when it is busy. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError('');
    try {
      await action();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

export function ErrorText({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p className="form-error" role="alert">
      {children}
    </p>
  );
}

/** An amount in US dollars, in the interface language. */
export function formatUsd(usd: number): string {
  return new Intl.NumberFormat(currentLanguage(), { style: 'currency', currency: 'USD', maximumFractionDigits: usd < 10 ? 2 : 0 }).format(usd);
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleString(currentLanguage(), { dateStyle: 'medium', timeStyle: 'short' });
}

/** Choice of interface language, remembered in this browser. */
export function LanguageSelect({ className }: { className?: string }) {
  return (
    <label className={className ?? 'team-select'}>
      <span className="sr-only">{t('nav.language')}</span>
      <select value={currentLanguage()} onChange={(e) => pickLanguage(e.target.value as Language)}>
        {(Object.keys(LANGUAGES) as Language[]).map((code) => (
          <option key={code} value={code} lang={code}>
            {LANGUAGES[code]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The result of an invitation: sent by email, or a link to pass on. */
export function DeliveryNote({ delivery, onClose }: { delivery: Delivery; onClose: () => void }) {
  return (
    <div className={delivery.sent ? 'notice good' : 'notice'} role="status">
      {delivery.sent ? (
        <p>{t('invite.delivery.sent', { email: delivery.email })}</p>
      ) : (
        <div className="stack">
          <p>{t('invite.delivery.link', { email: delivery.email, date: formatDate(delivery.expires_at) })}</p>
          <div className="code-row">
            <code>{delivery.url}</code>
            <CopyButton text={delivery.url ?? ''} />
          </div>
        </div>
      )}
      <button type="button" className="btn btn-small btn-ghost notice-close" onClick={onClose} aria-label={t('common.dismiss')}>
        ×
      </button>
    </div>
  );
}

/**
 * A page that fails while drawing shows what happened and a way out, instead
 * of leaving the whole app blank. It resets when the person goes to another page.
 */
export class PageErrorBoundary extends Component<{ children: ReactNode; resetKey: string }, { error: Error | null; key: string }> {
  override state: { error: Error | null; key: string } = { error: null, key: this.props.resetKey };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  static getDerivedStateFromProps(props: { resetKey: string }, state: { error: Error | null; key: string }) {
    return props.resetKey !== state.key ? { error: null, key: props.resetKey } : null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[page]', error, info.componentStack);
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <section className="page">
        <div className="empty" role="alert">
          <h2>{t('app.crash.title')}</h2>
          <p className="muted">{t('app.crash.body')}</p>
          <p>
            <button type="button" className="btn btn-primary" onClick={() => location.reload()}>
              {t('app.crash.reload')}
            </button>
          </p>
        </div>
      </section>
    );
  }
}
