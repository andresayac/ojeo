import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { errorText, sharing, type CreatedLink, type ShareLink } from '../api';
import { confirmAction, copyText, ErrorText, formatDate, Icon, Notice } from '../ui';
import { relativeTime, t, type MessageKey } from '../i18n';

const EXPIRIES = [7, 30, 90, 0] as const;

/** Sites typed in a box: separated by lines, commas or spaces. */
const sitesIn = (text: string) => text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/**
 * What a site pastes to show a dashboard: the frame, and a few lines that fit
 * the frame to the dashboard's height as it changes. A signed link's address
 * ends with the token the site's server signs for each view.
 */
export function embedCode(url: string, title: string, signed: boolean): string {
  const origin = new URL(url).origin;
  return `<iframe src="${attr(url)}${signed ? '#jwt=TOKEN' : ''}" title="${attr(title)}" style="width:100%;border:0" height="600" loading="lazy"></iframe>
<script>
  addEventListener("message", function (e) {
    if (e.origin !== "${origin}" || !e.data || e.data.type !== "pt-embed-height") return;
    document.querySelectorAll("iframe").forEach(function (f) {
      if (f.contentWindow === e.source) f.style.height = e.data.height + "px";
    });
  });
</script>`;
}

/** How a site's server signs each view, in Node with the jose library: the filters it fixes, and an expiry. */
export function signingExample(url: string, filter: string | undefined): string {
  return `import { SignJWT } from "jose";

const secret = new TextEncoder().encode(process.env.DASHBOARD_EMBED_SECRET);
const token = await new SignJWT({ params: { ${filter ? `${filter}: "…"` : ''} } })
  .setProtectedHeader({ alg: "HS256" })
  .setExpirationTime("10m")
  .sign(secret);
const src = "${url}#jwt=" + token;`;
}

/**
 * Links that open a published dashboard, read-only, for someone outside the
 * team, and that may let other sites show it (embedded). The address of a new
 * link (and a signed link's secret) is shown once; afterwards only its start.
 * It lives in the dashboard's side panel, whose tab names it; the dashboard
 * keeps the new link (created) until it is dismissed, so going to another
 * panel and back does not lose it.
 */
export function SharePanel({
  name,
  title,
  filters,
  published,
  created,
  onCreated,
  onDismiss,
}: {
  name: string;
  /** The dashboard's title: the frame's title in the code for a site. */
  title: string;
  /** Its filters' names: the example of signing fixes the first. */
  filters: string[];
  published: boolean;
  created: CreatedLink | null;
  onCreated: (link: CreatedLink) => void;
  onDismiss: () => void;
}) {
  const [links, setLinks] = useState<ShareLink[] | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [expires, setExpires] = useState<number>(30);
  const [password, setPassword] = useState('');
  // The password is for passing on, so it shows as it is typed; it can be hidden from someone looking.
  const [hidePassword, setHidePassword] = useState(false);
  const [label, setLabel] = useState('');
  const [embed, setEmbed] = useState(false);
  const [sites, setSites] = useState('');
  const [signed, setSigned] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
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

  // A signed link has no password: each view's token lets it in.
  const withPassword = !(embed && signed);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setCopied(null);
    try {
      const r = await sharing.create(name, {
        expires_days: expires,
        ...(password && withPassword ? { password } : {}),
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(embed ? { embed: { sites: sitesIn(sites), signed } } : {}),
      });
      onCreated(r);
      setPassword('');
      setLabel('');
      setSites('');
      setEmbed(false);
      setSigned(false);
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

  /** Copies one of the new link's texts; without a clipboard, the field is selected for the person to copy it. */
  const copy = async (what: string, text: string) => {
    const ok = await copyText(text);
    setCopied(ok ? what : `${what}:manual`);
    if (!ok) document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`.share-created [data-copy="${what}"]`)?.select();
  };
  const copyLabel = (what: string, normal: MessageKey) => (copied === what ? t('share.copied') : copied === `${what}:manual` ? t('copy.manual') : t(normal));

  const isSigned = Boolean(created?.secret);
  const code = created?.embed_url ? embedCode(created.embed_url, title, isSigned) : null;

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
          {code && created.embed_url ? (
            <>
              <label className="field">
                <span>{t('share.embedCode')}</span>
                <textarea data-copy="code" readOnly rows={6} value={code} onFocus={(e) => e.target.select()} />
              </label>
              <span className="muted small">{t('share.embedCodeHint')}</span>
              <div className="row">
                <button type="button" className="btn btn-small btn-primary" onClick={() => void copy('code', code)}>
                  {copyLabel('code', 'share.copyCode')}
                </button>
              </div>
              {created.secret && (
                <>
                  <label className="field">
                    <span>{t('share.secret')}</span>
                    <input data-copy="secret" readOnly value={created.secret} onFocus={(e) => e.target.select()} />
                  </label>
                  <span className="muted small">{t('share.secretHint')}</span>
                  <div className="row">
                    <button type="button" className="btn btn-small" onClick={() => void copy('secret', created.secret!)}>
                      {copyLabel('secret', 'share.copySecret')}
                    </button>
                  </div>
                  <details className="share-sign">
                    <summary>{t('share.signHow')}</summary>
                    <p className="muted small">{t('share.signHowBody')}</p>
                    <pre className="share-code">
                      <code>{signingExample(created.embed_url, filters[0])}</code>
                    </pre>
                  </details>
                </>
              )}
            </>
          ) : (
            <>
              <label className="field">
                <span>{t('share.created')}</span>
                <input data-copy="url" readOnly value={created.url} onFocus={(e) => e.target.select()} />
              </label>
              <div className="row">
                <button type="button" className="btn btn-small btn-primary" onClick={() => void copy('url', created.url)}>
                  {copyLabel('url', 'share.copy')}
                </button>
              </div>
            </>
          )}
          <div className="row">
            <button type="button" className="btn btn-small btn-ghost" onClick={onDismiss}>
              {t('share.createdDone')}
            </button>
          </div>
          <span className="muted small">{t(isSigned ? 'share.onceSigned' : 'share.once')}</span>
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
          {withPassword ? (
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
          ) : (
            <p className="muted small hint">{t('share.signedNoPassword')}</p>
          )}
          <label className="field">
            <span>{t('share.label')}</span>
            <input value={label} maxLength={80} placeholder={t('share.labelHint')} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={embed} onChange={(e) => setEmbed(e.target.checked)} />
            {t('share.embed')}
          </label>
          {embed && (
            <div className="stack-tight share-embed">
              <label className="field">
                <span>{t('share.embedSites')}</span>
                <textarea rows={2} value={sites} spellCheck={false} placeholder="https://intranet.example.com" onChange={(e) => setSites(e.target.value)} />
              </label>
              <span className="muted small hint">{t('share.embedSitesHint')}</span>
              <label className="check">
                <input type="checkbox" checked={signed} onChange={(e) => setSigned(e.target.checked)} />
                {t('share.signed')}
              </label>
              <span className="muted small hint">{t('share.signedHint')}</span>
            </div>
          )}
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
                  {l.signed && <span className="tag">{t('share.signedTag')}</span>}
                </span>
                {l.embed_sites.length > 0 && <span className="muted small">{t('share.embeddedIn', { sites: l.embed_sites.join(', ') })}</span>}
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
