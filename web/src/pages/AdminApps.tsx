import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { admin, api, type AppCall, type AppInput, type AppSignIn, type AppTool, type AppToolChanges, type AppToolClass, type TeamApp } from '../api';
import { currentLanguage, relativeTime, t, type MessageKey } from '../i18n';
import { confirmAction, ErrorText, Icon, Notice, useAction, useLoad, WarnTag } from '../ui';

/**
 * The team's other applications (a CRM, a ticketing tool), through their MCP
 * servers: a lead adds one, decides about each of its tools (read, sensitive,
 * action or blocked) and sets its limits; the assistant uses only the tools
 * enabled, and every call it makes is listed here.
 */

const CLASSES: AppToolClass[] = ['read', 'sensitive', 'action', 'blocked'];

export function Apps({ team, reload }: { team: string; reload: () => Promise<void> | void }) {
  const { data, error, reload: reloadApps } = useLoad(() => admin.apps(team), [team]);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null);
  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data) return <div className="center muted">{t('app.loading')}</div>;
  const refresh = async () => {
    await reloadApps();
    await reload();
  };
  return (
    <>
      <p className="muted">{t('apps.intro')}</p>
      {notice && (
        <Notice tone={notice.warn ? 'warn' : 'good'} onClose={() => setNotice(null)}>
          <p>{notice.text}</p>
        </Notice>
      )}
      {data.apps.length === 0 && !adding && <p className="muted">{t('apps.empty')}</p>}
      {data.apps.map((a) => (
        <AppCard key={a.name} team={team} app={a} reload={refresh} setNotice={setNotice} />
      ))}
      {adding ? (
        <NewApp
          team={team}
          onDone={async (tools, needsAccount) => {
            setAdding(false);
            setNotice({ text: needsAccount ? t('apps.addedNeedsAccount') : t('apps.added', { n: tools }), warn: false });
            await refresh();
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <div>
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
            {t('apps.new')}
          </button>
        </div>
      )}
      <Calls calls={data.calls} />
    </>
  );
}

/** What reading the tools again found, in words. */
function changesText(c: AppToolChanges): { text: string; warn: boolean } {
  if (!c.added.length && !c.changed.length && !c.removed.length) return { text: t('apps.noChanges'), warn: false };
  const parts = [
    c.added.length ? t('apps.changes.added', { tools: c.added.join(', ') }) : '',
    c.changed.length ? t('apps.changes.changed', { tools: c.changed.join(', ') }) : '',
    c.removed.length ? t('apps.changes.removed', { tools: c.removed.join(', ') }) : '',
  ].filter(Boolean);
  return { text: parts.join(' '), warn: c.added.length > 0 || c.changed.length > 0 };
}

/** Which tools the table shows: all, the ones the assistant uses, the ones waiting for a decision, the blocked ones. */
type ToolFilter = 'all' | 'enabled' | 'pending' | 'blocked';
const FILTERS: ToolFilter[] = ['all', 'enabled', 'pending', 'blocked'];
const inFilter = (tool: AppTool, f: ToolFilter) =>
  f === 'all' || (f === 'enabled' ? tool.status === 'enabled' : f === 'blocked' ? tool.status === 'blocked' : tool.status === 'unclassified' || tool.status === 'changed');

function AppCard({ team, app, reload, setNotice }: { team: string; app: TeamApp; reload: () => Promise<void>; setNotice: (n: { text: string; warn: boolean }) => void }) {
  const [editing, setEditing] = useState(false);
  const action = useAction();
  const bulk = useAction();
  const waiting = app.tools.filter((x) => x.status === 'unclassified' || x.status === 'changed').length;
  const [filter, setFilter] = useState<ToolFilter>('all');
  const [selected, setSelected] = useState<string[]>([]);
  const shown = app.tools.filter((x) => inFilter(x, filter));
  const allShown = shown.length > 0 && shown.every((x) => selected.includes(x.name));
  const toggle = (name: string) => setSelected((now) => (now.includes(name) ? now.filter((n) => n !== name) : [...now, name]));
  const decideSelected = (cls: AppToolClass) =>
    void bulk.run(async () => {
      const r = await admin.classifyTools(team, app.name, selected, cls);
      setSelected([]);
      setNotice({ text: t('apps.bulkDone', { n: r.decided, cls: t(`apps.class.${cls}` as MessageKey) }), warn: false });
      await reload();
    });
  return (
    <div className="panel">
      <div className="row spread">
        <div className="stack-tight">
          <h2>
            {app.name} <span className="tag">MCP</span>
          </h2>
          {app.description && <span className="muted">{app.description}</span>}
          <span className="muted small">
            {app.url}
            {app.header_name ? ` · ${t('apps.meta.header', { header: app.header_name })}` : ` · ${t('apps.meta.noHeader')}`}
            {` · ${t('apps.meta.timeout', { s: app.timeout_s })}`}
            {app.sign_in !== 'team' && ` · ${t(app.sign_in === 'person' ? 'apps.meta.person' : 'apps.meta.personOrTeam', { n: app.accounts })}`}
            {app.checked_at ? ` · ${t('apps.meta.checked', { when: relativeTime(app.checked_at) })}` : ''}
          </span>
          {waiting > 0 && <WarnTag>{t('apps.waiting', { n: waiting })}</WarnTag>}
          {app.sign_in !== 'team' && !app.has_secret && app.tools.length === 0 && (
            <span className="row">
              <span className="muted small">{t('apps.readWithAccount')}</span>
              <button
                type="button"
                className="btn btn-small btn-primary"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    location.assign((await api.connectApp(app.name)).url);
                  })
                }
              >
                {t('myApps.connect')}
              </button>
            </span>
          )}
        </div>
        <div className="row">
          <button
            type="button"
            className="btn btn-small"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                const r = await admin.refreshApp(team, app.name);
                setNotice(changesText(r));
                await reload();
              })
            }
          >
            <Icon icon={RefreshCw} />
            {t('apps.refresh')}
          </button>
          <button type="button" className="btn btn-small" onClick={() => setEditing(!editing)} aria-expanded={editing}>
            {t('apps.edit')}
          </button>
          <button
            type="button"
            className="btn btn-small btn-ghost"
            disabled={action.busy}
            onClick={async () => {
              if (!(await confirmAction(t('apps.confirmDelete', { name: app.name }), { danger: true, confirm: t('common.delete') }))) return;
              void action.run(async () => {
                await admin.deleteApp(team, app.name);
                await reload();
              });
            }}
          >
            {t('common.delete')}
          </button>
        </div>
      </div>
      <ErrorText>{action.error}</ErrorText>
      {editing && (
        <EditApp
          team={team}
          app={app}
          onDone={async (changes) => {
            setEditing(false);
            setNotice(changesText(changes));
            await reload();
          }}
          onCancel={() => setEditing(false)}
        />
      )}
      {app.tools.length === 0 ? (
        <p className="muted small">{t('apps.noTools')}</p>
      ) : (
        <>
          <p className="muted small">{t('apps.classes')}</p>
          <div className="row spread app-tools-bar">
            <div className="seg" role="radiogroup" aria-label={t('apps.filter', { name: app.name })}>
              {FILTERS.map((f) => (
                <button
                  key={f}
                  type="button"
                  role="radio"
                  aria-checked={filter === f}
                  onClick={() => {
                    setFilter(f);
                    setSelected([]);
                  }}
                >
                  {t(`apps.filter.${f}` as MessageKey, { n: app.tools.filter((x) => inFilter(x, f)).length })}
                </button>
              ))}
            </div>
            {selected.length > 0 && (
              <div className="row app-bulk" role="group" aria-label={t('apps.bulk', { n: selected.length })}>
                <span className="small">{t('apps.bulk', { n: selected.length })}</span>
                {CLASSES.map((c) => (
                  <button key={c} type="button" className="btn btn-small" disabled={bulk.busy} onClick={() => decideSelected(c)}>
                    {t(`apps.bulk.${c}` as MessageKey)}
                  </button>
                ))}
                <button type="button" className="btn btn-small btn-ghost" onClick={() => setSelected([])}>
                  {t('apps.bulk.clear')}
                </button>
              </div>
            )}
          </div>
          <ErrorText>{bulk.error}</ErrorText>
          {shown.length === 0 ? (
            <p className="muted small">{t('apps.filterEmpty')}</p>
          ) : (
          <div className="table-wrap">
          <table className="admin-table app-tools">
            <caption className="sr-only">{t('apps.toolsOf', { name: app.name })}</caption>
            <thead>
              <tr>
                <th scope="col" className="app-pick">
                  <input
                    type="checkbox"
                    checked={allShown}
                    onChange={() => setSelected(allShown ? [] : shown.map((x) => x.name))}
                    aria-label={t('apps.selectShown', { n: shown.length })}
                  />
                </th>
                <th scope="col">{t('apps.col.tool')}</th>
                <th scope="col">{t('apps.col.decision')}</th>
                <th scope="col">{t('apps.col.limits')}</th>
                <th scope="col">{t('apps.col.day')}</th>
                <th scope="col">
                  <span className="sr-only">{t('apps.col.save')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((tool) => (
                <ToolRow
                  key={`${tool.name}:${tool.status}:${tool.class ?? ''}`}
                  team={team}
                  app={app.name}
                  tool={tool}
                  reload={reload}
                  selected={selected.includes(tool.name)}
                  onSelect={() => toggle(tool.name)}
                />
              ))}
            </tbody>
          </table>
          </div>
          )}
        </>
      )}
    </div>
  );
}

