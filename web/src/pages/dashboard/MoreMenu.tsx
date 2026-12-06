import { useEffect, useState } from 'react';
import { AppWindow, Archive, Check, CopyPlus, Ellipsis, Eye, FolderInput, History, Link as LinkIcon, MousePointerClick } from 'lucide-react';
import { api, type Dashboard } from '../../api';
import { t } from '../../i18n';
import { useNavigate } from '../../router';
import { Icon, Popover } from '../../ui';

/**
 * The dashboard's "More" menu: select part of it, its versions, the other
 * version (draft or published), its link, another tab with the same view, and
 * the housekeeping: duplicate it, move it to an area, archive it.
 */
export function MoreMenu(props: {
  dash: Dashboard;
  /** A housekeeping action is running: its items wait. */
  busy: boolean;
  /** Selecting a part of the page; left out where there is nothing to select (a page made outside the platform). */
  onSelect?: (() => void) | undefined;
  onHistory: () => void;
  /** Goes to the other version: the draft from the published one, the published one from the draft or an earlier one. */
  onSwitch: () => void;
  onCopyLink: () => void;
  onDuplicate: () => void;
  onMove: (area: string | null) => void;
  onArchive: () => void;
}) {
  const { dash, busy } = props;
  const navigate = useNavigate();
  // The areas a dashboard can move to.
  const [areas, setAreas] = useState<{ id: string; name: string }[] | null>(null);
  useEffect(() => {
    if (dash.can_edit && areas === null) api.areas().then((r) => setAreas(r.areas), () => setAreas([]));
  }, [dash.can_edit, areas]);
  const showSwitch = dash.published && dash.can_edit && (dash.unpublished_changes || dash.version.kind === 'history');
  const here = dash.area?.id ?? '';

  return (
    <Popover className="btn btn-icon" title={t('dash.more')} label={<Icon icon={Ellipsis} />}>
      {(close) => (
        <>
          {props.onSelect && (
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                close();
                props.onSelect?.();
              }}
            >
              <Icon icon={MousePointerClick} />
              <span>{t('sel.start')}</span>
            </button>
          )}
          {dash.can_edit && (
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                close();
                props.onHistory();
              }}
            >
              <Icon icon={History} />
              <span>{t('hist.title')}</span>
            </button>
          )}
          {showSwitch && (
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                close();
                props.onSwitch();
              }}
            >
              <Icon icon={Eye} />
              <span>{dash.version.kind === 'published' ? t('dash.viewDraft') : t('dash.viewPublished')}</span>
            </button>
          )}
          <hr className="menu-sep" />
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              props.onCopyLink();
              close();
            }}
          >
            <Icon icon={LinkIcon} />
            <span>{t('dash.copyLink')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              close();
              // The same view, with its filters, in a tab of its own: to compare, or to keep one while changing the other.
              navigate(location.pathname + location.search, { tab: 'focus' });
            }}
          >
            <Icon icon={AppWindow} />
            <span>{t('tabs.openAnother')}</span>
          </button>
          {!dash.archived && (
            <>
              <hr className="menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                disabled={busy}
                title={t('dash.duplicate.hint')}
                onClick={() => {
                  close();
                  props.onDuplicate();
                }}
              >
                <Icon icon={CopyPlus} />
                <span>{t('dash.duplicate')}</span>
              </button>
              {dash.can_edit && areas !== null && (
                <>
                  <p className="menu-label">
                    <Icon icon={FolderInput} />
                    {t('dash.moveTo')}
                  </p>
                  {[{ id: '', name: t('dash.move.none') }, ...areas].map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={here === a.id}
                      className="menu-item sub"
                      disabled={busy}
                      onClick={() => {
                        close();
                        if (here !== a.id) props.onMove(a.id || null);
                      }}
                    >
                      <span className="ellipsis">{a.name}</span>
                      {here === a.id && <Icon icon={Check} />}
                    </button>
                  ))}
                </>
              )}
              {(dash.can_edit || dash.can_manage) && (
                <>
                  <hr className="menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    disabled={busy}
                    onClick={() => {
                      close();
                      props.onArchive();
                    }}
                  >
                    <Icon icon={Archive} />
                    <span>{t('dash.archive')}</span>
                  </button>
                </>
              )}
            </>
          )}
        </>
      )}
    </Popover>
  );
}
