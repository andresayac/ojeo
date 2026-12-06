import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, Check, Copy, MousePointerClick, PanelLeftClose, PanelRightClose, Sparkles, Trash2 } from 'lucide-react';
import type { TouchEdit } from '../../api';
import { t, type MessageKey } from '../../i18n';
import { Icon } from '../../ui';
import { WIDTHS, type OutlineBlock } from './outline';
import { DescriptionField } from './ReadingPanel';

/** The panels of the side panel: one is open at a time. */
export type Panel = 'block' | 'look' | 'assistant' | 'selection' | 'comments' | 'share' | 'versions' | 'assumptions' | 'reading' | 'page';

export interface PanelTab {
  id: Panel;
  label: string;
  count?: number;
}

/** The panels this person has on this page now: the studio's while editing, the others while reading. */
export function inspectorPanels(o: {
  studio: boolean;
  assistant: boolean;
  archived: boolean;
  canEdit: boolean;
  assumptions: number;
  reading: boolean;
  comments?: number;
  /** A page made outside the platform: nothing to select in it; its files have a panel of their own. */
  outside?: { files: boolean };
}): PanelTab[] {
  return [
    ...(o.studio
      ? [
          { id: 'block' as const, label: t('studio.props') },
          { id: 'look' as const, label: t('look.button') },
        ]
      : []),
    ...(o.assistant && !o.archived ? [{ id: 'assistant' as const, label: t('chat.title') }] : []),
    ...(o.studio || o.outside ? [] : [{ id: 'selection' as const, label: t('sel.title') }]),
    ...(o.outside?.files ? [{ id: 'page' as const, label: t('page.panel') }] : []),
    // Comments on the blocks, with the threads still open.
    ...(o.comments !== undefined ? [{ id: 'comments' as const, label: t('cm.title'), ...(o.comments ? { count: o.comments } : {}) }] : []),
    ...(o.reading ? [{ id: 'reading' as const, label: t('read.title') }] : []),
    ...(o.canEdit && !o.archived && !o.studio ? [{ id: 'share' as const, label: t('share.button') }] : []),
    ...(o.canEdit ? [{ id: 'versions' as const, label: t('hist.title') }] : []),
    ...(o.assumptions ? [{ id: 'assumptions' as const, label: t('insp.assumptions'), count: o.assumptions }] : []),
  ];
}

/**
 * The one side panel next to the dashboard, with a tab per panel. Once opened,
 * the assistant stays alive behind the other panels (chat), so a running
 * answer is not cut; children is the body of any other panel open.
 */
export function Inspector(props: {
  panels: PanelTab[];
  shown: Panel | null;
  studio: boolean;
  onShow: (panel: Panel | null) => void;
  chat: ReactNode;
  children: ReactNode;
}) {
  const { shown } = props;
  return (
    <>
      {shown && <div className="inspector-scrim" onClick={() => props.onShow(null)} aria-hidden="true" />}
      {(shown || props.chat) && (
        <aside className="inspector" aria-label={t('insp.label')} hidden={!shown}>
          <div className="inspector-head">
            <div className="tabs inspector-tabs" role="tablist" aria-label={t('insp.label')}>
              {props.panels.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  role="tab"
                  id={`insp-tab-${p.id}`}
                  aria-selected={shown === p.id}
                  aria-controls={`insp-${p.id}`}
                  onClick={() => props.onShow(p.id)}
                >
                  {p.label}
                  {p.count ? <span className="count">{p.count}</span> : null}
                </button>
              ))}
            </div>
            <button type="button" className="btn btn-icon btn-ghost" onClick={() => props.onShow(null)} aria-label={t('insp.close')} title={t('insp.close')}>
              <Icon icon={props.studio ? PanelRightClose : PanelLeftClose} />
            </button>
          </div>
          {props.chat && (
            <div className="inspector-body chat-body" role="tabpanel" id="insp-assistant" aria-labelledby="insp-tab-assistant" hidden={shown !== 'assistant'}>
              {props.chat}
            </div>
          )}
          {shown && shown !== 'assistant' && (
            <div className="inspector-body" role="tabpanel" id={`insp-${shown}`} aria-labelledby={`insp-tab-${shown}`}>
              {props.children}
            </div>
          )}
        </aside>
      )}
    </>
  );
}

