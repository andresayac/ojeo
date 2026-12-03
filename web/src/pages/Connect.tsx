import { useEffect, useState, type FormEvent } from 'react';
import { api, type Me } from '../api';
import { relativeTime, t } from '../i18n';

type TokenRow = { prefix: string; name: string; created_at: string; last_used_at: string | null };

function CopyButton({ text }: { text: string }) {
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

export function Connect({ team }: { team: Me['teams'][number] }) {
  const [name, setName] = useState('Claude Code');
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ token: string; mcp_url: string } | null>(null);
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  const [notice, setNotice] = useState('');

  const load = () => api.tokens().then((r) => setTokens(r.tokens)).catch(() => undefined);
  useEffect(() => {
    void load();
  }, []);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api.createToken(name);
      setCreated({ token: r.token, mcp_url: r.mcp_url });
      await load();
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (prefix: string) => {
    await api.revokeToken(prefix);
    setNotice(t('connect.revoked'));
    await load();
  };

  const command = created
    ? `claude mcp add --transport http dashboards ${created.mcp_url} --header "Authorization: Bearer ${created.token}"`
    : '';

  return (
    <section className="page narrow">
      <div className="page-head">
        <div>
          <h1>{t('connect.title')}</h1>
          <p className="muted">{t('connect.intro')}</p>
        </div>
      </div>

      <ol className="steps">
        <li className="panel">
          <h2>{t('connect.step1', { team: team.name })}</h2>
          {!created ? (
            <form className="row" onSubmit={(e) => void create(e)}>
              <label className="field grow">
                <span>{t('connect.tokenName')}</span>
                <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
              </label>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? t('connect.creating') : t('connect.create')}
              </button>
            </form>
          ) : (
            <div className="stack">
              <div className="code-row">
                <code>{created.token}</code>
                <CopyButton text={created.token} />
              </div>
              <p className="warn-text">{t('connect.copyNow')}</p>
            </div>
          )}
        </li>
        <li className="panel">
          <h2>{t('connect.step2')}</h2>
          {created ? (
            <div className="code-row">
              <code>{command}</code>
              <CopyButton text={command} />
            </div>
          ) : (
            <p className="muted">claude mcp add --transport http dashboards … --header "Authorization: Bearer …"</p>
          )}
        </li>
        <li className="panel">
          <h2>{t('connect.step3')}</h2>
          <p className="muted">{t('connect.example')}</p>
        </li>
      </ol>

      <div className="panel">
        <h2>{t('connect.tokens', { team: team.name })}</h2>
        {notice && <p className="muted" role="status">{notice}</p>}
        {tokens.length === 0 ? (
          <p className="muted">{t('connect.noTokens')}</p>
        ) : (
          <ul className="token-list">
            {tokens.map((tk) => (
              <li key={tk.prefix}>
                <span>
                  <strong>{tk.name}</strong> <span className="muted small">{tk.prefix}…</span>
                </span>
                <span className="muted small">
                  {tk.last_used_at ? t('connect.lastUsed', { when: relativeTime(tk.last_used_at) }) : t('connect.neverUsed')}
                </span>
                <button type="button" className="btn btn-small" onClick={() => void revoke(tk.prefix)}>
                  {t('connect.revoke')}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
