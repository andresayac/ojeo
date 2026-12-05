import { useEffect, useState } from 'react';
import type { TouchEdit } from '../../api';
import { t, type MessageKey } from '../../i18n';
import { ErrorText } from '../../ui';
import { kindOf } from '../SelectionCard';

/**
 * "How to read it": the dashboard's description, then each block with what it
 * measures and the rules it follows (show only when, style when), in words.
 * Editors switch a rule off and on, and describe a block, on the draft.
 */

/** A rule of the page as the panel lists it. */
export interface PageRule {
  /** The element's number in the page drawn (data-pt-node). */
  node: number;
  rule: 'if' | 'when';
  on: boolean;
  condition: string;
  /** The style a data-when rule adds. */
  style: string;
  /** What it applies to, in a few words. */
  what: string;
}

export interface ReadingBlock {
  name: string;
  label: string;
  tab: string | null;
  description: string | null;
  rules: PageRule[];
}

const RULE_ATTRS = ['data-if', 'data-if-off', 'data-when', 'data-when-off'];
/** Rules of a block shown before "Show more": a page with many reads better in parts. */
export const RULES_SHOWN = 6;

/** What an element shows, for a rule's sentence: its text with each binding as its column, or else its kind. */
function whatOf(el: Element): string {
  const text = (el.textContent ?? '')
    .replace(/\{\{\s*([^}|]+?)\s*(?:\|[^}]*)?\}\}/g, (_m, path: string) => path.split('.').pop() ?? path)
    .replace(/\s+/g, ' ')
    .trim();
  if (text) return text.length > 48 ? `${text.slice(0, 47)}…` : text;
  return kindOf(el.tagName.toLowerCase());
}

/** The blocks of a page with their descriptions and rules, read from the numbered page the frame draws. */
export function readingOf(frameHtml: string): ReadingBlock[] {
  const doc = new DOMParser().parseFromString(`<body>${frameHtml}</body>`, 'text/html');
  const out: ReadingBlock[] = [];
  for (const section of Array.from(doc.body.children)) {
    const name = section.getAttribute('data-block');
    if (section.tagName.toLowerCase() !== 'section' || !name) continue;
    const rules: PageRule[] = [];
    const elements = [section, ...Array.from(section.querySelectorAll(RULE_ATTRS.map((a) => `[${a}]`).join(',')))];
    for (const el of elements) {
      const node = Number(el.getAttribute('data-pt-node') ?? '');
      if (!Number.isInteger(node) || el.getAttribute('data-pt-node') === '') continue;
      for (const rule of ['if', 'when'] as const) {
        const on = el.getAttribute(`data-${rule}`);
        const off = el.getAttribute(`data-${rule}-off`);
        const condition = on ?? off;
        if (condition === null) continue;
        rules.push({ node, rule, on: on !== null, condition, style: rule === 'when' ? (el.getAttribute('data-when-style') ?? '') : '', what: whatOf(el) });
      }
    }
    const heading = section.querySelector('h1, h2, h3, h4')?.textContent?.replace(/\s+/g, ' ').trim();
    out.push({ name, label: heading || name, tab: section.getAttribute('data-tab'), description: section.getAttribute('data-description')?.trim() || null, rules });
  }
  return out;
}

const OPERATORS: Record<string, string> = { '==': '=', '!=': '≠', '>=': '≥', '<=': '≤', '>': '>', '<': '<' };

/** A condition as people read it: columns without their source, ≥ instead of >=. */
export function conditionWords(condition: string): string {
  const m = /^\s*(\S+?)\s*(==|!=|>=|<=|>|<)\s*(.+?)\s*$/.exec(condition);
  if (!m) return condition;
  const side = (s: string) => (/^[A-Za-z_][\w.]*$/.test(s) ? s.split('.').pop()! : s);
  return `${side(m[1]!)} ${OPERATORS[m[2]!]} ${side(m[3]!)}`;
}

const TONES = ['good', 'bad', 'warn', 'accent'] as const;

/** The style a rule adds, in words where the page's own colors and weights are used; else as written. */
export function styleWords(style: string): string {
  const words: string[] = [];
  for (const declaration of style.split(';')) {
    const [prop, ...rest] = declaration.split(':');
    const property = prop?.trim().toLowerCase() ?? '';
    const value = rest.join(':').trim().toLowerCase();
    if (!property) continue;
    const tone = TONES.find((x) => value === `var(--${x})` || value === `var(--${x}-soft)`);
    if (property === 'color' && tone) words.push(t(`read.style.color.${tone}` as MessageKey));
    else if (property === 'color' && value === 'var(--muted)') words.push(t('read.style.muted'));
    else if ((property === 'background' || property === 'background-color') && tone) words.push(t(`read.style.bg.${tone}` as MessageKey));
    else if (property === 'font-weight' && /^(bold|bolder|[6-9]00)$/.test(value)) words.push(t('read.style.bold'));
    else return t('read.style.other', { css: style.trim().replace(/;$/, '') });
  }
  return words.join(', ') || t('read.style.other', { css: style.trim() });
}

