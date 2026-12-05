import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { errorText, sharing, type ShareLink } from '../api';
import { confirmAction, copyText, ErrorText, formatDate, Icon, Notice } from '../ui';
import { relativeTime, t, type MessageKey } from '../i18n';

const EXPIRIES = [7, 30, 90, 0] as const;

/**
 * Links that open a published dashboard, read-only, for someone outside the
 * team. The address of a new link is shown once; afterwards only its start.
 * It lives in the dashboard's side panel, whose tab names it; the dashboard
 * keeps the new address (created) until it is dismissed, so going to another
 * panel and back does not lose it.
 */
export function SharePanel({
  name,
  published,
  created,
  onCreated,
  onDismiss,
}: {
  name: string;
  published: boolean;
  created: string | null;
  onCreated: (url: string) => void;
  onDismiss: () => void;
}) {
  const [links, setLinks] = useState<ShareLink[] | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [expires, setExpires] = useState<number>(30);
  const [password, setPassword] = useState('');
  // The password is for passing on, so it shows as it is typed; it can be hidden from someone looking.
  const [hidePassword, setHidePassword] = useState(false);
  const [label, setLabel] = useState('');
  const [copied, setCopied] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(
    () =>
      sharing.links(name).then(
        (r) => {
          setLinks(r.links);
          setEnabled(r.enabled);
        },
        (err: unknown) => setError(errorText(err, t('app.error'))),
      ),
    [name],
  );

  useEffect(() => {
    if (published) void load();
  }, [published, load]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setCopied(null);
    try {
      const r = await sharing.create(name, { expires_days: expires, ...(password ? { password } : {}), ...(label.trim() ? { label: label.trim() } : {}) });
      onCreated(r.url);
      setPassword('');
      setLabel('');
      await load();
    } catch (err) {
      setError(errorText(err, t('app.error')));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (prefix: string) => {
    if (!(await confirmAction(t('share.revokeConfirm'), { danger: true, confirm: t('share.revoke') }))) return;
    setBusy(true);
    setError('');
    try {
      await sharing.revoke(name, prefix);
      await load();
    } catch (err) {
      setError(errorText(err, t('app.error')));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!created) return;
    const ok = await copyText(created);
    setCopied(ok);
    // Without a clipboard, the address is selected for the person to copy it.
    if (!ok) document.querySelector<HTMLInputElement>('.share-created input')?.select();
  };

  return (
    <div className="share-panel">
      <h3 className="subhead">{t('share.title')}</h3>
      <p className="muted small">{t('share.intro')}</p>
      {!published && (
        <Notice live={false}>
          <p>{t('share.unpublished')}</p>
        </Notice>
      )}
      {published && !enabled && (
        <Notice live={false}>
          <p>{t('share.disabled')}</p>
        </Notice>
      )}
      <ErrorText small>{error}</ErrorText>

      {created && (
        <div className="share-created copy-host" role="status">
          <label className="field">
            <span>{t('share.created')}</span>
            <input readOnly value={created} onFocus={(e) => e.target.select()} />
          </label>
          <div className="row">
            <button type="button" className="btn btn-small btn-primary" onClick={() => void copy()}>
              {copied ? t('share.copied') : copied === false ? t('copy.manual') : t('share.copy')}
            </button>
            <button type="button" className="btn btn-small btn-ghost" onClick={onDismiss}>
              {t('share.createdDone')}
            </button>
          </div>
          <span className="muted small">{t('share.once')}</span>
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
          <div className="field">
            <label htmlFor="share-password">{t('share.password')}</label>
            <div className="row nowrap">
              <input
                id="share-password"
                className="grow"
                type={hidePassword ? 'password' : 'text'}
                autoComplete="off"
                spellCheck={false}
                value={password}
                minLength={8}
                placeholder={t('share.passwordHint')}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-icon"
                aria-pressed={hidePassword}
                title={hidePassword ? t('share.passwordShow') : t('share.passwordHide')}
                aria-label={hidePassword ? t('share.passwordShow') : t('share.passwordHide')}
                onClick={() => setHidePassword((v) => !v)}
              >
                <Icon icon={hidePassword ? Eye : EyeOff} />
              </button>
            </div>
          </div>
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
                <button type="button" className="btn btn-small btn-danger" onClick={() => void revoke(l.prefix)} disabled={busy}>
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
