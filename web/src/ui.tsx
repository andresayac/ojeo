import { Component, useCallback, useEffect, useId, useRef, useState, type ErrorInfo, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { Delivery } from './api';
import { currentLanguage, LANGUAGES, pickLanguage, t, type Language } from './i18n';

/** Small pieces shared by several pages. */

export function CopyButton({ text, label }: { text: string; label?: string }) {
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
      {done ? t('connect.copied') : (label ?? t('connect.copy'))}
    </button>
  );
}

/** Loads data once and on demand; keeps the last good value while reloading. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(load, deps);
  const reload = useCallback(async () => {
    try {
      setData(await run());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
    }
  }, [run]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, reload };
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
      setError(err instanceof Error ? err.message : t('app.error'));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

export function ErrorText({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p className="form-error" role="alert">
      {children}
    </p>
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
      <select value={currentLanguage()} onChange={(e) => pickLanguage(e.target.value as Language)}>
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
  return (
    <div className={delivery.sent ? 'notice good' : 'notice'} role="status">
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
      <button type="button" className="btn btn-small btn-ghost notice-close" onClick={onClose} aria-label={t('common.dismiss')}>
        ×
      </button>
    </div>
  );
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
  /** Accessible name when the label is only an icon. */
  title?: string;
  className?: string;
  /** Where the panel opens, relative to the button. */
  align?: 'start' | 'end';
  side?: 'below' | 'above' | 'right';
  panelClass?: string;
  role?: 'menu' | 'dialog';
  disabled?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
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
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    // The first item takes the focus, so the keyboard can go on from there.
    requestAnimationFrame(() => wrap.current?.querySelector<HTMLElement>('.pop-panel [role^="menuitem"], .pop-panel input, .pop-panel button')?.focus());
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);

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
        aria-label={props.title}
        disabled={props.disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {props.label}
      </button>
      {open && (
        <div
          id={id}
          className={`pop-panel ${props.panelClass ?? 'menu'} align-${props.align ?? 'end'} side-${props.side ?? 'below'}`}
          role={props.role ?? 'menu'}
          onKeyDown={onPanelKey}
        >
          {props.children(close)}
        </div>
      )}
    </div>
  );
}