/** A rule in a sentence. */
export function ruleSentence(r: PageRule): string {
  const cond = conditionWords(r.condition);
  return r.rule === 'if' ? t('read.rule.if', { what: r.what, cond }) : t('read.rule.when', { what: r.what, style: styleWords(r.style), cond });
}

/** A block's description written by hand: a sentence or two, saved as it is or taken out when emptied. */
export function DescriptionField(props: { block: string; value: string | null; busy: boolean; onSave: (text: string) => void; onDone?: () => void }) {
  const [text, setText] = useState(props.value ?? '');
  useEffect(() => setText(props.value ?? ''), [props.value, props.block]);
  const changed = text.replace(/\s+/g, ' ').trim() !== (props.value ?? '');
  return (
    <form
      className="stack-tight"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) props.onSave(text);
        props.onDone?.();
      }}
    >
      <label className="field">
        <span>{t('read.description')}</span>
        <textarea rows={3} maxLength={300} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('read.descriptionPlaceholder')} />
      </label>
      <span className="muted small">{t('read.descriptionHint')}</span>
      <div className="row">
        <button type="submit" className="btn btn-small btn-primary" disabled={props.busy || !changed}>
          {t('common.save')}
        </button>
        {props.onDone && (
          <button type="button" className="btn btn-small btn-ghost" onClick={props.onDone}>
            {t('common.cancel')}
          </button>
        )}
      </div>
    </form>
  );
}

export function ReadingPanel(props: {
  description: string | undefined;
  frameHtml: string;
  tabs: { id: string; label: string }[];
  /** The draft is on screen and this person may change it. */
  canEdit: boolean;
  /** An editor looking at a published or earlier version: changes are made on the draft. */
  onDraftElsewhere: boolean;
  busy: boolean;
  /** Why the last change was not saved, shown where it was made. */
  error?: string | undefined;
  onEdit: (edit: TouchEdit) => void;
}) {
  const [describing, setDescribing] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const blocks = readingOf(props.frameHtml);
  // People who cannot change the page read only what applies: descriptions and the rules switched on.
  const shown = blocks
    .map((b) => (props.canEdit ? b : { ...b, rules: b.rules.filter((r) => r.on) }))
    .filter((b) => props.canEdit || b.description || b.rules.length);
  const tabLabel = (id: string | null) => props.tabs.find((x) => x.id === id)?.label;
  if (!props.description && !shown.length) return <p className="muted small">{t('read.empty')}</p>;
  return (
    <div className="reading stack">
      <ErrorText small>{props.error}</ErrorText>
      {props.description && <p className="reading-intro">{props.description}</p>}
      {props.onDraftElsewhere && <p className="muted small">{t('read.onDraft')}</p>}
      {shown.map((b) => (
        <section key={b.name} className="reading-block stack-tight" aria-label={b.label}>
          <span className="reading-head">
            <strong>{b.label}</strong>
            {props.tabs.length > 1 && b.tab && <span className="muted small">{tabLabel(b.tab)}</span>}
          </span>
          {describing === b.name ? (
            <DescriptionField
              block={b.name}
              value={b.description}
              busy={props.busy}
              onSave={(text) => props.onEdit({ op: 'describe', block: b.name, text })}
              onDone={() => setDescribing(null)}
            />
          ) : (
            <>
              {b.description ? <p className="small">{b.description}</p> : props.canEdit && <p className="muted small">{t('read.noDescription')}</p>}
              {props.canEdit && (
                <button type="button" className="btn btn-small btn-ghost reading-describe" disabled={props.busy} onClick={() => setDescribing(b.name)}>
                  {b.description ? t('read.editDescription') : t('read.describe')}
                </button>
              )}
            </>
          )}
          {b.rules.length > 0 && (
            <ul className="reading-rules" aria-label={t('read.rules')}>
              {(open.has(b.name) ? b.rules : b.rules.slice(0, RULES_SHOWN)).map((r) => (
                <li key={`${r.node}-${r.rule}`}>
                  {props.canEdit ? (
                    <label className={r.on ? '' : 'is-off'}>
                      <input
                        type="checkbox"
                        checked={r.on}
                        disabled={props.busy}
                        onChange={(e) => props.onEdit({ op: 'rule', node: r.node, rule: r.rule, on: e.target.checked })}
                      />
                      <span>{ruleSentence(r)}</span>
                    </label>
                  ) : (
                    <span>{ruleSentence(r)}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {b.rules.length > RULES_SHOWN && !open.has(b.name) && (
            <button type="button" className="btn btn-small btn-ghost reading-describe" onClick={() => setOpen(new Set([...open, b.name]))}>
              {t('read.more', { n: b.rules.length - RULES_SHOWN })}
            </button>
          )}
        </section>
      ))}
    </div>
  );
}
