import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { AppWindow, ArrowRight, Eye, LayoutDashboard, LayoutGrid, LayoutList, LayoutTemplate, Plus, Search, Sparkles, X } from 'lucide-react';
import { api, audienceLabel, chat, errorText, teamSharing, type DashboardSummary, type Me, type ReceivedShare, type SharedTemplate, type TeamTemplate } from '../api';
import { plural, relativeTime, t, type MessageKey } from '../i18n';
import { Link, useLocation, useNavigate } from '../router';
import { areaColor, areasOf, recentDashboards } from '../shell';
import { ErrorText, Icon, initials } from '../ui';
import { useTabReturns } from '../tabs';
import { GettingStarted } from './GettingStarted';
import { PageUploadMenu } from './PageUpload';
import { Wireframe } from './Wireframe';

/**
 * The library: every dashboard the person can open in the team, the ones
 * opened lately first, then all of them grouped by area, as a list or a gallery.
 * What other teams of the organization share with this one is under "Shared with me".
 * "Templates" is the gallery to start a dashboard from: the team's templates
 * and those other teams share, each drawn as the shape of its page.
 */

type Scope = 'all' | 'mine' | 'team' | 'shared' | 'templates' | 'drafts' | 'archived';
const SCOPES: Scope[] = ['all', 'mine', 'team', 'shared', 'templates', 'drafts', 'archived'];
type View = 'list' | 'gallery';
const VIEW_KEY = 'library-view';

interface Entry extends DashboardSummary {
  scopes: Set<'mine' | 'team' | 'shared' | 'archived'>;
}

/** Lower case without accents, so «campaña» matches «campana». */
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const hasDraft = (d: DashboardSummary) => d.can_edit && (!d.published || d.unpublished_changes);
const href = (d: DashboardSummary) => `/d/${encodeURIComponent(d.name)}${d.published && !d.archived ? '' : '?version=draft'}`;

function Status({ d }: { d: DashboardSummary }) {
  if (d.archived) return <span className="tag">{t('home.card.archived')}</span>;
  if (!d.published) return <span className="tag dot">{t('home.card.draft')}</span>;
  if (d.unpublished_changes && d.can_edit) return <span className="tag accent dot">{t('home.card.changes')}</span>;
  return <span className="tag good dot">{t('home.status.published')}</span>;
}

type Ask = 'create' | 'analyze';

/**
 * One box to start from: describe a dashboard to create, or ask a question about
 * the data. It only carries the words to the page that does it; nothing is sent here.
 */
function AskBox() {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [mode, setMode] = useState<Ask>('create');
  const go = () => {
    const q = text.trim();
    if (q) navigate(`${mode === 'create' ? '/new' : '/analysis'}?q=${encodeURIComponent(q)}`);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    go();
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      go();
    }
  };
  return (
    <form className="ask-box" onSubmit={submit}>
      <div className="ask-row">
        <Icon icon={Sparkles} className="ask-glyph" />
        <label className="sr-only" htmlFor="home-ask">
          {t('home.ask.label')}
        </label>
        <textarea
          id="home-ask"
          rows={2}
          maxLength={4000}
          value={text}
          placeholder={t(mode === 'create' ? 'home.ask.create.placeholder' : 'home.ask.analyze.placeholder')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
        />
      </div>
      <div className="ask-foot">
        <div className="seg" role="group" aria-label={t('home.ask.mode')}>
          <button type="button" aria-pressed={mode === 'create'} onClick={() => setMode('create')}>
            <Icon icon={LayoutDashboard} />
            {t('home.ask.create')}
          </button>
          <button type="button" aria-pressed={mode === 'analyze'} onClick={() => setMode('analyze')}>
            <Icon icon={Eye} />
            {t('home.ask.analyze')}
          </button>
        </div>
        <span className="muted small ask-hint">{t(mode === 'create' ? 'home.ask.create.hint' : 'home.ask.analyze.hint')}</span>
        <button type="submit" className="btn btn-primary" disabled={!text.trim()}>
          {t('home.ask.go')}
          <Icon icon={ArrowRight} />
        </button>
      </div>
    </form>
  );
}

