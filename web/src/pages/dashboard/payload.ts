import { useMemo, useRef } from 'react';
import type { DashboardData, DesignSystemInfo, DesignTokens, Look } from '../../api';

export interface FramePayload {
  html: string;
  data: DashboardData['data'];
  filters: DashboardData['filters'];
  theme: 'light' | 'dark';
  locale: string;
  tab?: string;
  /** Blocks to mark as just changed by the assistant. */
  highlight?: string[];
  /** Format, accent and density of the page. */
  look?: Look;
  /** Tokens of the design system it is drawn with; left out: the platform's look. */
  design?: DesignTokens;
  /** Currency of the money formats. */
  currency?: string;
  /** The data is on its way: the frame draws the blocks with placeholders. */
  skeleton?: boolean;
  /** The version drawn: the frame names it in every edit, so a text edit applies to the page it was typed on. */
  rev?: number;
}

/** What a page needs to be drawn: a dashboard, or what a share link shows of one. */
export interface FramePage {
  frame_html: string;
  locale: string;
  currency: string;
  doc: { look?: Look };
  /** The design system it is drawn with; null or left out: the platform's look. */
  design?: DesignSystemInfo | null;
}

/** Data for the page, with the tab and the version it was read for. */
export type PageData = DashboardData & { tab?: string | undefined; version?: string | undefined };

/** What the frame draws while a dashboard's first data loads: its blocks, without numbers. */
export function skeletonPayload(dash: FramePage, theme: 'light' | 'dark', tab?: string): FramePayload {
  return {
    html: dash.frame_html,
    data: {},
    filters: {},
    theme,
    locale: dash.locale,
    ...(tab ? { tab } : {}),
    ...(dash.doc.look ? { look: dash.doc.look } : {}),
    ...(dash.design ? { design: dash.design.tokens } : {}),
    currency: dash.currency,
    skeleton: true,
  };
}

/**
 * What the frame is asked to draw. Each new payload rebuilds the page and every
 * chart in the frame (and forgets how a table was sorted), so a new one is made
 * only when what is drawn changes: the page, its data, the theme, the marked
 * blocks. Waiting for data, or a reload that brings the same page, sends nothing.
 * Data read for another version than the page on screen is not drawn with it:
 * the frame keeps what it has until the matching data comes.
 */
export function useFramePayload(
  page: FramePage | null,
  data: PageData | null,
  o: { theme: 'light' | 'dark'; loading: boolean; tab?: string | undefined; version?: string | undefined; rev?: number | undefined; highlight?: string[] | undefined },
): FramePayload | null {
  // The page by what is drawn of it, not by the object: a page read again unchanged makes no new payload.
  const hasPage = page !== null;
  const html = page?.frame_html ?? '';
  const locale = page?.locale ?? '';
  const currency = page?.currency ?? '';
  const lookKey = page?.doc.look ? JSON.stringify(page.doc.look) : '';
  const designKey = page?.design ? JSON.stringify(page.design.tokens) : '';
  const current = data && (o.version === undefined || data.version === o.version) ? data : null;
  const highlightKey = (o.highlight ?? []).join('\n');
  const { theme, tab, rev } = o;
  const drawn = useMemo<FramePayload | null>(() => {
    if (!hasPage || !current) return null;
    const look = lookKey ? (JSON.parse(lookKey) as Look) : undefined;
    const highlight = highlightKey ? highlightKey.split('\n') : [];
    return {
      html,
      data: current.data,
      filters: current.filters,
      theme,
      locale,
      ...(current.tab ? { tab: current.tab } : {}),
      ...(highlight.length ? { highlight } : {}),
      ...(look ? { look } : {}),
      ...(designKey ? { design: JSON.parse(designKey) as DesignTokens } : {}),
      currency,
      ...(rev !== undefined ? { rev } : {}),
    };
  }, [hasPage, html, locale, currency, lookKey, designKey, current, theme, highlightKey, rev]);
  const waiting = !data && o.loading;
  const skeleton = useMemo<FramePayload | null>(() => {
    if (!hasPage || !waiting) return null;
    const look = lookKey ? (JSON.parse(lookKey) as Look) : undefined;
    const design = designKey ? { id: '', name: '', tokens: JSON.parse(designKey) as DesignTokens } : null;
    return skeletonPayload({ frame_html: html, locale, currency, doc: look ? { look } : {}, design }, theme, tab);
  }, [hasPage, html, locale, currency, lookKey, designKey, theme, tab, waiting]);
  const last = useRef<FramePayload | null>(null);
  if (drawn) last.current = drawn;
  return drawn ?? (data ? last.current : skeleton);
}

/** An entry of a record the page wrote (its data sources, its detail lists), by its own name only. */
export function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** The frame's wrapper: placeholders while the first data loads, the page softened while new data comes. */
export function frameWrapClass(loading: boolean, hasData: boolean): string {
  if (loading) return hasData ? 'frame-wrap is-refreshing' : 'frame-wrap is-waiting';
  return hasData ? 'frame-wrap' : 'frame-wrap is-empty';
}