function StatusTag({ tool }: { tool: AppTool }) {
  if (tool.status === 'unclassified') return <WarnTag>{t('apps.status.unclassified')}</WarnTag>;
  if (tool.status === 'changed') return <WarnTag>{t('apps.status.changed')}</WarnTag>;
  if (tool.status === 'enabled') {
    return <span className="tag good">{t(tool.class === 'sensitive' ? 'apps.status.sensitive' : tool.class === 'action' ? 'apps.status.actionEnabled' : 'apps.status.enabled')}</span>;
  }
  return <span className="tag">{t(`apps.status.${tool.status}` as MessageKey)}</span>;
}

function ToolRow(props: { team: string; app: string; tool: AppTool; reload: () => Promise<void>; selected: boolean; onSelect: () => void }) {
  const { team, app, tool, reload } = props;
  const [cls, setCls] = useState<AppToolClass | ''>(tool.class ?? '');
  const [perTurn, setPerTurn] = useState(String(tool.max_per_turn));
  const [perDay, setPerDay] = useState(String(tool.max_per_day));
  const action = useAction();
  const lang = currentLanguage();
  const pending = tool.status === 'unclassified' || tool.status === 'changed';
  const dirty = cls !== (tool.class ?? '') || perTurn !== String(tool.max_per_turn) || perDay !== String(tool.max_per_day);
  return (
    <tr className={props.selected ? 'selected' : undefined}>
      <td className="app-pick">
        <input type="checkbox" checked={props.selected} onChange={props.onSelect} aria-label={t('apps.select', { tool: tool.name })} />
      </td>
      <td className="app-tool">
        <div className="stack-tight">
          <code>{tool.name}</code>
          {tool.title && <strong className="small">{tool.title}</strong>}
          {tool.description && <span className="muted small">{tool.description}</span>}
          <details className="small">
            <summary>{t('apps.input')}</summary>
            <pre>{JSON.stringify(tool.input_schema, null, 2)}</pre>
          </details>
        </div>
      </td>
      <td>
        <div className="stack-tight">
          <StatusTag tool={tool} />
          <label className="field">
            <span className="sr-only">{t('apps.decisionFor', { tool: tool.name })}</span>
            <select value={cls} onChange={(e) => setCls(e.target.value as AppToolClass | '')}>
              {!tool.class && <option value="">{t('apps.choose')}</option>}
              {CLASSES.map((c) => (
                <option key={c} value={c}>
                  {t(`apps.class.${c}` as MessageKey)}
                </option>
              ))}
            </select>
          </label>
          {tool.suggestion && <span className="muted small">{t('apps.suggested', { cls: t(`apps.class.${tool.suggestion}` as MessageKey) })}</span>}
          {tool.approved_by && tool.approved_at && <span className="muted small">{t('apps.decidedBy', { who: tool.approved_by, when: relativeTime(tool.approved_at) })}</span>}
        </div>
      </td>
      <td>
        <div className="app-limits">
          <label className="field small">
            <span>{t('apps.perTurn')}</span>
            <input type="number" min={1} max={50} value={perTurn} onChange={(e) => setPerTurn(e.target.value)} aria-label={t('apps.perTurnFor', { tool: tool.name })} />
          </label>
          <label className="field small">
            <span>{t('apps.perDay')}</span>
            <input type="number" min={1} max={100000} value={perDay} onChange={(e) => setPerDay(e.target.value)} aria-label={t('apps.perDayFor', { tool: tool.name })} />
          </label>
        </div>
      </td>
      <td className="small">
        {t('apps.day', { calls: tool.calls_24h.toLocaleString(lang) })}
        {tool.failed_24h > 0 && (
          <>
            <br />
            <WarnTag>{t('apps.dayFailed', { n: tool.failed_24h.toLocaleString(lang) })}</WarnTag>
          </>
        )}
      </td>
      <td>
        <button
          type="button"
          className={`btn btn-small${pending ? ' btn-primary' : ''}`}
          disabled={action.busy || !cls || (!dirty && !pending)}
          onClick={() =>
            void action.run(async () => {
              await admin.classifyTool(team, app, tool.name, { class: cls as AppToolClass, max_per_turn: Number(perTurn), max_per_day: Number(perDay) });
              await reload();
            })
          }
        >
          {tool.status === 'changed' && !dirty ? t('apps.approveAgain') : t('common.save')}
          <span className="sr-only"> {tool.name}</span>
        </button>
        <ErrorText small>{action.error}</ErrorText>
      </td>
    </tr>
  );
}