/** A panel with nothing to show yet: what it is for, and a way to start. */
export function InspectorEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="inspector-empty">
      <Icon icon={MousePointerClick} />
      {children}
    </div>
  );
}

/** What the assistant assumed in the draft, each to be marked as checked. */
export function AssumptionsBody(props: { assumptions: string[]; busy: boolean; onChecked: (keep: string[]) => void }) {
  const { assumptions } = props;
  return (
    <>
      <p className="muted small">{t('assume.intro')}</p>
      <ul className="assume-list">
        {assumptions.map((a, i) => (
          <li key={i}>
            <span>{a}</span>
            <button type="button" className="btn btn-small" disabled={props.busy} onClick={() => props.onChecked(assumptions.filter((x) => x !== a))}>
              <Icon icon={Check} />
              {t('assume.checked')}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** The picked block in the studio: its width, its place, a copy, removing it, or asking for more. */
export function BlockProperties(props: {
  block: OutlineBlock;
  index: number;
  blocks: OutlineBlock[];
  busy: boolean;
  canAsk: boolean;
  onEdit: (edit: TouchEdit) => void;
  onAsk: () => void;
  /** The settings of its components, when it has any. */
  children?: ReactNode;
}) {
  const { block, index, blocks, busy } = props;
  const before = blocks[index - 1];
  const after = blocks[index + 1];
  return (
    <div className="block-props stack">
      <div className="stack-tight">
        <span className="muted small">{block.kind}</span>
        <strong className="block-props-title">{block.label}</strong>
        <code className="muted small">{block.name}</code>
      </div>
      <div className="prop">
        <span className="prop-label">{t('studio.width')}</span>
        <div className="seg prop-widths" role="radiogroup" aria-label={t('studio.width')}>
          {WIDTHS.map((w) => (
            <button
              key={w}
              type="button"
              role="radio"
              aria-checked={block.width === w}
              disabled={busy}
              onClick={() => block.width !== w && props.onEdit({ op: 'width', block: block.name, width: w })}
            >
              {t(`studio.width.${w}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>
      <div className="prop">
        <span className="prop-label">{t('studio.position')}</span>
        <div className="row">
          <button
            type="button"
            className="btn btn-small"
            disabled={busy || !before}
            onClick={() => before && props.onEdit({ op: 'move', block: block.name, target: before.name, place: 'before' })}
          >
            <Icon icon={ArrowUp} />
            {t('studio.up')}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={busy || !after}
            onClick={() => after && props.onEdit({ op: 'move', block: block.name, target: after.name, place: 'after' })}
          >
            <Icon icon={ArrowDown} />
            {t('studio.down')}
          </button>
        </div>
      </div>
      <div className="prop">
        <span className="prop-label">{t('studio.block')}</span>
        <div className="row">
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => props.onEdit({ op: 'duplicate', block: block.name })}>
            <Icon icon={Copy} />
            {t('studio.duplicate')}
          </button>
          <button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => props.onEdit({ op: 'remove', block: block.name })}>
            <Icon icon={Trash2} />
            {t('studio.remove')}
          </button>
        </div>
      </div>
      <div className="prop">
        <DescriptionField block={block.name} value={block.description} busy={busy} onSave={(text) => props.onEdit({ op: 'describe', block: block.name, text })} />
      </div>
      {props.children}
      {props.canAsk && (
        <button type="button" className="btn btn-ai" onClick={props.onAsk}>
          <Icon icon={Sparkles} />
          {t('studio.ask')}
        </button>
      )}
      <p className="muted small">{t('studio.textHint')}</p>
    </div>
  );
}
