import { useEffect, useRef, useState } from 'react';
import { api, errorText, isApiError, type ChatChange, type Dashboard, type TouchEdit } from '../../api';
import { t } from '../../i18n';

/** A change on the undo or redo stack: the draft went from one version to another. */
export interface Step {
  from: number;
  to: number;
}

/** What the edit bar says about the last change: being saved, saved, or why it failed. */
export interface EditStatus {
  kind: 'saving' | 'saved' | 'error';
  text: string;
}

/**
 * Changes to the draft made during this visit, by touching the page or by the
 * assistant, and undoing and redoing them (buttons, Ctrl+Z and Ctrl+Y).
 *
 * Changes run one after another, in the order they were made, each on the
 * draft the one before it saved: latest is the newest draft version known
 * (from saves and reads), so a change made right after another is not refused
 * as "someone saved it". The undo stack knows the version it leads to
 * (stackAt); when the draft moved without it (another person, another window),
 * it is cleared.
 */
export function useDraftHistory(o: {
  name: string;
  /** The draft version of the page on screen: where a change applies when no newer one is known. Null before the page is read. */
  draftVersion: number | null;
  /** The page is in front (a page left behind in a tab does not answer keys). */
  active: boolean;
  /** Edit mode is on: the keys undo and redo even before there is anything to undo. */
  editing: boolean;
  /** After each change, saved or not: what the page does then (read the latest draft). */
  settled: () => void;
}) {
  const { name } = o;
  const stack = useRef<{ undo: Step[]; redo: Step[] }>({ undo: [], redo: [] });
  const [, redrawStack] = useState(0);
  const setStack = (next: { undo: Step[]; redo: Step[] }) => {
    stack.current = { undo: next.undo.slice(-50), redo: next.redo.slice(-50) };
    redrawStack((n) => n + 1);
  };
  const stackAt = useRef<number | null>(null);
  const latest = useRef<number | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const pendingRef = useRef(0);
  const [pending, setPending] = useState(0);
  const [status, setStatus] = useState<EditStatus | null>(null);

  /** A page read from the server: the newest draft known, and whether the undo stack still leads to it. */
  const reconcile = (d: Dashboard) => {
    const known = latest.current ?? 0;
    // An older answer (read while a change was saving) says nothing new.
    if (d.draft_version < known) return;
    latest.current = d.draft_version;
    if (pendingRef.current === 0 && stackAt.current !== null && d.draft_version !== stackAt.current) {
      // The draft moved without this page: undoing now would overwrite someone else's change.
      stackAt.current = null;
      setStack({ undo: [], redo: [] });
    }
  };

  /** A change the assistant just saved (or pinned) goes on the undo stack. */
  const recordAssistant = (change: ChatChange) => {
    latest.current = Math.max(latest.current ?? 0, change.to);
    if (change.from >= 1) {
      setStack({ undo: [...stack.current.undo, { from: change.from, to: change.to }], redo: [] });
      stackAt.current = change.to;
    }
  };

  /** The newest draft version known. */
  const latestDraft = () => latest.current;

  /**
   * Runs one change against the latest draft, after the ones before it. base is the draft
   * version it applies to: the one the frame drew for a text typed over it, else the newest known.
   */
  const change = (
    run: (base: number) => Promise<{ version: number }>,
    on: { saved?: (base: number, saved: number) => void; failed?: (stale: boolean) => void },
    drawnOn?: number,
  ) => {
    if (o.draftVersion === null) return;
    const fallback = o.draftVersion;
    // What the page does afterwards, as it was when the change was made.
    const settled = o.settled;
    pendingRef.current += 1;
    setPending(pendingRef.current);
    setStatus({ kind: 'saving', text: t('edit.saving') });
    queue.current = queue.current.then(async () => {
      // Changes always apply to the latest draft, even when an earlier version is on screen.
      const base = drawnOn ?? latest.current ?? fallback;
      try {
        const saved = await run(base);
        latest.current = Math.max(latest.current ?? 0, saved.version);
        if (saved.version === base) {
          stackAt.current = base;
          setStatus({ kind: 'saved', text: t('edit.unchanged') });
        } else {
          stackAt.current = saved.version;
          on.saved?.(base, saved.version);
          setStatus({ kind: 'saved', text: t('edit.saved', { n: saved.version }) });
        }
      } catch (err) {
        const stale = isApiError(err, 400, 'dashboard.stale') || isApiError(err, 409, 'dashboard.stale');
        if (stale) {
          // Someone else saved the draft: the stack would undo their change, so it goes.
          stackAt.current = null;
          setStack({ undo: [], redo: [] });
        }
        on.failed?.(stale);
        setStatus({ kind: 'error', text: errorText(err, t('app.error')) });
      } finally {
        pendingRef.current -= 1;
        setPending(pendingRef.current);
        settled();
      }
    });
  };

  /**
   * An edit made by touching the page. A text, a component's attributes and a rule name an element
   * by its number in the page drawn: they apply to that version, or fail as stale.
   */
  const applyEdit = (edit: TouchEdit, drawnOn?: number) =>
    change(
      (base) => api.edit(name, edit, base, t('edit.copyLabel')),
      { saved: (base, saved) => setStack({ undo: [...stack.current.undo, { from: base, to: saved }], redo: [] }) },
      edit.op === 'text' || edit.op === 'attrs' || edit.op === 'rule' ? drawnOn : undefined,
    );

  const undo = () => {
    const last = stack.current.undo.at(-1);
    if (!last) return;
    // Off the stack now, so a second undo goes one further back instead of repeating this one.
    setStack({ undo: stack.current.undo.slice(0, -1), redo: stack.current.redo });
    change((base) => api.revert(name, last.from, base), {
      saved: (_base, saved) => setStack({ undo: stack.current.undo, redo: [...stack.current.redo, { from: saved, to: last.to }] }),
      failed: (stale) => {
        if (!stale) setStack({ undo: [...stack.current.undo, last], redo: stack.current.redo });
      },
    });
  };

  const redo = () => {
    const next = stack.current.redo.at(-1);
    if (!next) return;
    setStack({ undo: stack.current.undo, redo: stack.current.redo.slice(0, -1) });
    change((base) => api.revert(name, next.to, base), {
      saved: (base, saved) => setStack({ undo: [...stack.current.undo, { from: base, to: saved }], redo: stack.current.redo }),
      failed: (stale) => {
        if (!stale) setStack({ undo: stack.current.undo, redo: [...stack.current.redo, next] });
      },
    });
  };

  /** Brings an earlier version back as the new draft; the history keeps everything. */
  const restore = (n: number) =>
    change((base) => api.revert(name, n, base), {
      saved: (base, saved) => setStack({ undo: [...stack.current.undo, { from: base, to: saved }], redo: [] }),
    });

  const edits = stack.current;
  const keysActive = o.active && (o.editing || edits.undo.length > 0 || edits.redo.length > 0);
  const keys = useRef<{ undo: () => void; redo: () => void; active: boolean }>({ undo: () => undefined, redo: () => undefined, active: false });
  keys.current = { undo, redo, active: keysActive };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!keys.current.active || !(e.ctrlKey || e.metaKey)) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.closest('input, textarea, select, [contenteditable="true"]') || target.isContentEditable)) return;
      const k = e.key.toLowerCase();
      if (k === 'z' || k === 'y') {
        e.preventDefault();
        if (k === 'y' || e.shiftKey) keys.current.redo();
        else keys.current.undo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return {
    undoSteps: edits.undo,
    redoSteps: edits.redo,
    /** A change is being saved. */
    busy: pending > 0,
    status,
    /** The keys (and Ctrl+Z / Ctrl+Y inside the frame) undo and redo now. */
    keysActive,
    reconcile,
    recordAssistant,
    latestDraft,
    applyEdit,
    undo,
    redo,
    restore,
  };
}