function AppFields({ form, set, editing }: { form: Required<Omit<AppInput, 'header_name'>> & { header_name: string }; set: (f: typeof form) => void; editing: boolean }) {
  return (
    <>
      <div className="row">
        {!editing && (
          <label className="field">
            <span>{t('apps.name')}</span>
            <input required pattern="[a-z][a-z0-9_]{0,23}" value={form.name} onChange={(e) => set({ ...form, name: e.target.value })} placeholder="crm" />
          </label>
        )}
        <label className="field grow">
          <span>{t('apps.url')}</span>
          <input required type="url" value={form.url} onChange={(e) => set({ ...form, url: e.target.value })} placeholder="https://crm.example.com/mcp" />
        </label>
      </div>
      <label className="field">
        <span>{t('apps.description')}</span>
        <input value={form.description} maxLength={500} onChange={(e) => set({ ...form, description: e.target.value })} placeholder={t('apps.descriptionHint')} />
      </label>
      <label className="field">
        <span>{t('apps.signIn')}</span>
        <select value={form.sign_in} onChange={(e) => set({ ...form, sign_in: e.target.value as AppSignIn })}>
          <option value="team">{t('apps.signIn.team')}</option>
          <option value="person">{t('apps.signIn.person')}</option>
          <option value="person_or_team">{t('apps.signIn.personOrTeam')}</option>
        </select>
      </label>
      {form.sign_in !== 'team' && <p className="muted small">{t(form.sign_in === 'person' ? 'apps.signIn.personHint' : 'apps.signIn.personOrTeamHint')}</p>}
      <div className="row">
        <label className="field">
          <span>{t('apps.header')}</span>
          <input value={form.header_name} onChange={(e) => set({ ...form, header_name: e.target.value })} placeholder="X-API-Key" />
        </label>
        <label className="field grow">
          <span>{t('apps.secret')}</span>
          <input
            type="password"
            autoComplete="new-password"
            value={form.secret}
            onChange={(e) => set({ ...form, secret: e.target.value })}
            placeholder={editing ? t('apps.secretKept') : 'Bearer …'}
          />
        </label>
        <label className="field">
          <span>{t('apps.timeout')}</span>
          <input type="number" min={1} max={120} value={form.timeout_s} onChange={(e) => set({ ...form, timeout_s: Number(e.target.value) })} />
        </label>
      </div>
      <p className="muted small">{t('apps.keyHint')}</p>
    </>
  );
}

