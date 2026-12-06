import type { PageFormat } from '../../../src/shared/template';
import type { LayoutBlock } from '../api';
import { t, type MessageKey } from '../i18n';

/**
 * A template's page in a thumbnail: its blocks with their widths and what each
 * one shows (key figures, a chart, a table, text). Drawn from the shape of the
 * page alone, so it shows no data, whoever it is offered to.
 */

const SPAN = { full: 12, 'two-thirds': 8, half: 6, third: 4, quarter: 3 } as const;
/** The glyph of each kind: a few marks, as many as it needs. */
const MARKS = { figures: 3, chart: 5, table: 3, text: 2 } as const;

export function Wireframe({ blocks }: { blocks: LayoutBlock[] }) {
  const said = blocks.map((b) => (b.label ? `${b.label} (${t(`tpl.kind.${b.kind}` as MessageKey)})` : t(`tpl.kind.${b.kind}` as MessageKey))).join(', ');
  return (
    <span className="wireframe" role="img" aria-label={t('tpl.layout', { blocks: said })}>
      {blocks.map((b, i) => (
        <span key={i} className={`wf-block wf-${b.kind}`} style={{ gridColumn: `span ${SPAN[b.width]}` }}>
          {Array.from({ length: MARKS[b.kind] }, (_, j) => (
            <i key={j} />
          ))}
        </span>
      ))}
    </span>
  );
}

/** The common layouts the wizard offers, drawn the same way as the team's templates. */
export const STARTER_LAYOUTS: Record<string, LayoutBlock[]> = {
  overview: [
    { label: '', width: 'full', kind: 'figures' },
    { label: '', width: 'full', kind: 'chart' },
    { label: '', width: 'full', kind: 'table' },
  ],
  funnel: [
    { label: '', width: 'full', kind: 'chart' },
    { label: '', width: 'full', kind: 'table' },
  ],
  ranking: [
    { label: '', width: 'half', kind: 'chart' },
    { label: '', width: 'half', kind: 'table' },
  ],
  review: [
    { label: '', width: 'full', kind: 'text' },
    { label: '', width: 'full', kind: 'figures' },
    { label: '', width: 'full', kind: 'chart' },
    { label: '', width: 'full', kind: 'text' },
  ],
  highlights: [
    { label: '', width: 'full', kind: 'text' },
    { label: '', width: 'half', kind: 'figures' },
    { label: '', width: 'half', kind: 'figures' },
    { label: '', width: 'full', kind: 'chart' },
  ],
};

/** The format a common layout is written in, when it is not a panel. */
export const STARTER_FORMATS: Record<string, PageFormat | undefined> = {
  review: 'report',
  highlights: 'short',
};
