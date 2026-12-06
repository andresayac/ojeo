import { ACCENTS } from './template.js';

/**
 * Design systems: an organization's own colors, type and component styles.
 * A team picks one as the default of its dashboards, and a dashboard may pick
 * another or the platform's own; changing it never changes the content. The
 * frame turns the tokens into the page's style (CSS variables and attributes),
 * so the same page is drawn in any system without being rebuilt.
 *
 * Shared by the server (checking, resolving) and the frame (drawing).
 */

export const DESIGN_FONTS = ['geist', 'system', 'serif', 'mono'] as const;
export type DesignFont = (typeof DESIGN_FONTS)[number];
/** The type of titles and big figures: the platform's, the body's, or a serif. */
export const DESIGN_DISPLAYS = ['space-grotesk', 'body', 'serif'] as const;
export type DesignDisplay = (typeof DESIGN_DISPLAYS)[number];
export const DESIGN_RADII = [4, 6, 8, 12] as const;
export type DesignRadius = (typeof DESIGN_RADII)[number];
/** Cards and figures: a line around them, a soft shadow, or neither. */
export const DESIGN_CARDS = ['border', 'shadow', 'flat'] as const;
export type DesignCards = (typeof DESIGN_CARDS)[number];
/** Table rows: lines between them, or alternate shading. */
export const DESIGN_TABLES = ['lines', 'stripes'] as const;
export type DesignTables = (typeof DESIGN_TABLES)[number];

export const MIN_PALETTE = 3;
export const MAX_PALETTE = 8;

export interface DesignTokens {
  /** The accent for the light theme, #rrggbb; the dark theme's is worked out from it. */
  accent: string;
  /** Colors of chart series, in order, for the light theme; 3 to 8. */
  palette: string[];
  font: DesignFont;
  display: DesignDisplay;
  radius: DesignRadius;
  cards: DesignCards;
  tables: DesignTables;
}

/** Fonts as the browser looks for them. Only Geist and Space Grotesk ship with the frame; the rest are the system's own. */
export const FONT_STACKS: Record<DesignFont, string> = {
  geist: "'Geist Variable', Geist, system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif",
  system: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  serif: "Charter, 'Bitstream Charter', 'Sitka Text', Cambria, Georgia, serif",
  mono: "ui-monospace, 'Cascadia Mono', 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
};
export const DISPLAY_STACKS: Record<Exclude<DesignDisplay, 'body'>, string> = {
  'space-grotesk': "'Space Grotesk', 'Geist Variable', Geist, system-ui, sans-serif",
  serif: FONT_STACKS.serif,
};

/** The platform's chart colors, validated for color vision deficiency; the dark theme has its own. */
export const DEFAULT_PALETTE = {
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
} as const;

/** What a page has without a design system: the platform's own look. */
export const PLATFORM_DESIGN: DesignTokens = {
  accent: ACCENTS.emerald.light[0],
  palette: [...DEFAULT_PALETTE.light],
  font: 'geist',
  display: 'space-grotesk',
  radius: 8,
  cards: 'border',
  tables: 'lines',
};

/** The id a dashboard names to be drawn in the platform's look even where its team has a design system. */
export const PLATFORM_SYSTEM = 'platform';
/** Ids of design systems: lowercase letters, digits and hyphens. */
export const DESIGN_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The page's surfaces in each theme (web/frame/frame.css): the colors are read on them. */
export const SURFACES = {
  light: { bg: '#f4f5f7', surface: '#ffffff', sunken: '#edeff2' },
  dark: { bg: '#0e1013', surface: '#17191e', sunken: '#1f2228' },
} as const;

const HEX = /^#[0-9a-f]{6}$/;

/** A color as #rrggbb in lowercase, or null when it is not one (#abc is widened). */
export function hexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(v)) v = `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  return HEX.test(v) ? v : null;
}

const channels = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
const toHex = (rgb: number[]) => `#${rgb.map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('')}`;

/** a and b mixed: weight of a from 0 to 1. */
export function mix(a: string, b: string, weight: number): string {
  const x = channels(a);
  const y = channels(b);
  return toHex(x.map((c, i) => c * weight + y[i]! * (1 - weight)));
}

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two colors, from 1 to 21. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

/** Text needs 4.5:1; chart marks and lines 3:1. */
export const TEXT_CONTRAST = 4.5;
export const MARK_CONTRAST = 3;

/** The soft background of an accent (chips, highlights) in the light theme. */
const lightSoft = (accent: string) => mix(accent, SURFACES.light.surface, 0.1);
const darkSoft = (accent: string) => mix(accent, SURFACES.dark.surface, 0.18);

/**
 * Why an accent cannot be used, or null when it can: it is text on the page,
 * on its panels and on its own soft background, so it needs 4.5:1 on each.
 */
export function accentProblem(accent: string): { contrast: number } | null {
  const lowest = Math.min(contrast(accent, SURFACES.light.bg), contrast(accent, SURFACES.light.sunken), contrast(accent, lightSoft(accent)));
  return lowest >= TEXT_CONTRAST ? null : { contrast: Math.round(lowest * 100) / 100 };
}

/** Lightens a color toward white, step by step, until it reads well enough on a dark ground. */
function lighten(color: string, ok: (c: string) => boolean): string {
  for (let w = 1; w >= 0.3; w -= 0.05) {
    const c = mix(color, '#ffffff', w);
    if (ok(c)) return c;
  }
  return mix(color, '#ffffff', 0.3);
}