function NewApp({ team, onDone, onCancel }: { team: string; onDone: (tools: number, needsAccount: boolean) => Promise<void>; onCancel: () => void }) {
  const [form, setForm] = useState({ name: '', url: '', description: '', header_name: '', secret: '', timeout_s: 30, sign_in: 'team' as AppSignIn });
  const action = useAction();
  return (
    <form
      className="panel stack"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const r = await admin.createApp(team, { ...form, ...(form.header_name.trim() ? {} : { header_name: '', secret: '' }) });
          await onDone(r.tools, Boolean(r.needs_account));
        });
      }}
    >
      <h2>{t('apps.new')}</h2>
      <AppFields form={form} set={setForm} editing={false} />
      <ErrorText>{action.error}</ErrorText>
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={action.busy}>
          {action.busy ? t('apps.connecting') : t('apps.connect')}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}

function EditApp({ team, app, onDone, onCancel }: { team: string; app: TeamApp; onDone: (c: AppToolChanges) => Promise<void>; onCancel: () => void }) {
  const [form, setForm] = useState({ name: app.name, url: app.url, description: app.description, header_name: app.header_name ?? '', secret: '', timeout_s: app.timeout_s, sign_in: app.sign_in });
  const action = useAction();
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const header = form.header_name.trim();
          const r = await admin.updateApp(team, app.name, {
            url: form.url,
            description: form.description,
            timeout_s: form.timeout_s,
            sign_in: form.sign_in,
            header_name: header ? header : null,
            ...(header && form.secret ? { secret: form.secret } : {}),
          });
          await onDone(r);
        });
      }}
    >
      <AppFields form={form} set={setForm} editing />
      <ErrorText>{action.error}</ErrorText>
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={action.busy}>
          {action.busy ? t('apps.connecting') : t('common.save')}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}

