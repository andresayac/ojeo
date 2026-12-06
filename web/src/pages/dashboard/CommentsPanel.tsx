import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Check, MessageSquarePlus, RotateCcw } from 'lucide-react';
import { api, errorText, type CommentInput, type CommentPerson, type CommentThread, type DashboardComment } from '../../api';
import { relativeTime, t } from '../../i18n';
import { confirmAction, ErrorText, Icon } from '../../ui';

/**
 * Comments on the blocks of a dashboard (CRE-15): threads grouped by the
 * block they are on, in the order of the page, open or resolved. Anyone who
 * sees the dashboard writes one, replies, and mentions others who see it with
 * @; they get an email. Comments never change the dashboard.
 */

type Filter = 'open' | 'resolved';

/** A comment's text with the people it mentions marked. */
function Body({ comment }: { comment: DashboardComment }) {
  if (comment.body === null) return <p className="comment-body muted">{t('cm.deleted')}</p>;
  const names = comment.mentions.map((m) => `@${m.name}`).sort((a, b) => b.length - a.length);
  if (!names.length) return <p className="comment-body">{comment.body}</p>;
  const pattern = new RegExp(`(${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');
  return (
    <p className="comment-body">
      {comment.body.split(pattern).map((part, i) =>
        names.includes(part) ? (
          <span key={i} className="mention">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </p>
  );
}

/**
 * Where a comment is written: a text with @ suggestions of the people who
 * see the dashboard. Up and down choose a suggestion, Enter or Tab takes it,
 * Escape closes them; Ctrl+Enter sends.
 */
export function CommentBox(props: {
  people: CommentPerson[];
  label: string;
  submitLabel: string;
  initial?: CommentInput | undefined;
  autoFocus?: boolean;
  onSubmit: (input: CommentInput) => Promise<void>;
  onCancel?: () => void;
}) {
  const [text, setText] = useState(props.initial?.body ?? '');
  const [chosen, setChosen] = useState<Map<string, string>>(
    () => new Map((props.initial?.mentions ?? []).flatMap((id) => props.people.filter((p) => p.id === id).map((p) => [p.id, p.name] as const))),
  );
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const area = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  // Where the caret goes after a mention is put in: right after the text is drawn, before any other key.
  const [caret, setCaret] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (caret === null || !area.current) return;
    area.current.focus();
    area.current.setSelectionRange(caret, caret);
    setCaret(null);
  }, [caret]);
  /** The people whose name matches what follows an @ just before the caret. */
  const matching = (q: string | null) => (q === null ? [] : props.people.filter((p) => !p.me && p.name.toLowerCase().includes(q.toLowerCase())).slice(0, 6));
  const queryAt = (value: string, caret: number) => /(?:^|\s)@([^\s@]{0,30})$/.exec(value.slice(0, caret))?.[1] ?? null;
  const suggestions = useMemo(() => matching(query), [query, props.people]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = suggestions.length > 0;

  const look = (value: string, caret: number) => {
    setQuery(queryAt(value, caret));
    setActive(0);
  };
  const take = (p: CommentPerson) => {
    const el = area.current;
    // What the text area holds now: a key may come before the last letter typed was drawn.
    const value = el?.value ?? text;
    const caret = el?.selectionStart ?? value.length;
    const before = value.slice(0, caret).replace(/@([^\s@]{0,30})$/, `@${p.name} `);
    const next = before + value.slice(caret);
    setText(next);
    setChosen((now) => new Map(now).set(p.id, p.name));
    setQuery(null);
    setCaret(before.length);
  };
  const send = () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    setError('');
    const mentions = [...chosen].filter(([, name]) => body.includes(`@${name}`)).map(([id]) => id);
    props.onSubmit({ body, mentions }).then(
      () => {
        setBusy(false);
        setText('');
        setChosen(new Map());
      },
      (err: unknown) => {
        setBusy(false);
        setError(errorText(err, t('app.error')));
      },
    );
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // The suggestions for the text as it is now, not as last drawn.
    const now = matching(queryAt(e.currentTarget.value, e.currentTarget.selectionStart));
    if (now.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : now.length - 1)) % now.length);
    } else if (now.length && (e.key === 'Enter' || e.key === 'Tab')) {
      e.preventDefault();
      take(now[active] ?? now[0]!);
    } else if (open && e.key === 'Escape') {
      e.preventDefault();
      setQuery(null);
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="comment-box">
      <div className="comment-input">
        <textarea
          ref={area}
          rows={3}
          value={text}
          maxLength={2000}
          aria-label={props.label}
          placeholder={t('cm.placeholder')}
          autoFocus={props.autoFocus}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          {...(open ? { 'aria-activedescendant': `${listId}-${active}` } : {})}
          onChange={(e) => {
            setText(e.target.value);
            look(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={keys}
          onBlur={() => setTimeout(() => setQuery(null), 150)}
        />
        <ul id={listId} role="listbox" className="menu mention-menu" aria-label={t('cm.mention')} hidden={!open}>
          {suggestions.map((p, i) => (
            <li
              key={p.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'active' : undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                take(p);
              }}
            >
              {p.name}
            </li>
          ))}
        </ul>
      </div>
      <ErrorText small>{error}</ErrorText>
      <div className="row">
        <button type="button" className="btn btn-small btn-primary" disabled={busy || !text.trim()} onClick={send}>
          {props.submitLabel}
        </button>
        {props.onCancel && (
          <button type="button" className="btn btn-small btn-ghost" onClick={props.onCancel}>
            {t('common.cancel')}
          </button>
        )}
        <span className="muted small">{t('cm.hint')}</span>
      </div>
    </div>
  );
}

function Thread(props: {
  name: string;
  thread: CommentThread;
  people: CommentPerson[];
  canModerate: boolean;
  readOnly: boolean;
  focused: boolean;
  onChanged: (thread: CommentThread | null, id: string) => void;
}) {
  const { thread } = props;
  const [replying, setReplying] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const run = (work: () => Promise<{ thread: CommentThread | null }>) =>
    work().then(
      (r) => props.onChanged(r.thread, thread.id),
      (err: unknown) => setError(errorText(err, t('app.error'))),
    );
  return (
    <article id={`thread-${thread.id}`} className={`comment-thread${props.focused ? ' focused' : ''}${thread.resolved ? ' resolved' : ''}`} aria-label={t('cm.thread', { who: thread.comments[0]?.author ?? '—' })}>
      {thread.comments.map((c) =>
        editing === c.id ? (
          <CommentBox
            key={c.id}
            people={props.people}
            label={t('cm.edit')}
            submitLabel={t('common.save')}
            initial={{ body: c.body ?? '', mentions: c.mentions.map((m) => m.id) }}
            autoFocus
            onSubmit={async (input) => {
              await run(() => api.editComment(props.name, c.id, input));
              setEditing(null);
            }}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <div key={c.id} className="comment">
            <div className="comment-meta small">
              <strong>{c.author ?? t('cm.someone')}</strong>
              <span className="muted">
                {relativeTime(c.created_at)}
                {c.edited_at ? ` · ${t('cm.edited')}` : ''}
              </span>
            </div>
            <Body comment={c} />
            {c.body !== null && !props.readOnly && (c.mine || props.canModerate) && (
              <div className="row comment-actions">
                {c.mine && (
                  <button type="button" className="btn btn-small btn-ghost" onClick={() => setEditing(c.id)}>
                    {t('cm.edit')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  onClick={async () => {
                    if (!(await confirmAction(t(c.mine ? 'cm.confirmDelete' : 'cm.confirmDeleteOther', { who: c.author ?? '' }), { danger: true, confirm: t('common.delete') }))) return;
                    void run(() => api.deleteComment(props.name, c.id));
                  }}
                >
                  {t('common.delete')}
                </button>
              </div>
            )}
          </div>
        ),
      )}
      {thread.resolved && <p className="muted small">{t('cm.resolvedBy', { who: thread.resolved_by ?? '—', when: thread.resolved_at ? relativeTime(thread.resolved_at) : '' })}</p>}
      <ErrorText small>{error}</ErrorText>
      {!props.readOnly && (
        <>
          {replying ? (
            <CommentBox
              people={props.people}
              label={t('cm.reply')}
              submitLabel={t('cm.send')}
              autoFocus
              onSubmit={async (input) => {
                await run(() => api.replyComment(props.name, thread.id, input));
                setReplying(false);
              }}
              onCancel={() => setReplying(false)}
            />
          ) : (
            <div className="row">
              <button type="button" className="btn btn-small" onClick={() => setReplying(true)}>
                {t('cm.reply')}
              </button>
              {thread.can_resolve && (
                <button type="button" className="btn btn-small btn-ghost" onClick={() => void run(() => api.resolveComment(props.name, thread.id, !thread.resolved))}>
                  <Icon icon={thread.resolved ? RotateCcw : Check} />
                  {t(thread.resolved ? 'cm.reopen' : 'cm.resolve')}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </article>
  );
}

export function CommentsPanel(props: {
  name: string;
  /** The blocks of the page, in order, to group the threads and to choose one. */
  blocks: { name: string; label: string }[];
  /** A block to start a comment on (from a selection). */
  startOn: string | null;
  onStarted: () => void;
  /** A thread to show (from an email's link). */
  focus: string | null;
  onOpenCount: (n: number) => void;
  /** An archived dashboard: comments are read, not written. */
  readOnly: boolean;
}) {
  const [data, setData] = useState<{ threads: CommentThread[]; can_moderate: boolean; people: CommentPerson[] } | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Filter>('open');
  const [composing, setComposing] = useState<string | null>(null);
  const onCount = useRef(props.onOpenCount);
  onCount.current = props.onOpenCount;

  useEffect(() => {
    let live = true;
    api.comments(props.name).then(
      (d) => {
        if (!live) return;
        setData(d);
        const focused = props.focus ? d.threads.find((th) => th.id === props.focus) : undefined;
        if (focused?.resolved) setFilter('resolved');
      },
      (err: unknown) => live && setError(errorText(err, t('app.error'))),
    );
    return () => {
      live = false;
    };
  }, [props.name, props.focus]);

  useEffect(() => {
    if (data) onCount.current(data.threads.filter((th) => !th.resolved).length);
  }, [data]);

  // A selection asks to comment on its block.
  const started = useRef(props.onStarted);
  started.current = props.onStarted;
  useEffect(() => {
    if (props.startOn) {
      setComposing(props.startOn);
      setFilter('open');
      started.current();
    }
  }, [props.startOn]);

  useEffect(() => {
    if (data && props.focus) document.getElementById(`thread-${props.focus}`)?.scrollIntoView?.({ block: 'center' });
  }, [data, props.focus]);

  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data) return <p className="muted">{t('app.loading')}</p>;

  const changed = (thread: CommentThread | null, id: string) =>
    setData((now) => (now ? { ...now, threads: thread ? now.threads.map((th) => (th.id === id ? thread : th)) : now.threads.filter((th) => th.id !== id) } : now));
  const shown = data.threads.filter((th) => th.resolved === (filter === 'resolved'));
  const known = new Set(props.blocks.map((b) => b.name));
  const groups = [
    ...props.blocks.map((b) => ({ key: b.name, label: b.label, threads: shown.filter((th) => th.block === b.name) })),
    // Blocks no longer in the version on screen keep their threads.
    { key: '', label: t('cm.otherBlocks'), threads: shown.filter((th) => !known.has(th.block)) },
  ].filter((g) => g.threads.length);
  const count = (f: Filter) => data.threads.filter((th) => th.resolved === (f === 'resolved')).length;
  const blockName = composing ?? props.blocks[0]?.name ?? '';

  return (
    <div className="stack comments-panel">
      <div className="row spread">
        <div className="seg" role="radiogroup" aria-label={t('cm.filter')}>
          {(['open', 'resolved'] as const).map((f) => (
            <button key={f} type="button" role="radio" aria-checked={filter === f} onClick={() => setFilter(f)}>
              {t(f === 'open' ? 'cm.open' : 'cm.resolved', { n: count(f) })}
            </button>
          ))}
        </div>
        {!props.readOnly && composing === null && props.blocks.length > 0 && (
          <button type="button" className="btn btn-small" onClick={() => setComposing(props.blocks[0]!.name)}>
            <Icon icon={MessageSquarePlus} />
            {t('cm.new')}
          </button>
        )}
      </div>
      {composing !== null && (
        <div className="panel comment-new">
          <label className="field">
            <span>{t('cm.on')}</span>
            <select value={blockName} onChange={(e) => setComposing(e.target.value)}>
              {props.blocks.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.label}
                </option>
              ))}
            </select>
          </label>
          <CommentBox
            people={data.people}
            label={t('cm.new')}
            submitLabel={t('cm.send')}
            autoFocus
            onSubmit={async (input) => {
              const r = await api.startComment(props.name, blockName, input);
              setData((now) => (now ? { ...now, threads: [...now.threads, r.thread] } : now));
              setComposing(null);
            }}
            onCancel={() => setComposing(null)}
          />
        </div>
      )}
      {groups.length === 0 && composing === null && <p className="muted small">{t(filter === 'open' ? 'cm.noneOpen' : 'cm.noneResolved')}</p>}
      {groups.map((g) => (
        <section key={g.key || 'other'} className="comment-group" aria-label={g.label}>
          <h3 className="comment-block">{g.label}</h3>
          {g.threads.map((th) => (
            <Thread
              key={th.id}
              name={props.name}
              thread={th}
              people={data.people}
              canModerate={data.can_moderate}
              readOnly={props.readOnly}
              focused={th.id === props.focus}
              onChanged={changed}
            />
          ))}
        </section>
      ))}
    </div>
  );
}
