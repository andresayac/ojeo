import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ApiError, chat, type AiUsage, type ChatChange, type ChatContext, type ChatEvent, type ChatItem } from '../api';
import { currentLanguage, relativeTime, t, translateError, type MessageKey } from '../i18n';
import { navigate } from '../router';
import { formatUsd } from '../ui';

/**
 * The assistant: a conversation next to a dashboard (or on its own page, to
 * start a new one). Changes it saves are drafts; each can be undone here.
 */

type LiveItem =
  | ChatItem
  | { kind: 'notice'; turn: number; code: string; message: string }
  | { kind: 'error'; turn: number; message: string };

export interface ChatPanelProps {
  /** The dashboard on screen; absent when starting a new dashboard. */
  dashboard?: string | undefined;
  /** Where the person is, read when a message is sent. */
  context: () => ChatContext;
  /** A conversation to open (from a link). */
  conversation?: string | null | undefined;
  usage: AiUsage | null;
  /** The assistant saved or undid a draft. */
  onChange?: ((change: ChatChange & { undone?: boolean }) => void) | undefined;
  /** Shows a change of the dashboard on screen. */
  onShow?: ((change: ChatChange) => void) | undefined;
  onClose?: (() => void) | undefined;
}

const TOOL_KEYS = new Set([
  'get_workspace',
  'list_tables',
  'describe_table',
  'run_query',
  'list_datasets',
  'save_dataset',
  'run_dataset',
  'get_dashboard_guide',
  'list_components',
  'list_dashboards',
  'get_dashboard',
  'validate_dashboard',
  'save_dashboard',
  'edit_dashboard_block',
]);

const NOTICES = new Set(['refusal', 'limit', 'max_steps', 'truncated', 'stopped', 'fallback']);

function toolLabel(name: string): string {
  return TOOL_KEYS.has(name) ? t(`chat.tool.${name}` as MessageKey) : name;
}

/** Bold and inline code inside one line of the assistant's text. */
function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={i}>{part.slice(1, -1)}</code>;
    return <Fragment key={i}>{part}</Fragment>;
  });
}

