import type { Hono } from 'hono';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db.js';
import type { DashboardDoc } from '../dashboards/validate.js';
import {
  BRIDGE_FILE,
  bundleFile,
  bundleFileList,
  bundleInfo,
  cleanPath,
  PAGE_BRIDGE,
  pageAddress,
  pageCsp,
  pageFileType,
  pageSandbox,
  pageToken,
  readPageToken,
  withBridge,
} from '../pages.js';
import { embedSitesByPrefix } from '../shares.js';

/**
 * A page made outside the platform, on the web: its files at an address that
 * names them and expires (pages.ts), each served with the policy that keeps it
 * in a sandbox of its own, and what the web app needs to show it.
 */

/** What the web app gets to show a dashboard's page: where its files are and how far it may reach. */
export async function pageView(
  db: Db,
  box: SecretBox,
  doc: Pick<DashboardDoc, 'page'>,
  options: { teamId?: string | undefined; link?: string | undefined; detail?: { lead: boolean } | undefined },
) {
  if (!doc.page) return null;
  const info = await bundleInfo(db, doc.page.bundle, options.teamId);
  if (!info) return null;
  const token = pageToken(box, { bundle: info.id, ...(options.link ? { link: options.link } : {}) });
  return {
    src: pageAddress(token, info.entry),
    // The frame's sandbox: the same flags the files' policy gives.
    sandbox: pageSandbox(info.approved),
    allowed: info.approved,
    // For the dashboard's editors and leads: what the page is, and who allowed it.
    ...(options.detail
      ? {
          bundle: info.id,
          entry: info.entry,
          sites: info.sites,
          size: info.size,
          files: await bundleFileList(db, info.id),
          allowed_by: info.approved_by,
          allowed_at: info.approved_at,
          can_allow: options.detail.lead && !info.approved,
        }
      : {}),
  };
}

export function pageFileRoutes(app: Hono, db: Db, box: SecretBox) {
  /**
   * A file of a page. The address grants it (signed, for a day); nothing else
   * does, so a share link or an embedded page gets it without a session. The
   * HTML gets the platform's script first. Every file carries the policy:
   * opened at its address, the page is sandboxed all the same.
   */
  app.get('/page/:token/*', async (c) => {
    const token = c.req.param('token');
    const plain = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
    const grant = readPageToken(box, token);
    if (!grant) return c.text('This address of the page has expired. Open the dashboard again.', 404, plain);
    const info = await bundleInfo(db, grant.bundle);
    if (!info) return c.text('This page is no longer kept.', 404, plain);
    let path: string;
    try {
      path = decodeURIComponent(c.req.path.slice(`/page/${token}/`.length));
    } catch {
      return c.text('Not found', 404, plain);
    }
    const folder = `${new URL(c.req.url).origin}/page/${token}/`;
    const ancestors = grant.link ? await embedSitesByPrefix(db, grant.link) : [];
    const headers: Record<string, string> = {
      'content-security-policy': pageCsp({ folder, open: info.approved, sites: info.sites, ancestors }),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      // The page runs in an opaque origin: its module scripts and fonts are fetched with CORS.
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
      // The address names these exact files: they never change under it.
      'cache-control': 'private, max-age=3600',
    };
    if (path === BRIDGE_FILE) return c.body(PAGE_BRIDGE, 200, { ...headers, 'content-type': 'text/javascript; charset=utf-8' });
    const wanted = path === '' ? info.entry : cleanPath(path);
    const type = wanted ? pageFileType(wanted) : null;
    const content = wanted && type ? await bundleFile(db, info.id, wanted) : null;
    if (!wanted || !type || !content) return c.text('Not found', 404, plain);
    const body = type.startsWith('text/html') ? withBridge(content.toString('utf8'), `/page/${token}/${BRIDGE_FILE}`) : new Uint8Array(content);
    return c.body(body, 200, { ...headers, 'content-type': type });
  });
}
