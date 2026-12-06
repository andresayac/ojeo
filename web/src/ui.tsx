import {
  Component,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ErrorInfo,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { CircleCheck, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import { errorText, type DataFormat, type Delivery } from './api';
import { currentLanguage, LANGUAGES, pickLanguage, t, type Language } from './i18n';

/** Small pieces shared by several pages. */

/**
 * Copies text to the clipboard. The clipboard API exists only on https (and
 * localhost); on a plain-http install the browser's older copy command does it.
 */
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Refused (no permission, the page not focused): try the older way.
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.opacity = '0';
  const previous = document.activeElement as HTMLElement | null;
  document.body.appendChild(area);
  area.select();
  let ok: boolean;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  previous?.focus?.();
  return ok;
}

/** Selects the text shown next to a copy button, for the person to copy it themselves. */
function selectBeside(button: HTMLElement) {
  const host = button.closest('.code-row, .copy-host');
  const shown = host?.querySelector<HTMLElement>('input, textarea, code, pre');
  if (!shown) return;
  if (shown instanceof HTMLInputElement || shown instanceof HTMLTextAreaElement) {
    shown.focus();
    shown.select();
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(shown);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'manual'>('idle');
  return (
    <button
      type="button"
      className="btn btn-small"
      onClick={(e) => {
        const button = e.currentTarget;
        void copyText(text).then((ok) => {
          if (!ok) selectBeside(button);
          setState(ok ? 'done' : 'manual');
          if (ok) setTimeout(() => setState('idle'), 1500);
        });
      }}
    >
      {state === 'done' ? t('connect.copied') : state === 'manual' ? t('copy.manual') : (label ?? t('connect.copy'))}
    </button>
  );
}

/** Loads data once and on demand; keeps the last good value while reloading. An older answer never replaces a newer one. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const seq = useRef(0);
  // The caller lists what load reads, as for useCallback (the lint checks each call of useLoad the same way).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(load, deps);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const value = await run();
      if (mine !== seq.current) return;
      setData(value);
      setError('');
    } catch (err) {
      if (mine === seq.current) setError(errorText(err, t('app.error')));
    }
  }, [run]);
  useEffect(() => {
    void reload();
    // Answers that arrive after the page went away are dropped. seq counts loads (it is no element): moving
    // past the latest count, whatever it is by then, is the point.
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps
      seq.current++;
    };
  }, [reload]);
  return { data, error, reload };
}

/**
 * A dialog over the page: the focus moves into it when it opens (to the element
 * marked data-autofocus, else the first control), Tab stays inside it, and the
 * focus goes back where it was when it closes. Off while its page is behind.
 */
export function useDialogFocus(ref: RefObject<HTMLElement | null>, active = true) {
  useEffect(() => {
    const box = ref.current;
    if (!active || !box) return;
    const previous = document.activeElement as HTMLElement | null;
    const focusable = () =>
      Array.from(box.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), iframe, [tabindex]:not([tabindex="-1"])')).filter(
        (el) => !el.closest('[hidden]'),
      );
    (box.querySelector<HTMLElement>('[data-autofocus]') ?? focusable()[0] ?? box).focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const list = focusable();
      const first = list[0];
      const last = list.at(-1);
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    box.addEventListener('keydown', onKey);
    return () => {
      box.removeEventListener('keydown', onKey);
      if (previous?.isConnected) previous.focus();
    };
  }, [ref, active]);
}

/** Runs an action, shows its error, and reports when it is busy. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError('');
    try {
      await action();
      return true;
    } catch (err) {
      setError(errorText(err, t('app.error')));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

/** An error, in the signal colour and always with its icon: colour alone does not say it. */
export function ErrorText({ children, small, action }: { children: ReactNode; small?: boolean; action?: ReactNode }) {
  if (!children) return null;
  return (
    <p className={`form-error${small ? ' small' : ''}`} role="alert">
      <Icon icon={TriangleAlert} />
      <span className="form-error-text">{children}</span>
      {action}
    </p>
  );
}

/*
 * Asking before doing something that cannot be taken back, in the app's own
 * dialog instead of the browser's: it speaks the app's language, keeps the
 * focus inside, and starts on Cancel.
 */

interface Question {
  message: string;
  /** The words of the button that goes ahead (the action itself: Delete, Revoke…). */
  confirm?: string | undefined;
  /** The action destroys something: its button is in the signal colour. */
  danger?: boolean | undefined;
  /** Several ways to go ahead, one button each (CSV, Excel…), instead of one. */
  choices?: { id: string; label: string }[] | undefined;
  /** The choice made ('yes' when there is one way), or null when the person goes back. */
  answer: (choice: string | null) => void;
}

let askHost: ((q: Question) => void) | null = null;

/** Asks the person to confirm; true when they go ahead. Without the dialog on the page, the browser asks. */
export function confirmAction(message: string, options: { confirm?: string; danger?: boolean } = {}): Promise<boolean> {
  const host = askHost;
  if (!host) return Promise.resolve(window.confirm(message));
  return new Promise((answer) => host({ message, confirm: options.confirm, danger: options.danger, answer: (choice) => answer(choice === 'yes') }));
}

/** Asks the person to choose one way to go ahead; its id, or null when they go back. Without the dialog on the page, the first. */
export function chooseAction(message: string, choices: { id: string; label: string }[]): Promise<string | null> {
  const host = askHost;
  if (!host) return Promise.resolve(choices[0]?.id ?? null);
  return new Promise((answer) => host({ message, choices, answer }));
}

/**
 * The format to download data in: CSV, or one a plugin adds (Excel), asked
 * only when there is more than CSV. Null when the person goes back.
 */
export async function chooseDataFormat(formats: readonly DataFormat[], name: string): Promise<{ id: string; extension: string } | null> {
  if (!formats.length) return { id: 'csv', extension: 'csv' };
  const id = await chooseAction(t('download.as', { name }), [{ id: 'csv', label: 'CSV' }, ...formats.map((f) => ({ id: f.id, label: f.title }))]);
  if (!id) return null;
  return id === 'csv' ? { id, extension: 'csv' } : { id, extension: formats.find((f) => f.id === id)?.extension ?? id };
}

/** Where confirmAction asks: once, at the root of the app. */
export function ConfirmHost() {
  const [question, setQuestion] = useState<Question | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    askHost = (q) =>
      setQuestion((now) => {
        // A question still open counts as answered no: only one is asked at a time.
        now?.answer(null);
        return q;
      });
    return () => {
      askHost = null;
    };
  }, []);
  useDialogFocus(box, question !== null);
  const answer = (choice: string | null) => {
    question?.answer(choice);
    setQuestion(null);
  };
  useEffect(() => {
    if (!question) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      question.answer(null);
      setQuestion(null);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [question]);
  if (!question) return null;
  return (
    <div className="modal-backdrop confirm-backdrop" onMouseDown={(e) => e.target === e.currentTarget && answer(null)}>
      <div className="modal confirm-dialog" role="alertdialog" aria-modal="true" aria-describedby={id} ref={box}>
        <p id={id} className="confirm-text">
          {question.message}
        </p>
        <div className="row end">
          <button type="button" className="btn" onClick={() => answer(null)} data-autofocus>
            {t('common.cancel')}
          </button>
          {question.choices ? (
            question.choices.map((c, i) => (
              <button key={c.id} type="button" className={`btn ${i === 0 ? 'btn-primary' : ''}`} onClick={() => answer(c.id)}>
                {c.label}
              </button>
            ))
          ) : (
            <button type="button" className={`btn ${question.danger ? 'btn-danger' : 'btn-primary'}`} onClick={() => answer('yes')}>
              {question.confirm ?? t('common.confirm')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** A status in the signal colour (an invitation expired, a connection failing): with its icon, never by colour alone. */
export function WarnTag({ children }: { children: ReactNode }) {
  return (
    <span className="tag warn">
      <Icon icon={TriangleAlert} />
      {children}
    </span>
  );
}

/**
 * A short note in a page. info is neutral (something to know); good says a thing
 * worked; warn is the signal colour, and always comes with its icon.
 */
export function Notice({
  tone = 'info',
  children,
  onClose,
  live = true,
}: {
  tone?: 'info' | 'good' | 'warn';
  children: ReactNode;
  onClose?: (() => void) | undefined;
  /** Read out when it appears (role=status); off for notes that are part of the page. */
  live?: boolean;
}) {
  const glyph = tone === 'warn' ? TriangleAlert : tone === 'good' ? CircleCheck : Info;
  return (
    <div className={`notice ${tone}`} {...(live ? { role: 'status' } : {})}>
      <Icon icon={glyph} className="notice-ico" />
      <div className="notice-body">{children}</div>
      {onClose && (
        <button type="button" className="btn btn-small btn-ghost notice-close" onClick={onClose} aria-label={t('common.dismiss')}>
          ×
        </button>
      )}
    </div>
  );
}

/** An amount in US dollars, in the interface language. */
export function formatUsd(usd: number): string {
  return new Intl.NumberFormat(currentLanguage(), { style: 'currency', currency: 'USD', maximumFractionDigits: usd < 10 ? 2 : 0 }).format(usd);
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleString(currentLanguage(), { dateStyle: 'medium', timeStyle: 'short' });
}

/** Choice of interface language, remembered in this browser. */
export function LanguageSelect({ className }: { className?: string }) {
  return (
    <label className={className ?? 'team-select'}>
      <span className="sr-only">{t('nav.language')}</span>
      <select value={currentLanguage()} onChange={(e) => void pickLanguage(e.target.value as Language)}>
        {(Object.keys(LANGUAGES) as Language[]).map((code) => (
          <option key={code} value={code} lang={code}>
            {LANGUAGES[code]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The result of an invitation: sent by email, or a link to pass on. */
export function DeliveryNote({ delivery, onClose }: { delivery: Delivery; onClose: () => void }) {
  // A link to pass on is not a warning: it is what the person asked for when there is no email.
  return (
    <Notice tone={delivery.sent ? 'good' : 'info'} onClose={onClose}>
      {delivery.sent ? (
        <p>{t('invite.delivery.sent', { email: delivery.email })}</p>
      ) : (
        <div className="stack">
          <p>{t('invite.delivery.link', { email: delivery.email, date: formatDate(delivery.expires_at) })}</p>
          <div className="code-row">
            <code>{delivery.url}</code>
            <CopyButton text={delivery.url ?? ''} />
          </div>
        </div>
      )}
    </Notice>
  );
}

/** What a page shows while its file loads (the first time it is opened). */
export function PageLoading() {
  return <div className="center muted">{t('app.loading')}</div>;
}

/**
 * A page that fails while drawing shows what happened and a way out, instead
 * of leaving the whole app blank. It resets when the person goes to another page.
 */
export class PageErrorBoundary extends Component<{ children: ReactNode; resetKey: string }, { error: Error | null; key: string }> {
  override state: { error: Error | null; key: string } = { error: null, key: this.props.resetKey };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  static getDerivedStateFromProps(props: { resetKey: string }, state: { error: Error | null; key: string }) {
    return props.resetKey !== state.key ? { error: null, key: props.resetKey } : null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[page]', error, info.componentStack);
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <section className="page">
        <div className="empty" role="alert">
          <h2>{t('app.crash.title')}</h2>
          <p className="muted">{t('app.crash.body')}</p>
          <p>
            <button type="button" className="btn btn-primary" onClick={() => location.reload()}>
              {t('app.crash.reload')}
            </button>
          </p>
        </div>
      </section>
    );
  }
}

/** A Lucide icon: decorative, so screen readers skip it (the button or link next to it carries the words). */
export function Icon({ icon: Glyph, className }: { icon: LucideIcon; className?: string }) {
  return <Glyph aria-hidden="true" focusable="false" {...(className ? { className } : {})} />;
}

/** Initials for an avatar: first letters of the first two words. */
/** The box that scrolls el: the page sheet inside the app, the window elsewhere (a shared dashboard). */
export function scrollParent(el: Element): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY;
    if (y === 'auto' || y === 'scroll') return p;
  }
  return null;
}

/** Scrolls what holds el so that a point now at y (from the top of the window) comes to the top. */
export function scrollToPoint(el: Element, y: number) {
  const behavior: ScrollBehavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  const box = scrollParent(el);
  if (box) box.scrollTo({ top: Math.max(box.scrollTop + y - box.getBoundingClientRect().top, 0), behavior });
  else window.scrollTo({ top: Math.max(window.scrollY + y, 0), behavior });
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? '') + (words[1]?.[0] ?? '')).toUpperCase() || '?';
}

/**
 * A button that opens a floating panel (a menu, a small form). The panel closes with Esc,
 * a click outside it, or when an item asks to; focus goes back to the button.
 */
export function Popover(props: {
  label: ReactNode;
  /** Tooltip, and accessible name when the label is only an icon. */
  title?: string;
  /** Accessible name, when it should differ from the tooltip (or there is none); null: named by what it shows (its label), as voice control expects. */
  ariaLabel?: string | null;
  className?: string;
  /** Where the panel opens, below the button: from its start or its end. */
  align?: 'start' | 'end';
  panelClass?: string;
  role?: 'menu' | 'dialog';
  disabled?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const menu = (props.role ?? 'menu') === 'menu';
  const close = useCallback(() => {
    setOpen(false);
    button.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      } else if (e.key === 'Tab' && menu && wrap.current?.contains(document.activeElement)) {
        // Tab leaves a menu: from its button, so the focus goes on to what follows it.
        setOpen(false);
        button.current?.focus();
      }
    };
    // A click in the dashboard's frame never reaches this page, only takes its focus: that closes any panel.
    // Another window taking it closes a menu; a small form stays as it was, for when the person comes back.
    const onBlur = () => {
      if (menu || document.activeElement instanceof HTMLIFrameElement) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('blur', onBlur);
    // The first item takes the focus, so the keyboard can go on from there.
    requestAnimationFrame(() => wrap.current?.querySelector<HTMLElement>('.pop-panel [role^="menuitem"], .pop-panel input, .pop-panel button')?.focus());
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, [open, close, menu]);

  const onPanelKey = (e: ReactKeyboardEvent) => {
    if (props.role !== 'menu' || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    const items = Array.from(wrap.current?.querySelectorAll<HTMLElement>('.pop-panel [role^="menuitem"]') ?? []);
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
    next?.focus();
    e.preventDefault();
  };

  return (
    <div className="pop" ref={wrap}>
      <button
        ref={button}
        type="button"
        className={props.className ?? 'btn'}
        aria-haspopup={props.role ?? 'menu'}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={props.title}
        aria-label={props.ariaLabel === null ? undefined : (props.ariaLabel ?? props.title)}
        disabled={props.disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {props.label}
      </button>
      {open && (
        <div
          id={id}
          className={`pop-panel ${props.panelClass ?? 'menu'} align-${props.align ?? 'end'} side-below`}
          role={props.role ?? 'menu'}
          onKeyDown={onPanelKey}
        >
          {props.children(close)}
        </div>
      )}
    </div>
  );
}
