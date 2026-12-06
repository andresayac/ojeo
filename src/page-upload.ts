import { slugify } from './admin.js';
import type { Principal } from './auth.js';
import type { Db } from './db.js';
import type { Dashboards, VersionSource } from './dashboards/service.js';
import type { DashboardDoc } from './dashboards/validate.js';
import { UserError } from './errors.js';
import { htmlTitle, manifestOf, pageSites, storeBundle, type ReadPage } from './pages.js';

/**
 * Publishing a page made outside the platform as a dashboard: its files are
 * kept and a draft names them. A new dashboard takes its title from what the
 * page says (its manifest, else its <title>); a page uploaded again over the
 * same dashboard keeps what the dashboard had (title, description, filters,
 * data) unless the page's manifest or the request says otherwise. The
 * web app and MCP's save_page both come here.
 */

export interface PageSave {
  /** The dashboard: a new one when left out, named after the page's title. */
  name?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  /** Over the manifest's: as a dashboard declares them. */
  filters?: unknown;
  data?: unknown;
  drill?: unknown;
  sites?: string[] | undefined;
  baseVersion?: number | null | undefined;
  area?: string | undefined;
}

export async function savePage(db: Db, boards: Dashboards, who: Principal, page: ReadPage, input: PageSave, source: VersionSource) {
  const manifest = manifestOf(page);
  const sites = pageSites(input.sites ?? manifest.sites ?? []);
  let current: DashboardDoc | null = null;
  if (input.name !== undefined) {
    try {
      current = (await boards.get(input.name, 'draft')).doc;
    } catch (err) {
      // A name nobody uses yet: a new dashboard. One that someone else's dashboard has is refused when saving.
      if (!(err instanceof UserError && err.kind === 'not_found')) throw err;
    }
    if (current && !current.page) {
      throw new UserError(
        `"${input.name}" is a dashboard drawn with blocks, not a page made outside the platform. Choose another name for the page.`,
        'invalid',
        'page.not_a_page',
        { p1: input.name },
      );
    }
  }
  const bundle = await storeBundle(db, who, page, sites);
  const entryHtml = page.files.find((f) => f.path === page.entry)?.content.toString('utf8') ?? '';
  const title = input.title ?? manifest.title ?? current?.title ?? htmlTitle(entryHtml) ?? page.entry.replace(/\.html?$/i, '');
  const pick = <T>(...values: T[]) => values.find((v) => v !== undefined);
  const doc: Record<string, unknown> = {
    ...(current ?? {}),
    title,
    html: '',
    page: { bundle: bundle.id },
  };
  const description = pick(input.description, manifest.description, current?.description);
  const filters = pick(input.filters, manifest.filters, current?.filters);
  const data = pick(input.data, manifest.data, current?.data);
  const drill = pick(input.drill, manifest.drill, current?.drill);
  for (const [key, value] of Object.entries({ description, filters, data, drill })) {
    if (value === undefined) delete doc[key];
    else doc[key] = value;
  }
  // A page draws itself: what only blocks use goes.
  delete doc['tabs'];
  const name = input.name ?? (await boards.freeName(slugify(title, 'page').slice(0, 50)));
  const saved = await boards.save({
    name,
    doc,
    source,
    ...(input.baseVersion !== undefined ? { baseVersion: input.baseVersion } : {}),
    ...(input.area !== undefined ? { area: input.area } : {}),
  });
  return {
    ...saved,
    name,
    title,
    page: { bundle: bundle.id, entry: page.entry, files: page.files.length, sites, allowed: bundle.approved },
    skipped: page.skipped,
  };
}
