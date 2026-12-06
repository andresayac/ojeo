import { useState, type FormEvent } from 'react';
import { KeyRound, Network, RefreshCw, Trash2 } from 'lucide-react';
import { admin, type DatabaseAgent } from '../api';
import { relativeTime, t } from '../i18n';
import { confirmAction, CopyButton, ErrorText, Icon, useAction, WarnTag } from '../ui';

/**
 * How to start the agent with a token: by its environment, which no process
 * list shows. The addresses it may reach are the ones it said it allows, or
 * a gap to fill in.
 */
export function agentCommand(token: string, allow: readonly string[] = []): string {
  const reach = allow.length ? allow.join(',') : t('agents.allowPlaceholder');
  return `AGENT_URL=${location.origin} AGENT_TOKEN=${token} AGENT_ALLOW="${reach}" node dist/cli.js agent`;
}

/**
 * The team's database agents (FUE-11): programs the team runs in a network
 * the platform cannot reach, which call out to it for the queries of the
 * connections that go through them. The token is shown once, with how to
 * start the agent.
 */
export function AgentsPanel({ team, agents, reload }: { team: string; agents: DatabaseAgent[]; reload: () => Promise<void> | void }) {
  const action = useAction();
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  const [shown, setShown] = useState<{ name: string; token: string; allow: string[] } | null>(null);

  const add = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      const created = await admin.createAgent(team, name.trim());
      setShown({ name: created.name, token: created.token, allow: [] });
      setName('');
      setAdding(false);
      await reload();
    });
  };
  const rotate = async (a: DatabaseAgent) => {
    if (!(await confirmAction(t('agents.confirmRotate', { name: a.name }), { confirm: t('agents.rotate') }))) return;
    void action.run(async () => {
      const r = await admin.rotateAgentToken(team, a.name);
      setShown({ name: r.name, token: r.token, allow: a.allow });
      await reload();
    });
  };
  const remove = async (a: DatabaseAgent) => {
    if (!(await confirmAction(t('agents.confirmDelete', { name: a.name }), { danger: true, confirm: t('common.delete') }))) return;
    void action.run(async () => {
      await admin.deleteAgent(team, a.name);
      if (shown?.name === a.name) setShown(null);
      await reload();
    });
  };

  return (
    <section className="panel stack" aria-labelledby="agents-title">
      <h2 className="row" id="agents-title">
        <Icon icon={Network} />
        {t('agents.title')}
      </h2>
      <p className="muted">{t('agents.intro')}</p>
      {agents.length > 0 && (
        <ul className="link-list">
          {agents.map((a) => (
            <li key={a.name}>
              <div className="stack-tight grow">
                <span className="row">
                  <strong>{a.name}</strong>
                  {a.online ? <span className="tag good">{t('agents.online')}</span> : <WarnTag>{t('agents.offline')}</WarnTag>}
                </span>
                <span className="muted small">
                  {a.last_seen_at ? t('agents.seen', { when: relativeTime(a.last_seen_at) }) : t('agents.neverSeen')}
                  {a.host ? ` · ${t('agents.on', { host: a.host })}` : ''}
                  {a.version ? ` · ${a.version}` : ''}
                </span>
                {a.allow.length > 0 && <span className="muted small">{t('agents.reaches', { list: a.allow.join(', ') })}</span>}
                <span className="muted small">{a.connections.length ? t('agents.used', { list: a.connections.join(', ') }) : t('agents.unused')}</span>
              </div>
              <button type="button" className="btn btn-small" disabled={action.busy} onClick={() => void rotate(a)}>
                <Icon icon={RefreshCw} />
                {t('agents.rotate')}
              </button>
              <button
                type="button"
                className="btn btn-small btn-ghost"
                disabled={action.busy || a.connections.length > 0}
                title={a.connections.length ? t('agents.inUse') : undefined}
                aria-label={t('agents.deleteNamed', { name: a.name })}
                onClick={() => void remove(a)}
              >
                <Icon icon={Trash2} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {shown && (
        <div className="stack-tight">
          <label className="field">
            <span>{t('agents.token', { name: shown.name })}</span>
            <input readOnly value={shown.token} onFocus={(e) => e.target.select()} aria-describedby="agent-once" />
          </label>
          <div className="row">
            <CopyButton text={shown.token} />
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setShown(null)}>
              {t('share.createdDone')}
            </button>
          </div>
          <span className="muted small" id="agent-once">
            {t('share.once')}
          </span>
          <p className="small">{t('agents.howToRun')}</p>
          <pre className="agent-command">{agentCommand(shown.token, shown.allow)}</pre>
          <p className="muted small">{t('agents.howToRunHint')}</p>
        </div>
      )}
      {adding ? (
        <form className="row" onSubmit={add}>
          <label className="field">
            <span>{t('agents.name')}</span>
            <input required autoFocus pattern="[a-z0-9][a-z0-9_\-]{0,47}" placeholder="office" value={name} onChange={(e) => setName(e.target.value)} aria-describedby="agent-name-hint" />
          </label>
          <button type="submit" className="btn btn-primary field-button" disabled={action.busy}>
            <Icon icon={KeyRound} />
            {t('agents.create')}
          </button>
          <button type="button" className="btn btn-ghost field-button" onClick={() => setAdding(false)}>
            {t('common.cancel')}
          </button>
          <p id="agent-name-hint" className="muted small">
            {t('agents.nameHint')}
          </p>
        </form>
      ) : (
        <div>
          <button type="button" className="btn btn-small" onClick={() => setAdding(true)}>
            {t('agents.add')}
          </button>
        </div>
      )}
      <ErrorText>{action.error}</ErrorText>
    </section>
  );
}
