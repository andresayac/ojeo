import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { Delivery } from './api';
import { t } from './i18n';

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

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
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