/** The assistant's text: paragraphs and lists, drawn as elements, never as HTML. */
function Prose({ text }: { text: string }) {
  const blocks = text.trim().split(/\n{2,}/);
  return (
    <div className="chat-text">
      {blocks.map((block, i) => {
        const lines = block.split('\n');
        if (lines.every((l) => /^\s*([-*]|\d+[.)])\s+/.test(l))) {
          const ordered = /^\s*\d/.test(lines[0] ?? '');
          const items = lines.map((l, j) => <li key={j}>{inline(l.replace(/^\s*([-*]|\d+[.)])\s+/, ''))}</li>);
          return ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
        }
        return (
          <p key={i}>
            {lines.map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {inline(l.replace(/^#+\s+/, ''))}
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}

function BlockChips({ change }: { change: ChatChange }) {
  const chips = [
    ...change.blocks.added.map((b) => ({ b, kind: 'added', label: t('chat.change.added') })),
    ...change.blocks.changed.map((b) => ({ b, kind: 'changed', label: t('chat.change.changed') })),
    ...change.blocks.removed.map((b) => ({ b, kind: 'removed', label: t('chat.change.removed') })),
  ];
  return (
    <div className="chat-change-blocks">
      {chips.map((c) => (
        <span key={`${c.kind}:${c.b}`} className={`block-chip ${c.kind}`} title={c.label}>
          <span className="sr-only">{c.label}: </span>
          {c.b}
        </span>
      ))}
      {change.blocks.settings && <span className="block-chip">{t('chat.change.settings')}</span>}
    </div>
  );
}

export function ChatPanel(props: ChatPanelProps) {
  const [conversations, setConversations] = useState<{ id: string; title: string; updated_at: string }[]>([]);
  const [conv, setConv] = useState<string | null>(null);
  const [items, setItems] = useState<LiveItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [usage, setUsage] = useState<AiUsage | null>(props.usage);
  const abort = useRef<AbortController | null>(null);
  const turn = useRef(0);
  const newBlock = useRef(true);
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const { onChange } = props;

  const refreshList = useCallback(async () => {
    const r = await chat.list(props.dashboard).catch(() => null);
    if (r) setConversations(r.conversations);
    return r?.conversations ?? [];
  }, [props.dashboard]);

  const open = useCallback(async (id: string) => {
    setConv(id);
    setLoading(true);
    setError('');
    try {
      const c = await chat.get(id);
      setItems(c.items);
      turn.current = c.items.reduce((m, i) => Math.max(m, i.turn), 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
    } finally {
      setLoading(false);
    }
  }, []);

  // The latest conversation about this dashboard opens by default.
  useEffect(() => {
    let live = true;
    void refreshList().then((list) => {
      if (!live) return;
      const first = props.conversation ?? (props.dashboard ? list[0]?.id : undefined);
      if (first) void open(first);
    });
    return () => {
      live = false;
      abort.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.dashboard]);

  useEffect(() => setUsage(props.usage), [props.usage]);

  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items]);

  const startNew = () => {
    if (running) return;
    setConv(null);
    setItems([]);
    setError('');
    turn.current = 0;
    input.current?.focus();
  };

  const onEvent = (e: ChatEvent) => {
    const now = turn.current;
    switch (e.type) {
      case 'turn':
        turn.current = e.turn;
        return;
      case 'block':
        newBlock.current = true;
        return;
      case 'text':
      case 'progress': {
        const kind = e.type;
        const fresh = newBlock.current;
        newBlock.current = false;
        setItems((prev) => {
          const last = prev.at(-1);
          if (!fresh && last && last.kind === kind && last.turn === now) return [...prev.slice(0, -1), { ...last, text: last.text + e.delta }];
          return [...prev, { kind, turn: now, text: e.delta }];
        });
        return;
      }
      case 'tool':
        newBlock.current = true;
        setItems((prev) => [...prev, { kind: 'tool', turn: now, id: e.id, name: e.name, ok: null }]);
        return;
      case 'tool_done':
        setItems((prev) => prev.map((i) => (i.kind === 'tool' && i.id === e.id ? { ...i, ok: e.ok } : i)));
        return;
      case 'change': {
        const { type: _type, ...change } = e;
        newBlock.current = true;
        setItems((prev) => [
          ...prev
            .filter((i) => !(i.kind === 'change' && i.turn === now && i.dashboard === change.dashboard))
            .map((i) => (i.kind === 'change' && i.dashboard === change.dashboard ? { ...i, undoable: false } : i)),
          { kind: 'change', turn: now, ...change, undoable: change.from >= 1, undone: false },
        ]);
        onChange?.(change);
        return;
      }
      case 'usage':
        setUsage((u) => ({ enabled: true, default_limit: u?.default_limit ?? true, used_usd: e.used_usd, limit_usd: e.limit_usd }));
        return;
      case 'notice': {
        const message = NOTICES.has(e.code) ? t(`chat.notice.${e.code}` as MessageKey) : e.message;
        setItems((prev) => [...prev, { kind: 'notice', turn: now, code: e.code, message }]);
        return;
      }
      case 'error':
        setItems((prev) => [...prev, { kind: 'error', turn: now, message: translateError(e.message, e.code) }]);
        return;
      case 'done':
        return;
    }
  };

  const send = async (message: string) => {
    const body = message.trim();
    if (!body || running) return;
    setError('');
    setRunning(true);
    setText('');
    const controller = new AbortController();
    abort.current = controller;
    let id = conv;
    try {
      if (!id) {
        id = (await chat.create(props.dashboard)).id;
        setConv(id);
        // On the assistant's own page, a reload comes back to this conversation.
        if (!props.dashboard) history.replaceState(null, '', `/assistant?chat=${encodeURIComponent(id)}`);
      }
      setItems((prev) => [...prev, { kind: 'user', turn: turn.current + 1, text: body }]);
      newBlock.current = true;
      await chat.send(id, body, { ...props.context(), language: currentLanguage() }, onEvent, controller.signal);
    } catch (err) {
      if (controller.signal.aborted) {
        setItems((prev) => [...prev, { kind: 'notice', turn: turn.current, code: 'stopped', message: t('chat.notice.stopped') }]);
      } else {
        setError(err instanceof ApiError || err instanceof Error ? err.message : t('app.error'));
        if (!id) setText(body);
      }
    } finally {
      setRunning(false);
      abort.current = null;
      void refreshList();
    }
  };

  const undo = async (item: Extract<ChatItem, { kind: 'change' }>) => {
    if (!conv) return;
    setError('');
    try {
      const r = await chat.undo(conv, item.turn, item.dashboard);
      setItems((prev) => prev.map((i) => (i === item ? { ...i, undoable: false, undone: true } : i)));
      onChange?.({ dashboard: item.dashboard, title: item.title, from: item.from, to: r.version, blocks: item.blocks, undone: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(text);
    }
  };

  const overLimit = usage ? usage.used_usd >= usage.limit_usd : false;
  const suggestions: MessageKey[] = props.dashboard
    ? ['chat.suggest.explain', 'chat.suggest.chart', 'chat.suggest.compare']
    : ['chat.suggest.newFunnel', 'chat.suggest.newExplore'];

  return (
    <aside className="chat" aria-label={t('chat.title')}>
      <header className="chat-head">
        <strong>{t('chat.title')}</strong>
        {conversations.length > 0 && (
          <label>
            <span className="sr-only">{t('chat.history')}</span>
            <select
              value={conv ?? ''}
              disabled={running}
              onChange={(e) => (e.target.value ? void open(e.target.value) : startNew())}
            >
              <option value="">{t('chat.new')}</option>
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title} · {relativeTime(c.updated_at)}
                </option>
              ))}
            </select>
          </label>
        )}
        {conv && conversations.length === 0 && (
          <button type="button" className="btn btn-small btn-ghost" onClick={startNew} disabled={running}>
            {t('chat.new')}
          </button>
        )}
        {props.onClose && (
          <button type="button" className="btn btn-small btn-ghost" onClick={props.onClose} aria-label={t('chat.close')}>
            ✕
          </button>
        )}
      </header>

      <div className="chat-log" ref={log} role="log" aria-live="polite" aria-busy={running}>
        {loading && <p className="muted small">{t('app.loading')}</p>}
        {!loading && items.length === 0 && (
          <div className="chat-empty">
            <p>{t(props.dashboard ? 'chat.empty.dashboard' : 'chat.empty.new')}</p>
            <div className="stack">
              {suggestions.map((key) => (
                <button
                  key={key}
                  type="button"
                  className="chip-btn chat-suggest"
                  onClick={() => {
                    setText(t(key));
                    input.current?.focus();
                  }}
                >
                  {t(key)}
                </button>
              ))}
            </div>
            <p className="small">{t('chat.drafts')}</p>
          </div>
        )}
        {items.map((item, i) => {
          switch (item.kind) {
            case 'user':
              return (
                <div key={i} className="chat-user">
                  {item.text}
                </div>
              );
            case 'text':
              return <Prose key={i} text={item.text} />;
            case 'progress':
              return (
                <p key={i} className="chat-progress">
                  {item.text}
                </p>
              );
            case 'tool':
              return (
                <div key={i} className="chat-tool">
                  <span className={`chat-dot ${item.ok === null ? (running ? 'running' : '') : item.ok ? 'ok' : 'bad'}`} aria-hidden="true" />
                  <span>{toolLabel(item.name)}</span>
                  {item.ok === false && <span className="sr-only">{t('chat.tool.failed')}</span>}
                </div>
              );
            case 'change': {
              const here = props.dashboard === item.dashboard;
              return (
                <div key={i} className={`chat-change${item.undone ? ' undone' : ''}`}>
                  <div>
                    <strong>{item.undone ? t('chat.change.undoneTitle', { title: item.title }) : t('chat.change.title', { title: item.title })}</strong>
                    <div className="muted small">
                      {item.from >= 1 ? t('chat.change.versions', { from: item.from, to: item.to }) : t('chat.change.created', { to: item.to })}
                    </div>
                  </div>
                  {!item.undone && <BlockChips change={item} />}
                  {!item.undone && (
                    <div className="row">
                      {here && props.onShow ? (
                        <button type="button" className="btn btn-small" onClick={() => props.onShow?.(item)}>
                          {t('chat.change.show')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-small btn-primary"
                          onClick={() => navigate(`/d/${encodeURIComponent(item.dashboard)}?version=draft${conv ? `&chat=${encodeURIComponent(conv)}` : ''}`)}
                        >
                          {t('chat.change.open')}
                        </button>
                      )}
                      {item.undoable && (
                        <button type="button" className="btn btn-small btn-ghost" onClick={() => void undo(item)} disabled={running}>
                          {t('chat.change.undo')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            }
            case 'notice':
              return (
                <p key={i} className="chat-notice" role="status">
                  {item.message}
                </p>
              );
            case 'error':
              return (
                <p key={i} className="form-error small">
                  {item.message}
                </p>
              );
          }
        })}
        {running && items.at(-1)?.kind === 'user' && <p className="chat-progress">{t('chat.thinking')}</p>}
      </div>

      <form
        className="chat-compose"
        onSubmit={(e) => {
          e.preventDefault();
          void send(text);
        }}
      >
        {error && <p className="form-error small">{error}</p>}
        {overLimit && <p className="chat-notice">{t('chat.notice.limit')}</p>}
        <label className="sr-only" htmlFor="chat-input">
          {t('chat.placeholder')}
        </label>
        <textarea
          id="chat-input"
          ref={input}
          rows={3}
          value={text}
          placeholder={t(props.dashboard ? 'chat.placeholder' : 'chat.placeholderNew')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
          disabled={overLimit}
          maxLength={20000}
        />
        <div className="chat-foot">
          <span className="muted small">{usage && usage.enabled ? t('chat.usage', { used: formatUsd(usage.used_usd), limit: formatUsd(usage.limit_usd) }) : ''}</span>
          {running ? (
            <button type="button" className="btn btn-small" onClick={() => abort.current?.abort()}>
              {t('chat.stop')}
            </button>
          ) : (
            <button type="submit" className="btn btn-small btn-primary" disabled={!text.trim() || overLimit}>
              {t('chat.send')}
            </button>
          )}
        </div>
      </form>
    </aside>
  );
}

/** A page to start a new dashboard by talking with the assistant. */
export function AssistantPage({ conversation }: { conversation: string | null }) {
  const [usage, setUsage] = useState<AiUsage | null>(null);
  useEffect(() => {
    chat.status().then(setUsage, () => setUsage(null));
  }, []);
  if (usage && !usage.enabled) {
    return (
      <div className="empty">
        <h2>{t('chat.off.title')}</h2>
        <p className="muted">{t('chat.off.body')}</p>
      </div>
    );
  }
  return (
    <section className="page chat-page">
      <ChatPanel usage={usage} conversation={conversation} context={() => ({})} />
    </section>
  );
}