export function Home({ team }: { team: Me['teams'][number] }) {
  const { query } = useLocation();
  const navigate = useNavigate();
  const asked = query.get('scope') ?? '';
  const scope: Scope = (SCOPES as string[]).includes(asked) ? (asked as Scope) : 'all';
  const area = query.get('area') ?? '';
  const [search, setSearch] = useState(query.get('q') ?? '');
  const [items, setItems] = useState<Entry[] | null>(null);
  const [received, setReceived] = useState<ReceivedShare[]>([]);
  /** The template gallery, read when its tab is open. */
  const [gallery, setGallery] = useState<{ team: TeamTemplate[]; shared: SharedTemplate[] } | null>(null);
  const [error, setError] = useState('');
  const [assistant, setAssistant] = useState(false);
  const [view, setView] = useState<View>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === 'gallery' ? 'gallery' : 'list';
    } catch {
      return 'list';
    }
  });

  useEffect(() => {
    chat.status().then(
      (u) => setAssistant(u.enabled),
      () => setAssistant(false),
    );
  }, []);

  // Read again each time the tab comes back in front: dashboards made, deleted or published meanwhile show.
  // What was listed stays on screen until the new list comes.
  const returns = useTabReturns();
  useEffect(() => {
    let live = true;
    setError('');
    Promise.all((['mine', 'team', 'shared', 'archived'] as const).map((s) => api.dashboards(s, '').then((r) => [s, r.dashboards] as const)))
      .then((lists) => {
        if (!live) return;
        const all = new Map<string, Entry>();
        for (const [s, list] of lists) {
          for (const d of list) {
            const entry = all.get(d.name) ?? { ...d, scopes: new Set() };
            entry.scopes.add(s);
            all.set(d.name, entry);
          }
        }
        setItems([...all.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at)));
      })
      .catch((e: unknown) => live && setError(errorText(e, t('app.error'))));
    teamSharing.received().then(
      (r) => live && setReceived(r.shares),
      () => live && setReceived([]),
    );
    return () => {
      live = false;
    };
  }, [team.id, returns]);

  useEffect(() => {
    if (scope !== 'templates') return;
    let live = true;
    api.templates().then(
      (g) => live && setGallery(g),
      (e: unknown) => live && setError(errorText(e, t('app.error'))),
    );
    return () => {
      live = false;
    };
  }, [scope, team.id, returns]);

  const changeView = (v: View) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // The choice just lasts for this visit.
    }
  };

  const go = (next: { scope?: Scope; area?: string }) => {
    const params = new URLSearchParams();
    const s = next.scope ?? scope;
    const a = next.area ?? area;
    if (s !== 'all') params.set('scope', s);
    if (a) params.set('area', a);
    const qs = params.toString();
    navigate(qs ? `/?${qs}` : '/', { replace: true });
  };

  const everything = items ?? [];
  const all = everything.filter((d) => !d.archived);
  const areas = useMemo(() => areasOf((items ?? []).filter((d) => !d.archived)), [items]);
  const colorOf = (id: string | undefined) => {
    const i = areas.findIndex((a) => a.id === id);
    return i >= 0 ? areaColor(i) : 'var(--chart-neutral)';
  };
  // Archived dashboards are only in their own list.
  const inScope = (d: Entry, s: Scope) =>
    s === 'archived'
      ? d.archived
      : d.archived
        ? false
        : s === 'all'
          ? true
          : s === 'drafts'
            ? hasDraft(d)
            : s === 'templates'
              ? d.template !== null
              : d.scopes.has(s);
  const inArea = (d: Entry) => !area || d.area?.id === area;
  const counts = Object.fromEntries(SCOPES.map((s) => [s, everything.filter((d) => inArea(d) && inScope(d, s)).length])) as Record<Scope, number>;
  const words = fold(search.trim()).split(/\s+/).filter(Boolean);
  // Other teams' dashboards have no area of this team: they show while no area is chosen.
  const fromTeams = area ? [] : received.filter((r) => words.every((w) => fold(`${r.title} ${r.team} ${r.shared_by}`).includes(w)));
  if (!area) counts.shared += received.length;
  if (!area) counts.templates += received.filter((r) => r.mode === 'template').length;
  const shown = everything.filter(
    (d) =>
      inScope(d, scope) &&
      inArea(d) &&
      words.every((w) => fold(`${d.title} ${d.owner} ${d.area?.name ?? ''}`).includes(w)),
  );
  const areaName = areas.find((a) => a.id === area)?.name;

  // Grouped by area in name order; dashboards without an area go last. Made on each draw, like the list it
  // groups: it is short, and the name of the group without an area follows the language.
  const groupMap = new Map<string, { id: string; name: string; items: Entry[] }>();
  for (const d of shown) {
    const id = d.area?.id ?? '';
    const g = groupMap.get(id) ?? { id, name: d.area?.name ?? t('home.noArea'), items: [] };
    g.items.push(d);
    groupMap.set(id, g);
  }
  const groups = [...groupMap.values()].sort((a, b) => (a.id === '' ? 1 : b.id === '' ? -1 : a.name.localeCompare(b.name)));

  const recent = recentDashboards(team.id)
    .map((r) => all.find((d) => d.name === r.name))
    .filter((d): d is Entry => Boolean(d))
    .slice(0, 4);
  // With a short library the recent ones would only repeat it: they earn a row once there are many.
  const showRecent = scope === 'all' && !area && !words.length && recent.length > 0 && all.length > 8;
  const myDrafts = all.filter((d) => d.mine && hasDraft(d)).length;

  return (
    <section className="page wide library">
      <div className="page-head">
        <div>
          <h1>{areaName ?? t('home.title')}</h1>
          <p className="muted">
            {items === null
              ? t('home.subtitle', { team: team.name, role: t(`role.${team.role}` as MessageKey) })
              : [
                  areaName
                    ? plural(counts.all, 'home.dashboards.one', 'home.dashboards.other')
                    : areas.length
                    ? t('home.summary', {
                        dashboards: plural(all.length, 'home.dashboards.one', 'home.dashboards.other'),
                        areas: plural(areas.length, 'home.areas.one', 'home.areas.other'),
                      })
                    : plural(all.length, 'home.dashboards.one', 'home.dashboards.other'),
                  ...(myDrafts ? [plural(myDrafts, 'home.summaryDrafts.one', 'home.summaryDrafts')] : []),
                ].join(' · ')}
          </p>
        </div>
        <div className="head-actions">
          <label className="search-field">
            <Icon icon={Search} />
            <span className="sr-only">{t('home.search')}</span>
            <input type="search" placeholder={t('home.search')} value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          <div className="seg" role="group" aria-label={t('home.view')}>
            <button type="button" aria-pressed={view === 'list'} onClick={() => changeView('list')} title={t('home.view.list')}>
              <Icon icon={LayoutList} />
              <span className="sr-only">{t('home.view.list')}</span>
            </button>
            <button type="button" aria-pressed={view === 'gallery'} onClick={() => changeView('gallery')} title={t('home.view.gallery')}>
              <Icon icon={LayoutGrid} />
              <span className="sr-only">{t('home.view.gallery')}</span>
            </button>
          </div>
          {/* A report someone already has as a web page, published as it is. */}
          <PageUploadMenu label={t('page.upload.button')} onUploaded={(saved) => navigate(`/d/${encodeURIComponent(saved.name)}?version=draft`)} />
          {assistant && (
            <Link href="/new" className="btn btn-primary">
              <Icon icon={Plus} />
              {t('nav.new')}
            </Link>
          )}
        </div>
      </div>

      {scope === 'all' && !area && !words.length && <GettingStarted />}
      {assistant && scope === 'all' && !area && <AskBox />}

      <div className="lib-bar">
        <div className="tabs" role="tablist" aria-label={t('home.scopes')}>
          {SCOPES.map((s) => (
            <button key={s} type="button" role="tab" aria-selected={scope === s} onClick={() => go({ scope: s })}>
              {t(`home.tab.${s}` as MessageKey)}
              {items !== null && <span className="count">{counts[s]}</span>}
            </button>
          ))}
        </div>
        {areaName && (
          <button type="button" className="chip-btn on lib-area" onClick={() => go({ area: '' })} aria-label={t('home.clearArea', { area: areaName })}>
            <span className="area-dot" style={{ background: colorOf(area) }} aria-hidden="true" />
            {areaName}
            <Icon icon={X} />
          </button>
        )}
      </div>

      <ErrorText>{error}</ErrorText>
      {items === null && !error && <p className="muted">{t('app.loading')}</p>}

      {showRecent && (
        <section className="lib-section" aria-labelledby="lib-recent">
          <h2 id="lib-recent" className="lib-heading">
            {t('home.recent')}
          </h2>
          <ul className="lib-recent">
            {recent.map((d) => (
              <li key={d.name}>
                <Card d={d} color={colorOf(d.area?.id)} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {scope === 'templates' && <Templates gallery={gallery} words={words} area={area} />}

      {scope !== 'templates' && items !== null && shown.length === 0 && !(scope === 'shared' && fromTeams.length > 0) && (
        <Empty scope={scope} team={team.name} search={search} total={all.length} assistant={assistant} />
      )}

      {scope !== 'templates' && shown.length > 0 && view === 'list' && (
        <div className="table-wrap">
          <table className="lib-table">
            <thead>
              <tr>
                <th scope="col">{t('home.col.name')}</th>
                <th scope="col">{t('home.col.status')}</th>
                <th scope="col">{t('home.col.owner')}</th>
                <th scope="col">{t('home.col.visible')}</th>
                <th scope="col">{t('home.col.updated')}</th>
              </tr>
            </thead>
            {groups.map((g) => (
              <tbody key={g.id}>
                {!area && (
                  <tr className="group-row">
                    <th colSpan={5} scope="colgroup">
                      <span className="area-dot" style={{ background: colorOf(g.id || undefined) }} aria-hidden="true" />
                      {g.name} · {g.items.length}
                    </th>
                  </tr>
                )}
                {g.items.map((d) => (
                  <tr
                    key={d.name}
                    className="lib-row"
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest('a, button')) return;
                      navigate(href(d), e.ctrlKey || e.metaKey ? { tab: 'background' } : undefined);
                    }}
                    onAuxClick={(e) => {
                      if (e.button !== 1 || (e.target as HTMLElement).closest('a, button')) return;
                      e.preventDefault();
                      navigate(href(d), { tab: 'background' });
                    }}
                  >
                    <td>
                      <span className="lib-name-cell">
                        <Link href={href(d)} className="lib-name" style={{ ['--area' as string]: colorOf(d.area?.id) }}>
                          <Icon icon={LayoutDashboard} />
                          <span>{d.title}</span>
                        </Link>
                        <button type="button" className="btn btn-icon btn-ghost btn-small lib-open-tab" title={t('tabs.openAnother')} aria-label={`${t('tabs.openAnother')}: ${d.title}`} onClick={() => navigate(href(d), { tab: 'focus' })}>
                          <Icon icon={AppWindow} />
                        </button>
                      </span>
                    </td>
                    <td>
                      <Status d={d} />
                    </td>
                    <td>
                      <span className="lib-owner">
                        <span className="avatar small" aria-hidden="true">
                          {initials(d.owner)}
                        </span>
                        <span className="ellipsis">{d.mine ? t('home.you') : d.owner}</span>
                      </span>
                    </td>
                    <td className="muted">{audienceLabel(d)}</td>
                    <td className="muted nowrap">{relativeTime(d.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}

      {scope !== 'templates' && shown.length > 0 && view === 'gallery' && (
        <div className="lib-groups">
          {groups.map((g) => (
            <section key={g.id} className="lib-section" aria-label={g.name}>
              {!area && (
                <h2 className="lib-heading">
                  <span className="area-dot" style={{ background: colorOf(g.id || undefined) }} aria-hidden="true" />
                  {g.name} · {g.items.length}
                </h2>
              )}
              <ul className="lib-gallery">
                {g.items.map((d) => (
                  <li key={d.name}>
                    <Card d={d} color={colorOf(d.area?.id)} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      {scope === 'shared' && fromTeams.length > 0 && <FromTeams shares={fromTeams} />}
    </section>
  );
}

/**
 * The gallery to start a dashboard from: the team's templates, then those
 * other teams share with it. Each card opens the creation wizard with it.
 */
function Templates({ gallery, words, area }: { gallery: { team: TeamTemplate[]; shared: SharedTemplate[] } | null; words: string[]; area: string }) {
  if (!gallery) return <p className="muted">{t('app.loading')}</p>;
  const matches = (text: string) => words.every((w) => fold(text).includes(w));
  const own = gallery.team.filter((x) => (!area || x.area?.id === area) && matches(`${x.title} ${x.note} ${x.by ?? ''}`));
  // Other teams' templates have no area of this team: they show while no area is chosen.
  const shared = area ? [] : gallery.shared.filter((x) => matches(`${x.title} ${x.team} ${x.description ?? ''}`));
  if (!own.length && !shared.length) {
    return (
      <div className="empty">
        <h2>{t('home.empty.templates.title')}</h2>
        <p className="muted">{t('home.empty.templates.body')}</p>
      </div>
    );
  }
  return (
    <div className="lib-groups">
      {own.length > 0 && (
        <section className="lib-section" aria-labelledby="lib-templates">
          <h2 id="lib-templates" className="lib-heading">
            {t('wizard.template.gallery')} · {own.length}
          </h2>
          <ul className="lib-gallery">
            {own.map((x) => (
              <li key={x.name}>
                <Link className="lib-card tpl-card" href={`/new?from=${encodeURIComponent(x.name)}`} aria-label={t('tpl.use', { title: x.title })}>
                  <Wireframe blocks={x.layout} />
                  <span className="lib-card-title">{x.title}</span>
                  {x.note && <span className="small">{x.note}</span>}
                  <span className="muted small">{[x.area?.name, x.by ? t('tpl.by', { name: x.by }) : null].filter(Boolean).join(' · ')}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      {shared.length > 0 && (
        <section className="lib-section" aria-labelledby="lib-templates-shared">
          <h2 id="lib-templates-shared" className="lib-heading">
            {t('wizard.template.shared')} · {shared.length}
          </h2>
          <ul className="lib-gallery">
            {shared.map((x) => (
              <li key={x.id}>
                <Link className="lib-card tpl-card" href={`/new?template=${encodeURIComponent(x.id)}`} aria-label={t('tpl.use', { title: x.title })}>
                  <Wireframe blocks={x.layout} />
                  <span className="lib-card-title">{x.title}</span>
                  {x.description && <span className="small">{x.description}</span>}
                  <span className="muted small">{t('wizard.template.from', { team: x.team })}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/**
 * What other teams share with this one: a dashboard with its data opens
 * read-only; a template starts a dashboard of this team's own in the wizard.
 */
function FromTeams({ shares }: { shares: ReceivedShare[] }) {
  return (
    <section className="lib-section" aria-labelledby="lib-from-teams">
      <h2 id="lib-from-teams" className="lib-heading">
        {t('home.fromTeams')} · {shares.length}
      </h2>
      <ul className="lib-gallery">
        {shares.map((r) => (
          <li key={r.id}>
            <Link
              className="lib-card"
              href={r.mode === 'data' ? `/from/${encodeURIComponent(r.id)}` : `/new?template=${encodeURIComponent(r.id)}`}
              style={{ ['--area' as string]: 'var(--chart-neutral)' }}
            >
              <span className="lib-card-ico" aria-hidden="true">
                <Icon icon={r.mode === 'data' ? LayoutDashboard : LayoutTemplate} />
              </span>
              <span className="lib-card-title">{r.title}</span>
              <span className="lib-card-meta">
                <span className="tag">{t(r.mode === 'data' ? 'home.fromTeams.data' : 'home.fromTeams.template')}</span>
                <span className="muted small">{t('home.fromTeams.meta', { team: r.team, name: r.shared_by, when: relativeTime(r.shared_at) })}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A dashboard as a card: its icon in its area's color, its title and state. */
function Card({ d, color }: { d: Entry; color: string }) {
  const navigate = useNavigate();
  return (
    <div className="lib-card-wrap">
    <Link className="lib-card" href={href(d)} style={{ ['--area' as string]: color }}>
      <span className="lib-card-ico" aria-hidden="true">
        <Icon icon={LayoutDashboard} />
      </span>
      <span className="lib-card-title">{d.title}</span>
      <span className="lib-card-meta">
        <Status d={d} />
        <span className="muted small">{t('home.card.meta', { owner: d.mine ? t('home.you') : d.owner, when: relativeTime(d.updated_at) })}</span>
      </span>
    </Link>
      {/* Beside the link, not in it: a button inside a link is not allowed. */}
      <button type="button" className="btn btn-icon btn-small lib-open-tab" title={t('tabs.openAnother')} aria-label={`${t('tabs.openAnother')}: ${d.title}`} onClick={() => navigate(href(d), { tab: 'focus' })}>
        <Icon icon={AppWindow} />
      </button>
    </div>
  );
}

function Empty({ scope, team, search, total, assistant }: { scope: Scope; team: string; search: string; total: number; assistant: boolean }) {
  if (search) return <div className="empty">{t('home.empty.search', { query: search })}</div>;
  if (total === 0 && scope !== 'archived') {
    return (
      <div className="empty">
        <h2>{t('home.empty.first.title')}</h2>
        <p className="muted">{t(assistant ? 'home.empty.first.body' : 'home.empty.first.noAssistant')}</p>
        <div className="row">
          {assistant && (
            <Link href="/new" className="btn btn-primary">
              <Icon icon={Plus} />
              {t('nav.new')}
            </Link>
          )}
          <Link href="/connect" className={`btn${assistant ? '' : ' btn-primary'}`}>
            {t('nav.connect')}
          </Link>
        </div>
      </div>
    );
  }
  if (scope === 'all') return <div className="empty">{t('home.empty.area')}</div>;
  return (
    <div className="empty">
      <h2>{t(`home.empty.${scope}.title` as MessageKey)}</h2>
      <p className="muted">{t(`home.empty.${scope}.body` as MessageKey, { team })}</p>
    </div>
  );
}
