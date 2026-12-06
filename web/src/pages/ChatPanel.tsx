import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { chat, errorText, type AiUsage, type ChatChange, type ChatContext, type ChatEvent, type ChatItem, type Conversation, type ConversationMode, type SharedInvestigation } from '../api';
import { AnalysisAnswer, appToolOf, EvidenceBody, EvidenceChip, EvidenceDialog } from './AnalysisAnswer';
import { PlanCard, ProposalList } from './PlanCard';
import { ActionCard } from './ActionCard';
import { InvestigationsPanel } from './InvestigationsPanel';
import { currentLanguage, plural, relativeTime, t, translateError, type MessageKey } from '../i18n';
import { CrossPicker } from './CrossPicker';
import { noticeText } from '../notices';
import { Link, useNavigate } from '../router';
import { hueStyle } from '../shell';
import { useTabActive, useTabBusy, useTabTitle } from '../tabs';
import { parseInline, parseMarkdown, webAddress, type MdBlock } from '../markdown';
import { ArrowUp, CalendarClock, Check, ChevronRight, Eye, GitMerge, History, Lock, Plus, ScanSearch, Sparkles, Square, Star, TriangleAlert, Users, X } from 'lucide-react';
import { ErrorText, formatUsd, Icon, Popover } from '../ui';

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
  /** analysis: the page of the analysis assistant; its conversations only. Otherwise new ones can be either. */
  mode?: ConversationMode | undefined;
  /** Number and date format for tables and charts in answers. */
  locale?: string | undefined;
  /** A short name of what is selected in the dashboard: the message will be about it. */
  selection?: string | null | undefined;
  onClearSelection?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
  /** Inside a panel that already names it: no title of its own. */
  embedded?: boolean | undefined;
  /** Opens a piece of evidence somewhere else (a side panel) instead of a dialog. */
  onEvidence?: ((conversation: string, id: string) => void) | undefined;
  /** The page lists the conversations itself. */
  hideHistory?: boolean | undefined;
  /** A conversation was started, or a turn of it ended. */
  onConversation?: ((id: string) => void) | undefined;
  /** A request prepared elsewhere (the studio's palette), put in the box to finish and send; once per seq. */
  draft?: { seq: number; text: string } | null | undefined;
  /** Questions the team's leads offer to start from, shown before anything is asked. */
  references?: { question: string; owner: string }[] | undefined;
  /** A conversation was read: who it belongs to, whether it is shared, its question. */
  onLoaded?: ((conversation: Conversation) => void) | undefined;
}

const NO_REFERENCES: { question: string; owner: string }[] = [];

type ToolItem = Extract<LiveItem, { kind: 'tool' }>;
type ProgressItem = Extract<LiveItem, { kind: 'progress' }>;
/** What the log draws: the steps of a turn together, everything else one by one. */
type Unit = { kind: 'steps'; key: number; entries: (ToolItem | ProgressItem)[] } | { kind: 'item'; key: number; item: LiveItem };

function unitsOf(items: LiveItem[]): Unit[] {
  const units: Unit[] = [];
  items.forEach((item, i) => {
    const last = units.at(-1);
    if (item.kind === 'tool' || item.kind === 'progress') {
      if (last?.kind === 'steps' && last.entries[0]?.turn === item.turn) last.entries.push(item);
      else units.push({ kind: 'steps', key: i, entries: [item] });
    } else units.push({ kind: 'item', key: i, item });
  });
  return units;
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
  'replace_in_dashboard',
  'read_guide',
  'list_dashboard_versions',
  'view_dashboard',
  'propose_component',
  'get_component_guide',
]);

export function toolLabel(name: string): string {
  if (TOOL_KEYS.has(name)) return t(`chat.tool.${name}` as MessageKey);
  // The API's tool search, for the tools of the team's applications.
  if (name.startsWith('tool_search_tool')) return t('chat.tool.search_apps');
  const app = appToolOf(name);
  return app ? t('chat.tool.app', app) : name;
}

/** What the assistant saw when it looked at a dashboard: small pictures, each opening full size in a new tab. */
function Pictures({ conversation, images }: { conversation: string; images: string[] }) {
  return (
    <span className="chat-pictures">
      {images.map((file, i) => {
        const url = chat.pictureUrl(conversation, file);
        const label = t('chat.picture', { n: i + 1, total: images.length });
        return (
          <a key={file} href={url} target="_blank" rel="noopener noreferrer" title={label} aria-label={label}>
            <img src={url} alt="" loading="lazy" />
          </a>
        );
      })}
    </span>
  );
}

function Inline({ text }: { text: string }) {
  return (
    <>
      {parseInline(text).map((span, i) => {
        if (span.kind === 'strong') return <strong key={i}>{span.text}</strong>;
        if (span.kind === 'em') return <em key={i}>{span.text}</em>;
        if (span.kind === 'code') return <code key={i}>{span.text}</code>;
        if (span.kind === 'link') {
          // Only a web page opens, in a new tab; any other address (javascript:, data:…) is just its words.
          const href = webAddress(span.href);
          return href ? (
            <a key={i} href={href} target="_blank" rel="noopener noreferrer">
              {span.text}
            </a>
          ) : (
            <Fragment key={i}>{span.text}</Fragment>
          );
        }
        return <Fragment key={i}>{span.text}</Fragment>;
      })}
    </>
  );
}

