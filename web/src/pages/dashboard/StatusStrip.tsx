import { Archive, CircleCheck, FilePen, History, MousePointerClick, Pencil, TriangleAlert, X } from 'lucide-react';
import type { Dashboard } from '../../api';
import { relativeTime, t } from '../../i18n';
import { Icon } from '../../ui';
import type { EditStatus } from './useDraftHistory';

/** One line says what state the page is in, the most important first: archived, an earlier version, editing, selecting, a notice, a draft. */
export function StatusStrip(props: {
  dash: Dashboard;
  editing: boolean;
  editStatus: EditStatus | null;
  selecting: boolean;
  notice: string;
  /** Assumptions of the draft still to check. */
  assumptions: number;
  /** A housekeeping action is running: its buttons wait. */
  busy: boolean;
  onRestoreArchived: () => void;
  onDelete: () => void;
  onRestoreVersion: (n: number) => void;
  onToDraft: () => void;
  onStopSelecting: () => void;
  onDismissNotice: () => void;
  onShowAssumptions: () => void;
}) {
  const { dash } = props;
  if (dash.archived) {
    return (
      <div className="strip neutral" role="status">
        <Icon icon={Archive} />
        <span className="strip-text">{t('dash.archived.notice', { who: dash.archived_by ?? '–', when: dash.archived_at ? relativeTime(dash.archived_at) : '' })}</span>
        <span className="strip-actions">
          <button type="button" className="btn btn-primary" onClick={props.onRestoreArchived} disabled={props.busy}>
            {t('dash.restore')}
          </button>
          {dash.can_delete && (
            <button type="button" className="btn btn-danger" onClick={props.onDelete} disabled={props.busy}>
              {t('dash.delete')}
            </button>
          )}
        </span>
      </div>
    );
  }
  if (dash.version.kind === 'history') {
    return (
      <div className="strip neutral" role="status">
        <Icon icon={History} />
        <span className="strip-text">{t('hist.notice', { n: dash.version.number, when: relativeTime(dash.version.saved_at), draft: dash.draft_version })}</span>
        <span className="strip-actions">
          <button type="button" className="btn btn-primary" onClick={() => props.onRestoreVersion(dash.version.number)}>
            {t('hist.restore')}
          </button>
          <button type="button" className="btn" onClick={props.onToDraft}>
            {t('hist.toDraft')}
          </button>
        </span>
      </div>
    );
  }
  if (props.editing) {
    return (
      <div className="strip accent" role="status">
        <Icon icon={Pencil} />
        <span className="strip-text">{t('edit.notice')}</span>
        {props.editStatus && (
          <strong className={`edit-status ${props.editStatus.kind}`}>
            {props.editStatus.kind === 'error' && <Icon icon={TriangleAlert} />}
            {props.editStatus.text}
          </strong>
        )}
      </div>
    );
  }
  if (props.selecting) {
    return (
      <div className="strip accent" role="status">
        <Icon icon={MousePointerClick} />
        <span className="strip-text">{t('sel.modeNotice')}</span>
        <span className="strip-actions">
          <button type="button" className="btn" onClick={props.onStopSelecting}>
            {t('sel.cancel')}
          </button>
        </span>
      </div>
    );
  }
  if (props.notice) {
    return (
      <div className="strip good" role="status">
        <Icon icon={CircleCheck} />
        <span className="strip-text">{props.notice}</span>
        <button type="button" className="btn btn-icon btn-ghost" onClick={props.onDismissNotice} aria-label={t('common.dismiss')}>
          <Icon icon={X} />
        </button>
      </div>
    );
  }
  if (dash.version.kind === 'draft') {
    return (
      <div className="strip neutral" role="status">
        <Icon icon={FilePen} />
        <span className="strip-text">{t('dash.draftNotice')}</span>
        {props.assumptions > 0 && (
          <span className="strip-actions">
            <button type="button" className="btn" onClick={props.onShowAssumptions}>
              {t('dash.assumptions', { n: props.assumptions })}
            </button>
          </span>
        )}
      </div>
    );
  }
  return null;
}
