import { useEffect, useState } from 'react';
import type { Dashboard, FilterValues } from '../../api';
import { useNavigate } from '../../router';
import { filterValuesFrom, toParams } from './filters';

/**
 * The filters and the tab on screen, and the address that keeps them: the
 * page opens with those of its address, and every change is written back to
 * it (silently: it is the same page), so the view can be passed on as it is.
 */
export function useFilterAddress(o: {
  name: string;
  /** The address the page opened at. */
  query: URLSearchParams;
  /** The version the address names (draft, or an earlier one by number), if any. */
  version: string | undefined;
  tabs: NonNullable<Dashboard['doc']['tabs']>;
  /** The version on screen, once the page is read: the address is written from then on. */
  shownVersion: string;
}) {
  const { name, version, tabs, shownVersion } = o;
  const navigate = useNavigate();
  const [values, setValues] = useState<FilterValues>(() => filterValuesFrom(o.query));
  const [tab, setTab] = useState(() => o.query.get('tab') ?? '');
  const activeTab = tabs.some((x) => x.id === tab) ? tab : tabs[0]?.id;
  const valuesKey = JSON.stringify(values);

  useEffect(() => {
    if (!shownVersion) return;
    const url = toParams(values);
    if (version) url.set('version', version);
    if (activeTab && activeTab !== tabs[0]?.id) url.set('tab', activeTab);
    const qs = url.toString();
    navigate(`/d/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`, { silent: true });
    // The values are read through their key; the rest of the address goes with the version on screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownVersion, valuesKey, activeTab]);

  /** Goes to a version of the page (draft, a number, or the published one with null), with the filters on screen. */
  const open = (to: string | null) => {
    const url = toParams(values);
    if (to) url.set('version', to);
    const qs = url.toString();
    navigate(`/d/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`);
  };

  return { values, setValues, tab, setTab, activeTab, open };
}
