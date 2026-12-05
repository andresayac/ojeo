import { kindOf } from '../SelectionCard';

export const WIDTHS = ['full', 'two-thirds', 'half', 'third', 'quarter'] as const;
export type Width = (typeof WIDTHS)[number];

/** A block of the page as the outline lists it. */
export interface OutlineBlock {
  name: string;
  label: string;
  kind: string;
  width: Width;
  tab: string | null;
  /** What it measures and how to read it (data-description). */
  description: string | null;
}

/** The blocks of a page, in order, read from its markup without running anything in it. */
export function outlineOf(html: string): OutlineBlock[] {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const out: OutlineBlock[] = [];
  for (const el of Array.from(doc.body.children)) {
    const name = el.getAttribute('data-block');
    if (el.tagName.toLowerCase() !== 'section' || !name) continue;
    const heading = el.querySelector('h1, h2, h3, h4')?.textContent?.replace(/\s+/g, ' ').trim();
    const custom = Array.from(el.querySelectorAll('*')).find((x) => x.tagName.includes('-'))?.tagName.toLowerCase();
    const plain = el.querySelector('table') ? 'table' : el.querySelector('ul, ol') ? 'ul' : 'p';
    const width = el.getAttribute('data-width');
    out.push({
      name,
      label: heading || name,
      kind: kindOf(custom ?? plain),
      width: (WIDTHS as readonly string[]).includes(width ?? '') ? (width as Width) : 'full',
      tab: el.getAttribute('data-tab'),
      description: el.getAttribute('data-description')?.trim() || null,
    });
  }
  return out;
}