function Lines({ text }: { text: string }) {
  return (
    <>
      {text.split('\n').map((line, i) => (
        <Fragment key={i}>
          {i > 0 && <br />}
          <Inline text={line} />
        </Fragment>
      ))}
    </>
  );
}

function Blocks({ blocks }: { blocks: MdBlock[] }) {
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.kind) {
          case 'heading':
            return (
              <p key={i} className="chat-heading">
                <Inline text={b.text} />
              </p>
            );
          case 'paragraph':
            return (
              <p key={i}>
                <Lines text={b.lines.join('\n')} />
              </p>
            );
          case 'list': {
            const items = b.items.map((item, j) => (
              <li key={j}>
                <Lines text={item.text} />
                {item.children.length > 0 && <Blocks blocks={item.children} />}
              </li>
            ));
            return b.ordered ? (
              <ol key={i} start={b.start}>
                {items}
              </ol>
            ) : (
              <ul key={i}>{items}</ul>
            );
          }
          case 'table':
            return (
              <div key={i} className="chat-table-wrap">
                <table className="chat-table">
                  <thead>
                    <tr>
                      {b.head.map((h, j) => (
                        <th key={j} className={b.align[j] === 'right' ? 'num' : undefined} style={{ textAlign: b.align[j] ?? 'left' }}>
                          <Inline text={h} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, r) => (
                      <tr key={r}>
                        {b.head.map((_h, j) => (
                          <td
                            key={j}
                            className={b.align[j] === 'right' ? 'num' : undefined}
                            style={b.align[j] ? { textAlign: b.align[j]! } : undefined}
                          >
                            <Inline text={row[j] ?? ''} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'code':
            return (
              <pre key={i} className="chat-code">
                <code>{b.text}</code>
              </pre>
            );
          case 'quote':
            return (
              <blockquote key={i} className="chat-quote">
                <Blocks blocks={b.blocks} />
              </blockquote>
            );
          case 'rule':
            return <hr key={i} className="chat-rule" />;
        }
      })}
    </>
  );
}

/** The assistant's text, drawn as elements, never as HTML; read again only when the text changes. */
const Prose = memo(function Prose({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <div className="chat-text">
      <Blocks blocks={blocks} />
    </div>
  );
});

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

/** A step's state: a pulse while it runs, a mark once it is done; never colour alone. */
export function StepMark({ ok, running }: { ok: boolean | null; running: boolean }) {
  if (ok === true) return <Icon icon={Check} className="chat-mark ok" />;
  if (ok === false) return <Icon icon={X} className="chat-mark bad" />;
  return <span className={`chat-dot${running ? ' running' : ''}`} aria-hidden="true" />;
}

/** How close to the end of the log (px) still counts as reading the end: new text then keeps it in view. */
const STICK = 48;

interface LogProps {
  items: LiveItem[];
  loading: boolean;
  running: boolean;
  conv: string | null;
  abouts: Record<number, string>;
  analysis: boolean;
  dashboard: string | undefined;
  locale: string | undefined;
  tab: string | undefined;
  suggestions: MessageKey[];
  /** The team's reference questions, offered before anything is asked. */
  references: { question: string; owner: string }[];
  /** Someone else's investigation, shared with the team: read only. */
  readOnly: boolean;
  hasShow: boolean;
  onSuggest: (text: string) => void;
  onEvidence: (id: string) => void;
  onUndo: (item: Extract<ChatItem, { kind: 'change' }>) => void;
  onShow: (change: ChatChange) => void;
  onPinned: (change: ChatChange) => void;
  onOpen: (url: string) => void;
}

/**
 * The conversation so far. Apart from the box where the person types, so typing
 * does not draw the log again; each message draws again only when it changes.
 */
const ChatLog = memo(function ChatLog(props: LogProps) {
  const { items, running, conv, analysis } = props;
  return (
    <>
      {props.loading && <p className="muted small">{t('app.loading')}</p>}
      {!props.loading && items.length === 0 && (
        <div className="chat-empty">
          {analysis && (
            <>
              <span className="chat-empty-ico" style={hueStyle('var(--hue-analysis)')} aria-hidden="true">
                <Icon icon={ScanSearch} />
              </span>
              <h2 className="chat-empty-title">{t('ana.empty.title')}</h2>
            </>
          )}
          <p>{t(analysis ? 'ana.empty' : props.dashboard ? 'chat.empty.dashboard' : 'chat.empty.new')}</p>
          {props.references.length > 0 && (
            <div className="stack-tight chat-references">
              <span className="muted small">{t('ana.references')}</span>
              {props.references.map((r) => (
                <button key={r.question} type="button" className="chat-suggest" onClick={() => props.onSuggest(r.question)}>
                  <Icon icon={Star} />
                  <span>{r.question}</span>
                </button>
              ))}
            </div>
          )}
          <div className="stack">
            {props.suggestions.map((key) => (
              <button key={key} type="button" className="chat-suggest" onClick={() => props.onSuggest(t(key))}>
                <Icon icon={Sparkles} />
                <span>{t(key)}</span>
              </button>
            ))}
          </div>
          <p className="small">{t(analysis ? 'ana.readOnly' : 'chat.drafts')}</p>
        </div>
      )}
      {unitsOf(items).map((unit, u, units) => {
        if (unit.kind === 'steps') {
          const live = running && u === units.length - 1;
          const tools = unit.entries.filter((e): e is ToolItem => e.kind === 'tool');
          const failed = tools.some((e) => e.ok === false);
          const n = tools.length;
          return (
            <details key={unit.key} className="chat-steps" open={live}>
              <summary>
                {live ? <StepMark ok={null} running /> : <StepMark ok={!failed} running={false} />}
                <span>{live ? t('chat.thinking') : n === 0 ? t('chat.steps.notes') : plural(n, 'chat.steps.one', 'chat.steps.other')}</span>
                {!live && failed && <span className="sr-only">{t('chat.tool.failed')}</span>}
              </summary>
              <ol className="chat-step-list">
                {unit.entries.map((e, j) =>
                  e.kind === 'progress' ? (
                    <li key={j} className="chat-progress">
                      {e.text}
                    </li>
                  ) : (
                    <li key={j} className="chat-tool">
                      <StepMark ok={e.ok} running={running && e.ok === null} />
                      <span>{toolLabel(e.name)}</span>
                      {e.evidence && conv && <EvidenceChip id={e.evidence} onOpen={props.onEvidence} />}
                      {e.ok === false && <span className="sr-only">{t('chat.tool.failed')}</span>}
                      {e.images && conv && <Pictures conversation={conv} images={e.images} />}
                    </li>
                  ),
                )}
              </ol>
            </details>
          );
        }
        const { item, key: i } = unit;
        switch (item.kind) {
          case 'user':
            return (
              <div key={i} className="chat-user">
                {props.abouts[item.turn] && <span className="chat-about">{t('chat.about', { what: props.abouts[item.turn]! })}</span>}
                {item.text}
              </div>
            );
          case 'text':
            return <Prose key={i} text={item.text} />;
          case 'file':
            return (
              <div key={i} className="chat-file">
                <span className="tag">{t(`chat.file.${item.file_kind}` as MessageKey)}</span>
                <span>{item.name}</span>
              </div>
            );
          case 'plan':
            return <PlanCard key={i} plan={item.plan} compact />;
          case 'proposals':
            return <ProposalList key={i} proposals={item.proposals} />;
          case 'action':
            return <ActionCard key={`${i}:${item.action.status}`} conversation={conv} action={item.action} readOnly={props.readOnly} />;
          case 'progress':
          case 'tool':
            return null;
          case 'analysis':
            return conv ? (
              <AnalysisAnswer
                key={i}
                answer={item.answer}
                conversation={conv}
                locale={props.locale}
                onEvidence={props.onEvidence}
                dashboard={props.dashboard}
                tab={props.tab}
                onPinned={props.onPinned}
                turn={item.turn}
                rating={item.rating}
                readOnly={props.readOnly}
              />
            ) : null;
          case 'change':
            return <ChangeCard key={i} item={item} here={props.dashboard === item.dashboard && props.hasShow} conv={conv} running={running} onShow={props.onShow} onUndo={props.onUndo} onOpen={props.onOpen} />;
          case 'notice':
            return (
              <p key={i} className="chat-notice" role="status">
                <Icon icon={TriangleAlert} />
                <span>{item.message}</span>
              </p>
            );
          case 'error':
            return (
              <ErrorText key={i} small>
                {item.message}
              </ErrorText>
            );
        }
      })}
      {running && items.at(-1)?.kind === 'user' && <p className="chat-progress">{t('chat.thinking')}</p>}
    </>
  );
});

/** A draft the assistant saved: the blocks it touched, a way to see it and to undo it. */
const ChangeCard = memo(function ChangeCard(props: {
  item: Extract<ChatItem, { kind: 'change' }>;
  here: boolean;
  conv: string | null;
  running: boolean;
  onShow: (change: ChatChange) => void;
  onUndo: (item: Extract<ChatItem, { kind: 'change' }>) => void;
  onOpen: (url: string) => void;
}) {
  const { item, conv } = props;
  return (
    <div className={`chat-change${item.undone ? ' undone' : ''}`}>
      <div>
        <strong>{item.undone ? t('chat.change.undoneTitle', { title: item.title }) : t('chat.change.title', { title: item.title })}</strong>
        <div className="muted small">{item.from >= 1 ? t('chat.change.versions', { from: item.from, to: item.to }) : t('chat.change.created', { to: item.to })}</div>
      </div>
      {!item.undone && <BlockChips change={item} />}
      {!item.undone && (
        <div className="row">
          {props.here ? (
            <button type="button" className="btn btn-small" onClick={() => props.onShow(item)}>
              {t('chat.change.show')}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-small btn-primary"
              onClick={() => props.onOpen(`/d/${encodeURIComponent(item.dashboard)}?version=draft${conv ? `&chat=${encodeURIComponent(conv)}` : ''}`)}
            >
              {t('chat.change.open')}
            </button>
          )}
          {item.undoable && (
            <button type="button" className="btn btn-small btn-ghost" onClick={() => props.onUndo(item)} disabled={props.running}>
              {t('chat.change.undo')}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

export function ChatPanel(props: ChatPanelProps) {
  const navigate = useNavigate();
  const [conversations, setConversations] = useState<{ id: string; title: string; mode: ConversationMode; updated_at: string }[]>([]);
  const [conv, setConv] = useState<string | null>(null);
  /** The open conversation's mode, and the one a new conversation starts in. */
  const [convMode, setConvMode] = useState<ConversationMode>(props.mode ?? 'build');
  const [newMode, setNewMode] = useState<ConversationMode>(props.mode ?? 'build');
  const mode = conv ? convMode : newMode;
  const [evidence, setEvidence] = useState<string | null>(null);
  const [items, setItems] = useState<LiveItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  // The tab shows the assistant at work, and asks to be seen when it ends behind.
  useTabBusy(running);
  // On the assistant's own page, the tab bears the conversation's name (the analysis page names its own).
  useTabTitle(!props.dashboard && props.mode !== 'analysis' ? conversations.find((c) => c.id === conv)?.title : null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  /** Someone else's investigation, shared with the team: who shared it and what it asked. */
  const [shared, setShared] = useState<{ owner: string; question: string } | null>(null);
  const [usage, setUsage] = useState<AiUsage | null>(props.usage);
  const abort = useRef<AbortController | null>(null);
  const turn = useRef(0);
  const newBlock = useRef(true);
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  /**
   * Which load of a conversation is the current one. Opening another conversation, starting a new one
   * or sending a message makes any answer still on its way for an earlier one count for nothing.
   */
  const loadSeq = useRef(0);
  /** The person reads the end of the log: new text keeps it in view. Scrolled up to read, it stays put. */
  const stick = useRef(true);
  // What the page gives changes with every draw of it; the log keeps stable callbacks that call the latest.
  const latest = useRef(props);
  latest.current = props;
  const convRef = useRef(conv);
  convRef.current = conv;

  const refreshList = useCallback(async () => {
    const r = await chat.list(props.dashboard).catch(() => null);
    const list = (r?.conversations ?? []).filter((c) => props.mode !== 'analysis' || c.mode === 'analysis');
    if (r) setConversations(list);
    return list;
  }, [props.dashboard, props.mode]);

  const open = useCallback(async (id: string) => {
    const mine = ++loadSeq.current;
    setConv(id);
    setLoading(true);
    setError('');
    stick.current = true;
    try {
      const c = await chat.get(id);
      if (mine !== loadSeq.current) return;
      setConvMode(c.mode);
      setItems(c.items);
      const asked = c.items.find((i) => i.kind === 'user');
      setShared(c.mine === false ? { owner: c.owner ?? '', question: asked && asked.kind === 'user' ? asked.text : c.title } : null);
      latest.current.onLoaded?.(c);
      turn.current = c.items.reduce((m, i) => Math.max(m, i.turn), 0);
    } catch (err) {
      if (mine === loadSeq.current) setError(errorText(err, t('app.error')));
    } finally {
      if (mine === loadSeq.current) setLoading(false);
    }
  }, []);

  // The latest conversation about this dashboard opens by default, unless the person started something meanwhile.
  useEffect(() => {
    let live = true;
    const at = loadSeq.current;
    void refreshList().then((list) => {
      if (!live || loadSeq.current !== at) return;
      const first = props.conversation ?? (props.dashboard ? list[0]?.id : undefined);
      if (first) void open(first);
    });
    return () => {
      live = false;
      abort.current?.abort();
    };
  }, [props.dashboard, props.conversation, refreshList, open]);

  useEffect(() => setUsage(props.usage), [props.usage]);

  useEffect(() => {
    if (!props.draft) return;
    setText(props.draft.text);
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    // Only a new request (a new seq) fills the box: the analysis page makes its draft object on every draw,
    // and the person may have typed over the text since.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.draft?.seq]);

  // Selecting something is the start of a question about it.
  useEffect(() => {
    if (props.selection) input.current?.focus();
  }, [props.selection]);

  /** What each message of this session was about, by turn. */
  const [abouts, setAbouts] = useState<Record<number, string>>({});

  // Before the browser paints: the end stays in view while the person reads it, not while they read further up.
  useLayoutEffect(() => {
    const el = log.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, loading]);

  const onLogScroll = () => {
    const el = log.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK;
  };

  const startNew = () => {
    if (running) return;
    loadSeq.current++;
    setConv(null);
    setItems([]);
    setShared(null);
    setError('');
    setLoading(false);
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
        // The answer itself is drawn when it arrives, not as a step.
        if (e.name === 'submit_analysis' || e.name === 'submit_plan' || e.name === 'submit_proposals') return;
        setItems((prev) => [...prev, { kind: 'tool', turn: now, id: e.id, name: e.name, ok: null }]);
        return;
      case 'tool_done':
        setItems((prev) =>
          prev.map((i) => (i.kind === 'tool' && i.id === e.id ? { ...i, ok: e.ok, ...(e.evidence ? { evidence: e.evidence } : {}), ...(e.images ? { images: e.images } : {}) } : i)),
        );
        return;
      case 'analysis':
        newBlock.current = true;
        // Rated as soon as it arrives.
        setItems((prev) => [...prev, { kind: 'analysis', turn: now, answer: e.answer, rating: { up: 0, down: 0, mine: null, notes: [] } }]);
        return;
      case 'plan':
        newBlock.current = true;
        setItems((prev) => [...prev, { kind: 'plan', turn: now, plan: e.plan }]);
        return;
      case 'proposals':
        newBlock.current = true;
        setItems((prev) => [...prev, { kind: 'proposals', turn: now, proposals: e.proposals }]);
        return;
      case 'action':
        newBlock.current = true;
        setItems((prev) => [...prev, { kind: 'action', turn: now, id: e.id, action: e.action }]);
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
        latest.current.onChange?.(change);
        return;
      }
      case 'usage':
        setUsage((u) => ({ enabled: true, default_limit: u?.default_limit ?? true, used_usd: e.used_usd, limit_usd: e.limit_usd }));
        return;
      case 'notice': {
        const message = noticeText(e.code, e.message);
        setItems((prev) => [...prev, { kind: 'notice', turn: now, code: e.code, message }]);
        return;
      }
      case 'error':
        setItems((prev) => [...prev, { kind: 'error', turn: now, message: translateError(e.message, e.code, e.params) }]);
        return;
      case 'done':
        return;
    }
  };

  const send = async (message: string) => {
    const body = message.trim();
    // While the conversation loads, a message would be drawn and then lost.
    if (!body || running || loading) return;
    // Whatever was still loading is for an earlier view: this message is what the log shows now.
    loadSeq.current++;
    stick.current = true;
    setError('');
    setRunning(true);
    setText('');
    const controller = new AbortController();
    abort.current = controller;
    let id = conv;
    const bubble: LiveItem = { kind: 'user', turn: turn.current + 1, text: body };
    let heard = false;
    try {
      if (!id) {
        id = (await chat.create(props.dashboard, mode)).id;
        setConvMode(mode);
        setConv(id);
        // On the assistant's own page, a reload comes back to this conversation.
        if (!props.dashboard) navigate(`/${props.mode === 'analysis' ? 'analysis' : 'assistant'}?chat=${encodeURIComponent(id)}`, { silent: true });
      }
      setItems((prev) => [...prev, bubble]);
      const about = props.selection;
      if (about) setAbouts((a) => ({ ...a, [bubble.turn]: about }));
      newBlock.current = true;
      await chat.send(
        id,
        body,
        { ...props.context(), language: currentLanguage() },
        (e) => {
          heard = true;
          onEvent(e);
        },
        controller.signal,
      );
    } catch (err) {
      if (controller.signal.aborted) {
        setItems((prev) => [...prev, { kind: 'notice', turn: turn.current, code: 'stopped', message: t('chat.notice.stopped') }]);
      } else {
        // Nothing came back: the message was not taken. It goes back in the box, to send again.
        if (!heard) {
          setItems((prev) => prev.filter((i) => i !== bubble));
          setText((now) => (now ? now : body));
        }
        setError(errorText(err, t('app.error')));
      }
    } finally {
      setRunning(false);
      abort.current = null;
      void refreshList();
      if (id) props.onConversation?.(id);
    }
  };

  const undo = useCallback(async (item: Extract<ChatItem, { kind: 'change' }>) => {
    const id = convRef.current;
    if (!id) return;
    setError('');
    try {
      const r = await chat.undo(id, item.turn, item.dashboard);
      setItems((prev) => prev.map((i) => (i === item ? { ...i, undoable: false, undone: true } : i)));
      latest.current.onChange?.({ dashboard: item.dashboard, title: item.title, from: item.from, to: r.version, blocks: item.blocks, undone: true });
    } catch (err) {
      setError(errorText(err, t('app.error')));
    }
  }, []);

  const openEvidence = useCallback((id: string) => {
    const c = convRef.current;
    const onEvidence = latest.current.onEvidence;
    if (onEvidence && c) onEvidence(c, id);
    else setEvidence(id);
  }, []);
  const show = useCallback((change: ChatChange) => latest.current.onShow?.(change), []);
  const pinned = useCallback((change: ChatChange) => latest.current.onChange?.(change), []);
  const suggest = useCallback((value: string) => {
    setText(value);
    input.current?.focus();
  }, []);
  const closeEvidence = useCallback(() => setEvidence(null), []);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(text);
    }
  };

  const overLimit = usage ? usage.used_usd >= usage.limit_usd : false;
  const analysis = mode === 'analysis';
  const suggestions = useMemo<MessageKey[]>(
    () =>
      analysis
        ? props.dashboard
          ? ['ana.suggest.why', 'ana.suggest.compare']
          : ['ana.suggest.drop', 'ana.suggest.waste']
        : props.dashboard
          ? ['chat.suggest.explain', 'chat.suggest.chart', 'chat.suggest.compare']
          : ['chat.suggest.newFunnel', 'chat.suggest.newExplore'],
    [analysis, props.dashboard],
  );
  const title = analysis ? t('ana.title') : t('chat.title');
  const tab = props.context().tab;

  return (
    <aside className={`chat${props.embedded ? ' embedded' : ''}`} aria-label={title}>
      <header className="chat-head" hidden={props.hideHistory || (props.embedded && conversations.length === 0 && !conv)}>
        {!props.embedded && <strong>{title}</strong>}
        {conversations.length > 0 && (
          <label>
            <span className="sr-only">{t('chat.history')}</span>
            <select value={conv ?? ''} disabled={running} onChange={(e) => (e.target.value ? void open(e.target.value) : startNew())}>
              <option value="">{t('chat.new')}</option>
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.mode === 'analysis' && props.mode !== 'analysis' ? `${t('ana.prefix')} · ` : ''}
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

      <div className="chat-log" ref={log} role="log" aria-live="polite" aria-busy={running} onScroll={onLogScroll}>
        <ChatLog
          items={items}
          loading={loading}
          running={running}
          conv={conv}
          abouts={abouts}
          analysis={analysis}
          dashboard={props.dashboard}
          locale={props.locale}
          tab={tab}
          suggestions={suggestions}
          references={props.references ?? NO_REFERENCES}
          readOnly={shared !== null}
          hasShow={Boolean(props.onShow)}
          onSuggest={suggest}
          onEvidence={openEvidence}
          onUndo={undo}
          onShow={show}
          onPinned={pinned}
          onOpen={navigate}
        />
      </div>

      {shared ? (
        <div className="chat-compose chat-readonly">
          <p className="small">
            <Icon icon={Users} />
            <span>{t('ana.shared.readOnly', { owner: shared.owner })}</span>
          </p>
          <div>
            <button type="button" className="btn btn-small btn-primary" onClick={() => navigate(`/analysis?q=${encodeURIComponent(shared.question)}`)}>
              {t('ana.shared.askIt')}
            </button>
          </div>
        </div>
      ) : (
      <form
        className="chat-compose"
        onSubmit={(e) => {
          e.preventDefault();
          void send(text);
        }}
      >
        <ErrorText small>{error}</ErrorText>
        {overLimit && (
          <p className="chat-notice">
            <Icon icon={TriangleAlert} />
            <span>{t('chat.notice.limit')}</span>
          </p>
        )}
        {props.selection && (
          <div className="chat-selection">
            <span>{t('chat.about', { what: props.selection })}</span>
            {props.onClearSelection && (
              <button type="button" className="btn btn-small btn-ghost" onClick={props.onClearSelection} aria-label={t('sel.clear')}>
                ✕
              </button>
            )}
          </div>
        )}
        <label className="sr-only" htmlFor="chat-input">
          {t('chat.placeholder')}
        </label>
        <textarea
          id="chat-input"
          ref={input}
          rows={3}
          value={text}
          placeholder={t(props.selection ? 'chat.placeholderSelection' : analysis ? 'ana.placeholder' : props.dashboard ? 'chat.placeholder' : 'chat.placeholderNew')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
          disabled={overLimit}
          maxLength={20000}
        />
        <div className="chat-foot">
          {!conv && !props.mode ? (
            <div className="seg chat-modes" role="radiogroup" aria-label={t('ana.modes')}>
              <button type="button" role="radio" aria-checked={newMode === 'build'} onClick={() => setNewMode('build')}>
                {t('chat.mode.build')}
              </button>
              <button type="button" role="radio" aria-checked={newMode === 'analysis'} onClick={() => setNewMode('analysis')}>
                {t('chat.mode.analysis')}
              </button>
            </div>
          ) : (
            <span className="muted small">{t(analysis ? 'chat.foot.analysis' : 'chat.foot.build')}</span>
          )}
          {running ? (
            <button type="button" className="btn btn-small" onClick={() => abort.current?.abort()}>
              <Icon icon={Square} />
              {t('chat.stop')}
            </button>
          ) : (
            <button type="submit" className="btn btn-small btn-primary" disabled={!text.trim() || overLimit || loading}>
              <Icon icon={ArrowUp} />
              {t('chat.send')}
            </button>
          )}
        </div>
        {usage && usage.enabled && (
          <p className="chat-usage">
            <span>{t('chat.usage', { used: formatUsd(usage.used_usd), limit: formatUsd(usage.limit_usd) })}</span>
            <span className="meter" aria-hidden="true">
              <i style={{ width: `${Math.min(100, (usage.used_usd / Math.max(usage.limit_usd, 0.01)) * 100)}%` }} />
            </span>
          </p>
        )}
      </form>
      )}
      {evidence && conv && <EvidenceDialog conversation={conv} id={evidence} onClose={closeEvidence} />}
    </aside>
  );
}

/**
 * The analysis assistant on its own page: questions about the team's data,
 * read-only, with the queries behind each answer in a panel beside it.
 */
export function AnalysisPage({
  conversation,
  initial,
  locale,
  me,
}: {
  conversation: string | null;
  /** A question written elsewhere (the question box on the home page), put in the box to send. */
  initial?: string | null | undefined;
  locale: string;
  /** The person's email: who a scheduled question goes to, to start with. */
  me: string;
}) {
  const navigate = useNavigate();
  const [usage, setUsage] = useState<AiUsage | null>(null);
  const [list, setList] = useState<{ id: string; title: string; updated_at: string }[]>([]);
  const [current, setCurrent] = useState<string | null>(conversation);
  const [evidence, setEvidence] = useState<{ conversation: string; id: string } | null>(null);
  // The scheduled questions, beside the conversation.
  const [scheduled, setScheduled] = useState(false);
  /** The conversation on screen as last read: whose, shared or not, its question. */
  const [meta, setMeta] = useState<Conversation | null>(null);
  const here = meta && meta.id === current ? meta : null;
  const firstAsked = here?.items.find((i) => i.kind === 'user');
  const asked = firstAsked && firstAsked.kind === 'user' ? firstAsked.text : '';
  /** The investigations shared in the team, reference questions first. */
  const [team, setTeam] = useState<SharedInvestigation[]>([]);
  const loadTeam = useCallback(
    () =>
      chat.shared().then(
        (r) => setTeam(r.investigations),
        () => undefined,
      ),
    [],
  );
  useEffect(() => {
    void loadTeam();
  }, [loadTeam]);
  const [sharing, setSharing] = useState(false);
  /** Shares the investigation on screen with the team, or stops; a lead offers a shared one as a reference question. */
  const toggle = async (what: 'share' | 'reference') => {
    if (!here) return;
    setSharing(true);
    try {
      if (what === 'share') await chat.share(here.id, !here.shared);
      else await chat.reference(here.id, !here.reference);
      setMeta(await chat.get(here.id));
      await loadTeam();
    } finally {
      setSharing(false);
    }
  };
  const references = useMemo(() => team.filter((i) => i.reference).map((i) => ({ question: i.question, owner: i.owner })), [team]);
  const refresh = useCallback(
    () =>
      chat.list().then(
        (r) => setList(r.conversations.filter((c) => c.mode === 'analysis')),
        () => undefined,
      ),
    [],
  );
  useEffect(() => {
    chat.status().then(setUsage, () => setUsage(null));
    void refresh();
  }, [refresh]);
  const active = useTabActive();
  useEffect(() => {
    if (!evidence || !active) return;
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && setEvidence(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [evidence, active]);
  // A conversation of the person's, or one another member shared.
  useTabTitle(list.find((c) => c.id === current)?.title ?? here?.title);
  if (usage && !usage.enabled) {
    return (
      <div className="empty">
        <h2>{t('chat.off.title')}</h2>
        <p className="muted">{t('chat.off.body')}</p>
      </div>
    );
  }
  const title = list.find((c) => c.id === current)?.title ?? here?.title;
  return (
    <div className={`ana-page${evidence || scheduled ? ' has-inspector' : ''}`}>
      <div className="ana-main">
        {/* The page's heading, for those who move by headings: the investigation open, or the page's name. */}
        <h1 className="sr-only">{title ?? t('ana.title')}</h1>
        <header className="dash-top">
          <nav className="crumbs" aria-label={t('dash.crumbs')}>
            <Link href="/analysis">{t('ana.title')}</Link>
            {title && (
              <>
                <Icon icon={ChevronRight} />
                <span aria-current="page" className="ellipsis">
                  {title}
                </span>
              </>
            )}
          </nav>
          <div className="dash-actions">
            <span className="tag">
              <Icon icon={Eye} />
              {t('chat.foot.analysis')}
            </span>
            {here && here.mine === false && (
              <span className="tag">
                <Icon icon={Users} />
                {t('ana.shared.by', { owner: here.owner ?? '' })}
              </span>
            )}
            {here && here.mine !== false && here.mode === 'analysis' && here.sensitive && !here.shared && (
              // It read a sensitive tool of an application: it stays the person's.
              <span className="tag" title={t('ana.sensitive.hint')}>
                <Icon icon={Lock} />
                {t('ana.sensitive')}
              </span>
            )}
            {here && here.mine !== false && here.mode === 'analysis' && here.items.length > 0 && !(here.sensitive && !here.shared) && (
              <button type="button" className="btn" aria-pressed={Boolean(here.shared)} disabled={sharing} onClick={() => void toggle('share')}>
                <Icon icon={Users} />
                <span className="btn-label">{t(here.shared ? 'ana.share.on' : 'ana.share.off')}</span>
              </button>
            )}
            {here?.can_reference && (
              <button type="button" className="btn" aria-pressed={Boolean(here.reference)} disabled={sharing} onClick={() => void toggle('reference')}>
                <Icon icon={Star} />
                <span className="btn-label">{t('ana.reference')}</span>
              </button>
            )}
            {team.length > 0 && (
              <Popover
                panelClass="menu recent-menu"
                label={
                  <>
                    <Icon icon={Users} />
                    <span className="btn-label">{t('ana.team')}</span>
                  </>
                }
              >
                {(close) => (
                  <>
                    <p className="menu-label">{t('ana.team')}</p>
                    {team.slice(0, 20).map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        aria-current={c.id === current ? 'true' : undefined}
                        onClick={() => {
                          close();
                          navigate(`/analysis?chat=${encodeURIComponent(c.id)}`);
                        }}
                      >
                        {c.reference && <Icon icon={Star} />}
                        <span className="ellipsis">{c.title}</span>
                        <span className="menu-hint muted small">
                          {c.owner}
                          {c.up + c.down > 0 && ` · ${t('ana.team.rated', { up: c.up, down: c.down })}`}
                        </span>
                      </button>
                    ))}
                  </>
                )}
              </Popover>
            )}
            {(!here || here.mine !== false) && (
              <CrossPicker
                mine={list}
                team={team.filter((x) => !x.mine).map((x) => ({ id: x.id, title: x.title, owner: x.owner }))}
                crossed={here?.crossed ?? []}
                current={current}
                onCross={async (ids) => {
                  // A new analysis is made for it first, then opened with what it builds on.
                  const id = current ?? (await chat.create(undefined, 'analysis')).id;
                  await chat.cross(id, ids);
                  if (id !== current) navigate(`/analysis?chat=${encodeURIComponent(id)}`);
                  else setMeta(await chat.get(id));
                }}
              />
            )}
            {list.length > 0 && (
              <Popover
                panelClass="menu recent-menu"
                label={
                  <>
                    <Icon icon={History} />
                    <span className="btn-label">{t('ana.recent')}</span>
                  </>
                }
              >
                {(close) => (
                  <>
                    <p className="menu-label">{t('ana.recent')}</p>
                    {list.slice(0, 15).map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        aria-current={c.id === current ? 'true' : undefined}
                        onClick={() => {
                          close();
                          navigate(`/analysis?chat=${encodeURIComponent(c.id)}`);
                        }}
                      >
                        <span className="ellipsis">{c.title}</span>
                        <span className="menu-hint muted small">{relativeTime(c.updated_at)}</span>
                      </button>
                    ))}
                  </>
                )}
              </Popover>
            )}
            <button
              type="button"
              className="btn"
              aria-pressed={scheduled}
              onClick={() => {
                setEvidence(null);
                setScheduled((v) => !v);
              }}
            >
              <Icon icon={CalendarClock} />
              <span className="btn-label">{t('inv.button')}</span>
            </button>
            <Link href="/analysis" className="btn btn-primary">
              <Icon icon={Plus} />
              <span className="btn-label">{t('ana.new')}</span>
            </Link>
          </div>
        </header>
        {here && (here.crossed?.length ?? 0) > 0 && (
          <p className="ana-crossed small">
            <Icon icon={GitMerge} />
            <span>{t('ana.cross.on')}</span>
            {here.crossed!.map((c, i) => (
              <span key={c.id}>
                {i > 0 && ' · '}
                <Link href={`/analysis?chat=${encodeURIComponent(c.id)}`}>{c.title}</Link> <span className="muted">({c.owner})</span>
              </span>
            ))}
          </p>
        )}
        <div className="ana-thread">
          <ChatPanel
            embedded
            hideHistory
            usage={usage}
            conversation={conversation}
            context={() => ({})}
            mode="analysis"
            locale={locale}
            draft={initial && !conversation ? { seq: 1, text: initial } : undefined}
            onEvidence={(c, id) => {
              setScheduled(false);
              setEvidence({ conversation: c, id });
            }}
            onConversation={(id) => {
              setCurrent(id);
              void refresh();
              // A turn started or ended: whether it may be shared, and its question, read again.
              chat.get(id).then(setMeta, () => undefined);
            }}
            references={references}
            onLoaded={setMeta}
          />
        </div>
      </div>
      {scheduled && !evidence && (
        <aside className="inspector" aria-labelledby="inv-title">
          <div className="inspector-head">
            <strong id="inv-title" className="inspector-title">
              {t('inv.title')}
            </strong>
            <button type="button" className="btn btn-icon btn-ghost" onClick={() => setScheduled(false)} aria-label={t('inv.close')} title={t('inv.close')}>
              <Icon icon={X} />
            </button>
          </div>
          <div className="inspector-body">
            <InvestigationsPanel me={me} question={current ? asked : ''} />
          </div>
        </aside>
      )}
      {evidence && (
        <aside className="inspector" aria-labelledby="evidence-title">
          <div className="inspector-head">
            <strong id="evidence-title" className="inspector-title">
              {t('ana.evidence.title', { id: evidence.id })}
            </strong>
            <button type="button" className="btn btn-icon btn-ghost" onClick={() => setEvidence(null)} aria-label={t('ana.evidence.close')} title={t('ana.evidence.close')}>
              <Icon icon={X} />
            </button>
          </div>
          <div className="inspector-body">
            <EvidenceBody conversation={evidence.conversation} id={evidence.id} />
          </div>
        </aside>
      )}
    </div>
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
