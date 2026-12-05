import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown } from '../web/src/markdown.js';

/** The assistant's answers, as the chat panel reads them. Examples come from real answers. */

describe('markdown in the assistant panel', () => {
  it('reads a table with alignment, bold cells and a list after it', () => {
    const text = [
      'Los 3 días con más ventas de **noviembre de 2026**:',
      '',
      '| # | Día | Ventas válidas | Ingreso |',
      '|---|---|---:|---:|',
      '| 🥇 | **Martes 3 de noviembre** | **213** | 37.567,25 € |',
      '| 🥈 | Martes 24 de noviembre | 206 | 34.694,25 € |',
      '',
      '- **El 3 de noviembre fue el mejor día**.',
      '- Los sábados bajan a unas 25–36.',
    ].join('\n');
    const blocks = parseMarkdown(text);
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'table', 'list']);
    const table = blocks[1] as Extract<(typeof blocks)[number], { kind: 'table' }>;
    expect(table.head).toEqual(['#', 'Día', 'Ventas válidas', 'Ingreso']);
    expect(table.align).toEqual([null, null, 'right', 'right']);
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]![1]).toBe('**Martes 3 de noviembre**');
  });

  it('aligns right the columns that only hold numbers', () => {
    const text = ['| Día | Ventas | Ingreso | Nota |', '|---|---|---|---|', '| Martes 3 | **213** | 37.567,25 € | 12 % más |', '| Martes 24 | 206 | 34.694,25 € | igual |'].join('\n');
    const table = parseMarkdown(text)[0] as Extract<ReturnType<typeof parseMarkdown>[number], { kind: 'table' }>;
    expect(table.align).toEqual([null, 'right', 'right', null]);
  });

  it('keeps the numbering of a list split by blank lines, with nested items', () => {
    const text = [
      'Antes de calcularlo necesito confirmar dos cosas:',
      '',
      '1. **¿Con qué métrica?**',
      '   - **Ventas válidas** (pedidos que cumplen la regla)',
      '   - **Ingreso** (€ de esas ventas)',
      '',
      '2. **¿En qué periodo?** El tablero muestra **este mes**.',
      '',
      'Si no tienes preferencia, lo calculo con noviembre.',
    ].join('\n');
    const blocks = parseMarkdown(text);
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'list', 'paragraph']);
    const list = blocks[1] as Extract<(typeof blocks)[number], { kind: 'list' }>;
    expect(list).toMatchObject({ ordered: true, start: 1 });
    expect(list.items.map((i) => i.text)).toEqual(['**¿Con qué métrica?**', '**¿En qué periodo?** El tablero muestra **este mes**.']);
    const nested = list.items[0]!.children[0] as Extract<(typeof blocks)[number], { kind: 'list' }>;
    expect(nested.ordered).toBe(false);
    expect(nested.items.map((i) => i.text)).toEqual(['**Ventas válidas** (pedidos que cumplen la regla)', '**Ingreso** (€ de esas ventas)']);
  });

  it('starts a numbered list where the text starts it, and reads headings', () => {
    const blocks = parseMarkdown('## Resumen\n\n3. Tercero\n4. Cuarto');
    expect(blocks[0]).toEqual({ kind: 'heading', level: 2, text: 'Resumen', line: 1 });
    expect(blocks[1]).toMatchObject({ kind: 'list', ordered: true, start: 3 });
  });

  it('keeps a line that only looks like a table as text', () => {
    expect(parseMarkdown('| not a table')).toEqual([{ kind: 'paragraph', lines: ['| not a table'], line: 1 }]);
  });

  it('reads bold, italic and code, and leaves the rest as plain text', () => {
    expect(parseInline('Pulsa `Deshacer` si **no** te _convence_, snake_case_name.')).toEqual([
      { kind: 'text', text: 'Pulsa ' },
      { kind: 'code', text: 'Deshacer' },
      { kind: 'text', text: ' si ' },
      { kind: 'strong', text: 'no' },
      { kind: 'text', text: ' te ' },
      { kind: 'em', text: 'convence' },
      { kind: 'text', text: ', snake_case_name.' },
    ]);
  });
});
