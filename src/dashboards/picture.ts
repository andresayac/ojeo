import { parseDocument } from 'htmlparser2';
import { isTag } from 'domhandler';
import { UserError } from '../errors.js';
import type { PageRenderer, ShotDevice } from '../render.js';
import type { Dashboards, VersionRef } from './service.js';

/**
 * A dashboard as people see it, pictured on the server for the assistant: the
 * page drawn in the same frame as in the web app, with its data read as the
 * person asking and each filter at its default value. With the pictures goes
 * what the drawing found wrong (components that failed, content wider than
 * its block, blocks without data), which a picture alone may not make plain.
 */

export interface PictureInput {
  name: string;
  /** Default: the draft for whoever can edit it, else the version they see. */
  version?: VersionRef | undefined;
  tab?: string | undefined;
  block?: string | undefined;
  theme?: 'light' | 'dark' | undefined;
  device?: ShotDevice | undefined;
}

export interface Picture {
  /** What the pictures show, for the model. */
  summary: Record<string, unknown>;
  /** JPEG, top to bottom. */
  images: Buffer[];
}

/** The tab a block of the page is on, or undefined when the page has no such block. */
function tabOfBlock(html: string, block: string): { found: boolean; tab: string | null } {
  for (const node of parseDocument(html, { lowerCaseTags: true, lowerCaseAttributeNames: true }).children) {
    if (isTag(node) && node.name === 'section' && node.attribs['data-block']?.trim() === block) return { found: true, tab: node.attribs['data-tab'] ?? null };
  }
  return { found: false, tab: null };
}

function blockNames(html: string): string[] {
  return parseDocument(html, { lowerCaseTags: true, lowerCaseAttributeNames: true })
    .children.filter((n) => isTag(n) && n.name === 'section' && n.attribs['data-block'] !== undefined)
    .map((n) => (isTag(n) ? n.attribs['data-block']!.trim() : ''));
}

export async function pictureDashboard(boards: Dashboards, renderer: PageRenderer, input: PictureInput, signal?: AbortSignal): Promise<Picture> {
  if (!(await renderer.available())) {
    throw new UserError(
      'This server has no browser to draw dashboards with, so it cannot show you one. Work from the document (get_dashboard) and tell the person to check how it looks.',
      'invalid',
      'picture.no_browser',
    );
  }
  let ref = input.version;
  if (ref === undefined) {
    const seen = await boards.get(input.name);
    ref = seen.can_edit ? 'draft' : seen.version.kind === 'history' ? seen.version.number : seen.version.kind;
  }
  const d = await boards.get(input.name, ref);
  const doc = d.doc;
  const tabs = doc.tabs ?? [];

  let tab: string | undefined;
  if (doc.page && input.block !== undefined) {
    throw new UserError(`"${input.name}" is a page made outside the platform: it has no blocks. Picture it whole.`, 'invalid', 'picture.page_blocks', { p1: input.name });
  }
  if (input.block !== undefined) {
    const where = tabOfBlock(doc.html, input.block);
    if (!where.found) {
      throw new UserError(`"${input.name}" has no block "${input.block}". Its blocks: ${blockNames(doc.html).join(', ')}.`, 'not_found', 'picture.no_block', {
        p1: input.name,
        p2: input.block,
      });
    }
    if (tabs.length && input.tab !== undefined && where.tab !== input.tab) {
      throw new UserError(`Block "${input.block}" is on tab "${where.tab ?? ''}", not "${input.tab}".`, 'invalid', 'picture.other_tab');
    }
    tab = where.tab ?? undefined;
  }
  if (tabs.length) {
    tab = tab ?? input.tab ?? tabs[0]!.id;
    if (!tabs.some((t) => t.id === tab)) {
      throw new UserError(`"${input.name}" has no tab "${tab}". Its tabs: ${tabs.map((t) => t.id).join(', ')}.`, 'not_found', 'picture.no_tab');
    }
  } else tab = undefined;

  const theme = input.theme ?? 'light';
  const device = input.device ?? 'desktop';
  const [result, region, design, plugins, components, page] = await Promise.all([
    boards.data(input.name, ref, {}, signal, { tab }),
    boards.regionOf(doc),
    boards.designOf(doc),
    boards.pluginScripts(),
    boards.ownComponentsCode(d.version.kind === 'published' ? 'published' : 'draft'),
    boards.pageOf(doc),
  ]);
  let shot;
  try {
    shot = await renderer.screenshot({
      html: doc.html,
      plugins,
      data: result.data,
      filters: result.filters,
      tab,
      locale: region.locale,
      currency: region.currency,
      look: doc.look,
      design: design?.tokens ?? null,
      components,
      page,
      theme,
      device,
      block: input.block,
    });
  } catch (err) {
    console.error('[picture]', err instanceof Error ? err.message.split('\n')[0] : err);
    throw new UserError('The dashboard could not be drawn to show it. Try again; if it fails again, work from the document.', 'invalid', 'picture.failed');
  }

  const failed = Object.entries(result.data).flatMap(([source, s]) => ('error' in s ? [{ source, error: s.error }] : []));
  const { errors, overflow, empty } = shot.problems;
  const problems = {
    ...(errors.length ? { components_that_failed: errors } : {}),
    ...(overflow.length ? { wider_than_their_block: overflow } : {}),
    ...(empty.length ? { blocks_without_data: empty } : {}),
    ...(failed.length ? { data_sources_that_failed: failed } : {}),
  };
  return {
    images: shot.images,
    summary: {
      dashboard: d.name,
      title: d.title,
      version: { kind: d.version.kind, number: d.version.number },
      ...(tab !== undefined ? { tab: tabs.find((t) => t.id === tab)?.label ?? tab } : {}),
      ...(input.block !== undefined ? { block: input.block } : {}),
      // A page made outside is drawn here with its own files only: what it loads from other sites is missing.
      ...(page ? { drawn: 'A page made outside the platform, drawn with its own files only: libraries or data it loads from other sites are missing here, though not in the browser once a lead allows them.' } : {}),
      theme,
      device: `${device}, ${device === 'phone' ? 390 : 1280} px wide`,
      ...(design ? { design_system: design.name } : {}),
      filters: 'Each filter at its default value.',
      size_px: { width: shot.width, height: shot.height },
      pictures: shot.tiles.map((t, i) => `Picture ${i + 1}: from ${t.from} to ${t.to} px from the top.`),
      ...(shot.shown < shot.height
        ? { not_shown: `The page is ${shot.height} px tall: the pictures show its top ${shot.shown} px. To see the rest, look at its blocks one by one (block).` }
        : {}),
      problems: Object.keys(problems).length ? problems : 'None found.',
    },
  };
}
