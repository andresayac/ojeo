import { useEffect, useState, type FormEvent } from 'react';
import { sharing, type ShareLink } from '../api';
import { formatDate } from '../ui';
import { relativeTime, t, type MessageKey } from '../i18n';

const EXPIRIES = [7, 30, 90, 0] as const;

/**
 * Links that open a published dashboard, read-only, for someone outside the
 * team. The address of a new link is shown once; afterwards only its start.
 */
export function SharePanel({ name, published, onClose }: { name: string; published: boolean; onClose: () => void }) {
  const [links, setLinks] = useState<ShareLink[] | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [expires, setExpires] = useState<number>(30);
  const [password, setPassword] = useState('');
  const [label, setLabel] = useState('');
  const [created, setCreated] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = () =>
    sharing.links(name).then(
      (r) => {
        setLinks(r.links);
        setEnabled(r.enabled);
      },
      (err: Error) => setError(err.message),
    );

  useEffect(() => {
    if (published) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, published]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const r = await sharing.create(name, { expires_days: expires, ...(password ? { password } : {}), ...(label.trim() ? { label: label.trim() } : {}) });
      setCreated(r.url);
      setPassword('');
      setLabel('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (prefix: string) => {
    if (!confirm(t('share.revokeConfirm'))) return;
    setBusy(true);
    setError('');
    try {
      await sharing.revoke(name, prefix);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="popover share-popover" role="dialog" aria-label={t('share.title')}>
      <div className="row spread">
        <strong>{t('share.title')}</strong>
        <button type="button" className="btn btn-small btn-ghost" onClick={onClose} aria-label={t('chat.close')}>
          ✕
        </button>
      </div>
      <p className="muted small">{t('share.intro')}</p>
      {!published && <p className="notice">{t('share.unpublished')}</p>}
      {published && !enabled && <p className="notice">{t('share.disabled')}</p>}
      {error && <p className="form-error small">{error}</p>}

      {created && (
        <div className="share-created" role="status">
          <label className="field">
            <span>{t('share.created')}</span>
            <input readOnly value={created} onFocus={(e) => e.target.select()} />
          </label>
          <div className="row">
            <button type="button" className="btn btn-small btn-primary" onClick={() => void copy()}>
              {copied ? t('share.copied') : t('share.copy')}
            </button>
            <span className="muted small">{t('share.once')}</span>
          </div>
        </div>
      )}

      {published && enabled && (
        <form className="stack" onSubmit={(e) => void create(e)}>
          <label className="field">
            <span>{t('share.expires')}</span>
            <select value={expires} onChange={(e) => setExpires(Number(e.target.value))}>
              {EXPIRIES.map((d) => (
                <option key={d} value={d}>
                  {d ? t('share.days', { n: d }) : t('share.never')}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{t('share.password')}</span>
            <input type="password" autoComplete="new-password" value={password} minLength={8} placeholder={t('share.passwordHint')} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <label className="field">
            <span>{t('share.label')}</span>
            <input value={label} maxLength={80} placeholder={t('share.labelHint')} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <div className="row">
            <button type="submit" className="btn btn-small btn-primary" disabled={busy}>
              {t('share.create')}
            </button>
          </div>
        </form>
      )}

      {links && links.length > 0 && (
        <ul className="share-links">
          {links.map((l) => (
            <li key={l.prefix} className={l.status === 'active' ? '' : 'inactive'}>
              <div className="stack-tight">
                <span className="row">
                  <code>{l.prefix}…</code>
                  {l.label && <strong>{l.label}</strong>}
                  <span className={`tag${l.status === 'active' ? ' good' : ''}`}>{t(`share.status.${l.status}` as MessageKey)}</span>
                  {l.password && <span className="tag">{t('share.withPassword')}</span>}
                </span>
                <span className="muted small">
                  {t('share.meta', {
                    who: l.created_by ?? '–',
                    when: relativeTime(l.created_at),
                    expires: l.expires_at ? formatDate(l.expires_at) : t('share.never'),
                    uses: l.uses,
                    last: l.last_used_at ? relativeTime(l.last_used_at) : t('share.notYet'),
                  })}
                </span>
              </div>
              {l.status === 'active' && (
                <button type="button" className="btn btn-small btn-ghost danger" onClick={() => void revoke(l.prefix)} disabled={busy}>
                  {t('share.revoke')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
