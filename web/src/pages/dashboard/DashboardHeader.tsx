import type { ReactNode } from 'react';
import { Check, ChevronRight, MessageSquare, Pencil, Redo2, Share2, Sparkles, Undo2 } from 'lucide-react';
import { audienceLabel, type Dashboard } from '../../api';
import { plural, relativeTime, t } from '../../i18n';
import { Link } from '../../router';
import { Icon } from '../../ui';
import type { Panel } from './Inspector';

/**
 * The bar over a dashboard: where it is (the library, its area, its title),
 * undo and redo once there is something to undo or while editing, Edit, the
 * assistant, Share, and the menus passed in (More, Publish).
 */
export function DashboardHeader(props: {
  dash: Dashboard;
  editing: boolean;
  /** Editing the draft: the studio is open. */
  studio: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onToggleEditing: () => void;
  /** The assistant is on for this organization. */
  aiEnabled: boolean;
  /** The side panel open, if any. */
  shown: Panel | null;
  /** Threads of comments still open; undefined: no comments here (an earlier version). */
  comments?: number | undefined;
  onToggle: (panel: Panel) => void;
  /** A page made outside the platform: Edit opens its files, not the studio. */
  outside?: boolean;
  children: ReactNode;
}) {
  const { dash, editing } = props;
  const archived = dash.archived;
  return (
    <header className="dash-top">
      <nav className="crumbs" aria-label={t('dash.crumbs')}>
        <Link href="/">{t('dash.back')}</Link>
        {dash.area && (
          <>
            <Icon icon={ChevronRight} />
            <Link href={`/?area=${encodeURIComponent(dash.area.id)}`}>{dash.area.name}</Link>
          </>
        )}
        <Icon icon={ChevronRight} />
        <span aria-current="page" className="ellipsis">
          {dash.doc.title}
        </span>
      </nav>
      <div className="dash-actions">
        {(editing || props.canUndo || props.canRedo) && (
          <div className="seg" role="group" aria-label={t('edit.history')}>
            <button type="button" onClick={props.onUndo} disabled={!props.canUndo} title={t('edit.undoHint')} aria-label={t('edit.undo')}>
              <Icon icon={Undo2} />
            </button>
            <button type="button" onClick={props.onRedo} disabled={!props.canRedo} title={t('edit.redoHint')} aria-label={t('edit.redo')}>
              <Icon icon={Redo2} />
            </button>
          </div>
        )}
        {dash.can_edit && !archived && props.outside && (
          <button type="button" className="btn" aria-pressed={props.shown === 'page'} title={t('page.editHint')} onClick={() => props.onToggle('page')}>
            <Icon icon={Pencil} />
            <span className="btn-label">{t('edit.mode')}</span>
          </button>
        )}
        {dash.can_edit && !archived && !props.outside && (
          <button type="button" className="btn" aria-pressed={editing} title={t('edit.modeHint')} onClick={props.onToggleEditing}>
            <Icon icon={editing ? Check : Pencil} />
            <span className="btn-label">{editing ? t('edit.done') : t('edit.mode')}</span>
          </button>
        )}
        {props.aiEnabled && !archived && (
          <button type="button" className="btn btn-ai" aria-pressed={props.shown === 'assistant'} onClick={() => props.onToggle('assistant')}>
            <Icon icon={Sparkles} />
            <span className="btn-label">{t('chat.open')}</span>
          </button>
        )}
        {props.comments !== undefined && !props.studio && (
          <button
            type="button"
            className="btn"
            aria-pressed={props.shown === 'comments'}
            onClick={() => props.onToggle('comments')}
            aria-label={props.comments ? plural(props.comments, 'cm.buttonCount.one', 'cm.buttonCount.other') : t('cm.title')}
          >
            <Icon icon={MessageSquare} />
            <span className="btn-label">{t('cm.title')}</span>
            {props.comments ? <span className="count" aria-hidden="true">{props.comments}</span> : null}
          </button>
        )}
        {dash.can_edit && !archived && !props.studio && (
          <button type="button" className="btn" aria-pressed={props.shown === 'share'} onClick={() => props.onToggle('share')}>
            <Icon icon={Share2} />
            <span className="btn-label">{t('share.button')}</span>
          </button>
        )}
        {props.children}
      </div>
    </header>
  );
}

/**
 * The dashboard's title, its state (archived, an earlier version, draft or
 * published), who saved it and when, its description, and the way to "How to read it".
 */
export function DashboardTitle({ dash, copied, onRead }: { dash: Dashboard; copied: boolean; onRead?: (() => void) | undefined }) {
  const status = dash.archived ? (
    <span className="tag">{t('home.card.archived')}</span>
  ) : dash.version.kind === 'history' ? (
    <span className="tag">{t('hist.version', { n: dash.version.number })}</span>
  ) : dash.version.kind === 'draft' ? (
    <span className="tag dot">{dash.published ? t('dash.unpublished') : t('dash.version.draft')}</span>
  ) : (
    <span className="tag good dot">{t('dash.version.published')}</span>
  );
  return (
    <div className="dash-head">
      <div className="dash-titles">
        <h1>{dash.doc.title}</h1>
        {status}
        {copied && (
          <span className="tag accent" role="status">
            {t('dash.linkCopied')}
          </span>
        )}
      </div>
      <p className="dash-meta">
        {audienceLabel(dash)} ·{' '}
        {t('dash.savedBy', { number: dash.version.number, author: dash.version.author ?? '–', when: relativeTime(dash.version.saved_at) })}
        {onRead && (
          <>
            {' · '}
            <button type="button" className="dash-read" onClick={onRead}>
              {t('read.open')}
            </button>
          </>
        )}
      </p>
      {dash.doc.description && <p className="dash-desc">{dash.doc.description}</p>}
    </div>
  );
}