function Calls({ calls }: { calls: AppCall[] }) {
  const lang = currentLanguage();
  return (
    <div className="panel">
      <h2>{t('apps.calls')}</h2>
      {calls.length === 0 ? (
        <p className="muted small">{t('apps.callsNone')}</p>
      ) : (
        <div className="table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th scope="col">{t('apps.calls.when')}</th>
                <th scope="col">{t('apps.calls.tool')}</th>
                <th scope="col">{t('apps.calls.who')}</th>
                <th scope="col">{t('apps.calls.outcome')}</th>
                <th scope="col">{t('apps.calls.args')}</th>
              </tr>
            </thead>
            <tbody>
              {calls.map((c, i) => (
                <tr key={i}>
                  <td className="small">{relativeTime(c.at)}</td>
                  <td>
                    <code>
                      {c.app} · {c.tool}
                    </code>{' '}
                    <span className="tag">{t(`apps.source.${c.source ?? 'assistant'}` as MessageKey)}</span>
                  </td>
                  <td className="small">{c.by ?? '—'}</td>
                  <td className="small">
                    {c.outcome === 'ok' ? <span className="tag good">{t('apps.outcome.ok')}</span> : <WarnTag>{t(`apps.outcome.${c.outcome}` as MessageKey)}</WarnTag>}{' '}
                    <span className="muted">
                      {t('apps.calls.ms', { ms: c.duration_ms.toLocaleString(lang) })}
                      {c.bytes > 0 ? ` · ${t('apps.calls.kb', { kb: (c.bytes / 1024).toLocaleString(lang, { maximumFractionDigits: 1 }) })}` : ''}
                    </span>
                    {c.error && <div className="muted small app-call-error">{c.error}</div>}
                  </td>
                  <td className="small">{c.args === null ? <span className="muted">{t('apps.calls.argsHidden')}</span> : <code>{JSON.stringify(c.args)}</code>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