/** The colors a theme draws with: the accent and its soft ground, and the chart series. */
export function themeColors(tokens: DesignTokens, mode: 'light' | 'dark'): { accent: string; accentSoft: string; series: string[] } {
  const known = Object.values(ACCENTS).find((a) => a.light[0] === tokens.accent);
  let accent: string;
  let accentSoft: string;
  if (mode === 'light') {
    accent = tokens.accent;
    accentSoft = known ? known.light[1] : lightSoft(accent);
  } else if (known) {
    [accent, accentSoft] = known.dark;
  } else {
    accent = lighten(tokens.accent, (c) => contrast(c, SURFACES.dark.sunken) >= TEXT_CONTRAST && contrast(c, darkSoft(c)) >= TEXT_CONTRAST);
    accentSoft = darkSoft(accent);
  }
  const series = tokens.palette.map((color, i) => {
    if (mode === 'light') return color;
    // The platform's own colors have their tuned dark versions; others are lightened until they show on the dark ground.
    if (DEFAULT_PALETTE.light[i] === color) return DEFAULT_PALETTE.dark[i]!;
    return contrast(color, SURFACES.dark.surface) >= MARK_CONTRAST ? color : lighten(color, (c) => contrast(c, SURFACES.dark.surface) >= MARK_CONTRAST);
  });
  return { accent, accentSoft, series };
}

/** Why tokens cannot be used: a sentence, and its message code and values for other languages. */
export interface TokenProblem {
  message: string;
  code: string;
  params?: Record<string, string | number>;
}

/**
 * Tokens as someone wrote them (a person, a plugin's theme), checked: every
 * problem is named, with what would be right.
 */
export function readTokens(input: unknown): { tokens: DesignTokens } | { problem: TokenProblem } {
  const problem = (message: string, code: string, params?: Record<string, string | number>) => ({ problem: { message, code, ...(params ? { params } : {}) } });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return problem('Send the design as an object of tokens.', 'design.invalid');
  const v = input as Record<string, unknown>;
  const accent = hexColor(v['accent']);
  if (!accent) return problem('The accent must be a color like #047857.', 'design.accent');
  const low = accentProblem(accent);
  if (low) {
    return problem(`The accent ${accent} is too light to read as text on the page (${low.contrast}:1; it needs 4.5:1). Pick a darker shade.`, 'design.accent_contrast', {
      p1: accent,
      p2: low.contrast,
    });
  }
  const raw = Array.isArray(v['palette']) ? v['palette'] : [];
  const palette = raw.map(hexColor);
  if (raw.length < MIN_PALETTE || raw.length > MAX_PALETTE || palette.some((c) => c === null)) {
    return problem(`The chart palette needs ${MIN_PALETTE} to ${MAX_PALETTE} colors like #257de0.`, 'design.palette', { p1: MIN_PALETTE, p2: MAX_PALETTE });
  }
  if (new Set(palette).size !== palette.length) return problem('Each color of the chart palette must be different.', 'design.palette_repeated');
  const lists = { font: DESIGN_FONTS, display: DESIGN_DISPLAYS, radius: DESIGN_RADII, cards: DESIGN_CARDS, tables: DESIGN_TABLES } as const;
  for (const [name, list] of Object.entries(lists) as [string, readonly (string | number)[]][]) {
    if (!list.includes(v[name] as string | number)) return problem(`"${name}" must be one of: ${list.join(', ')}.`, 'design.token', { p1: name, p2: list.join(', ') });
  }
  return {
    tokens: {
      accent,
      palette: palette as string[],
      font: v['font'] as DesignFont,
      display: v['display'] as DesignDisplay,
      radius: v['radius'] as DesignRadius,
      cards: v['cards'] as DesignCards,
      tables: v['tables'] as DesignTables,
    },
  };
}

const oneOf = <T extends string | number>(list: readonly T[], value: unknown, fallback: T): T => (list.includes(value as T) ? (value as T) : fallback);

/**
 * Tokens as stored or sent: every value that is not valid takes the
 * platform's. Null when there is nothing to read. Checking what a person
 * writes, with reasons, is the server's (design-systems.ts).
 */
export function cleanDesign(value: unknown): DesignTokens | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const accent = hexColor(v['accent']);
  const palette = Array.isArray(v['palette']) ? v['palette'].map(hexColor).filter((c): c is string => c !== null).slice(0, MAX_PALETTE) : [];
  return {
    accent: accent && !accentProblem(accent) ? accent : PLATFORM_DESIGN.accent,
    palette: palette.length >= MIN_PALETTE ? palette : [...PLATFORM_DESIGN.palette],
    font: oneOf(DESIGN_FONTS, v['font'], PLATFORM_DESIGN.font),
    display: oneOf(DESIGN_DISPLAYS, v['display'], PLATFORM_DESIGN.display),
    radius: oneOf(DESIGN_RADII, v['radius'], PLATFORM_DESIGN.radius),
    cards: oneOf(DESIGN_CARDS, v['cards'], PLATFORM_DESIGN.cards),
    tables: oneOf(DESIGN_TABLES, v['tables'], PLATFORM_DESIGN.tables),
  };
}

/** CSS variables a design sets on the page, for a theme; the accent only when the page does not pick its own. */
export function designVariables(tokens: DesignTokens, mode: 'light' | 'dark', withAccent: boolean): Record<string, string> {
  const colors = themeColors(tokens, mode);
  const out: Record<string, string> = {
    '--font': FONT_STACKS[tokens.font],
    '--display': tokens.display === 'body' ? FONT_STACKS[tokens.font] : DISPLAY_STACKS[tokens.display],
    '--radius': `${tokens.radius}px`,
  };
  // Eight series variables, the palette repeated when it has fewer colors.
  for (let i = 0; i < MAX_PALETTE; i++) out[`--s${i + 1}`] = colors.series[i % colors.series.length]!;
  if (withAccent) {
    out['--accent'] = colors.accent;
    out['--accent-soft'] = colors.accentSoft;
  }
  return out;
}
