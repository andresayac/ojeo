import { useState } from 'react';
import { Send } from 'lucide-react';
import { api, errorText, isApiError, type Dashboard, type Visibility } from '../../api';
import { t } from '../../i18n';
import { ErrorText, Icon, Popover } from '../../ui';

/**
 * Publishing the draft on screen, for its owner only, its area or the team. It
 * publishes the draft the person reviewed: if a newer one was saved meanwhile,
 * nothing is published and the newer draft opens to be reviewed first. Shown
 * only on a draft that this person may publish; the visibility picked stays
 * while the page is open.
 */
export function PublishPopover(props: {
  name: string;
  dash: Dashboard;
  team: string;
  /** Assumptions of the draft still to check: said before publishing. */
  assumptions: number;
  onPublished: () => void;
  /** The draft moved since it was reviewed. */
  onStale: () => void;
}) {
  const { dash } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** The visibility the person picked; until then, the dashboard's own. */
  const [visibility, setVisibility] = useState<Visibility | null>(null);

  // Widest first: the team, its area, only the owner.
  const allowed = (v: Visibility) => (v === 'team' ? dash.can_publish_team : v === 'area' ? dash.can_publish_area : dash.can_publish_private);
  const widest = (['team', 'area', 'private'] as const).find(allowed);
  if (dash.archived || dash.version.kind !== 'draft' || !widest) return null;

  // The person's pick, or the dashboard's own visibility once published, else the widest it may have.
  const wanted = visibility ?? (dash.published ? dash.visibility : widest);
  const publishAs: Visibility = allowed(wanted) ? wanted : widest;

  const publish = async (close: () => void) => {
    setBusy(true);
    setError('');
    try {
      await api.publish(props.name, publishAs, dash.draft_version);
      close();
      setVisibility(null);
      props.onPublished();
    } catch (err) {
      setError(errorText(err, t('app.error')));
      if (isApiError(err, 400, 'dashboard.stale') || isApiError(err, 409, 'dashboard.stale')) props.onStale();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover
      className="btn btn-primary"
      role="dialog"
      panelClass="form"
      label={
        <>
          <Icon icon={Send} />
          <span className="btn-label">{t('dash.publish')}</span>
        </>
      }
    >
      {(close) => (
        <>
          <strong>{t('dash.publish.title')}</strong>
          {dash.can_publish_private && (
            <label className="radio">
              <input type="radio" name="vis" checked={publishAs === 'private'} onChange={() => setVisibility('private')} />
              {t('dash.publish.private')}
            </label>
          )}
          {dash.can_publish_area && (
            <label className="radio">
              <input type="radio" name="vis" checked={publishAs === 'area'} onChange={() => setVisibility('area')} />
              {t('dash.publish.area', { area: dash.area?.name ?? '' })}
            </label>
          )}
          {dash.can_publish_team && (
            <label className="radio">
              <input type="radio" name="vis" checked={publishAs === 'team'} onChange={() => setVisibility('team')} />
              {t('dash.publish.team', { team: props.team })}
            </label>
          )}
          {props.assumptions > 0 && <p className="small muted">{t('dash.publish.assumptions', { n: props.assumptions })}</p>}
          <ErrorText small>{error}</ErrorText>
          <div className="row end">
            <button type="button" className="btn" onClick={close}>
              {t('dash.publish.cancel')}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void publish(close)} disabled={busy}>
              {busy ? t('dash.publish.busy') : t('dash.publish.confirm')}
            </button>
          </div>
        </>
      )}
    </Popover>
  );
}
