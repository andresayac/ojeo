import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown, plainText, webAddress, type MdBlock } from '../../web/src/markdown';

/**
 * The Markdown the guide reader draws: code fences, six heading levels,
 * quotes, rules and links, each block with the line it starts on; and the
 * assistant's answers in the chat, which read as they always did.
 */

type Of<K extends MdBlock['kind']> = Extract<MdBlock, { kind: K }>;
const kinds = (blocks: MdBlock[]) => blocks.map((b) => b.kind);

describe('code fences', () => {
  it('keep their lines as written, with the language after the fence', () => {
    const blocks = parseMarkdown(['Run this:', '', '```sql', 'SELECT *', '  FROM orders  -- # not a heading', '', '| not | a table |', '```', 'After.'].join('\n'));
    expect(kinds(blocks)).toEqual(['paragraph', 'code', 'paragraph']);
    expect(blocks[1]).toEqual({ kind: 'code', lang: 'sql', text: 'SELECT *\n  FROM orders  -- # not a heading\n\n| not | a table |', line: 3 });
    expect(blocks[2]).toMatchObject({ lines: ['After.'], line: 9 });
  });

  it('close only with the same mark, at least as long; tildes work, and an open fence runs to the end', () => {
    const blocks = parseMarkdown('~~~~python extra words\nprint("```")\n~~~\nstill code\n~~~~\n\n```\nopen to the end\n## no heading');
    expect(blocks[0]).toEqual({ kind: 'code', lang: 'python', text: 'print("```")\n~~~\nstill code', line: 1 });
    expect(blocks[1]).toEqual({ kind: 'code', lang: '', text: 'open to the end\n## no heading', line: 7 });
  });

  it('stay inside a list item, without the item’s indentation', () => {
    const list = parseMarkdown('1. Run:\n   ```sh\n   ./check.sh\n     --all\n   ```\n2. Read the output').at(0) as Of<'list'>;
    expect(list.items.map((i) => i.text)).toEqual(['Run:', 'Read the output']);
    expect(list.items[0]!.children).toEqual([{ kind: 'code', lang: 'sh', text: './check.sh\n  --all', line: 2 }]);
    expect(list.items[1]!.line).toBe(6);
  });

  it('are not inline code on one line', () => {
    expect(kinds(parseMarkdown('```inline``` text'))).toEqual(['paragraph']);
  });
});

describe('headings, quotes and rules', () => {
  it('keep the level of each heading', () => {
    const blocks = parseMarkdown('# One\n## Two ##\n###### Six\n####### seven is text\n#hashtag');
    expect(blocks.slice(0, 3)).toEqual([
      { kind: 'heading', level: 1, text: 'One', line: 1 },
      { kind: 'heading', level: 2, text: 'Two', line: 2 },
      { kind: 'heading', level: 6, text: 'Six', line: 3 },
    ]);
    expect(blocks[3]).toEqual({ kind: 'paragraph', lines: ['####### seven is text', '#hashtag'], line: 4 });
  });

  it('read a line of text underlined with === or --- as a heading', () => {
    const blocks = parseMarkdown('Overview\n========\nIntro\n\nRules\n---\n- item\n---\n\n==');
    expect(blocks).toEqual([
      { kind: 'heading', level: 1, text: 'Overview', line: 1 },
      { kind: 'paragraph', lines: ['Intro'], line: 3 },
      { kind: 'heading', level: 2, text: 'Rules', line: 5 },
      expect.objectContaining({ kind: 'list', line: 7 }),
      { kind: 'rule', line: 8 },
      { kind: 'paragraph', lines: ['=='], line: 10 },
    ]);
  });

  it('read a quote as blocks of its own, with the lines they are on', () => {
    const blocks = parseMarkdown('Before\n\n> A **rule** to keep.\n> - one\n> - two\n>\n> ## Inside\nAfter');
    expect(kinds(blocks)).toEqual(['paragraph', 'quote', 'paragraph']);
    const quote = blocks[1] as Of<'quote'>;
    expect(quote.line).toBe(3);
    expect(kinds(quote.blocks)).toEqual(['paragraph', 'list', 'heading']);
    expect(quote.blocks[0]).toMatchObject({ lines: ['A **rule** to keep.'], line: 3 });
    expect((quote.blocks[1] as Of<'list'>).items.map((i) => i.line)).toEqual([4, 5]);
    expect(quote.blocks[2]).toMatchObject({ level: 2, line: 7 });
  });

  it('read ---, *** and _ _ _ as rules, not as list items or text', () => {
    const blocks = parseMarkdown('Text\n\n---\n* * *\n- item\n___');
    expect(kinds(blocks)).toEqual(['paragraph', 'rule', 'rule', 'list', 'rule']);
    expect(blocks.map((b) => b.line)).toEqual([1, 3, 4, 5, 6]);
    expect(kinds(parseMarkdown('--'))).toEqual(['paragraph']);
  });

  it('turn a YAML header into a code block when asked, and keep the lines after it', () => {
    const text = '---\nname: rules\ndescription: x\n---\n# Rules\nText';
    const blocks = parseMarkdown(text, { frontMatter: true });
    expect(blocks[0]).toEqual({ kind: 'code', lang: 'yaml', text: 'name: rules\ndescription: x', line: 1 });
    expect(blocks[1]).toEqual({ kind: 'heading', level: 1, text: 'Rules', line: 5 });
    expect(blocks[2]).toMatchObject({ kind: 'paragraph', line: 6 });
    // Without the option (the chat), the same text is a rule, a paragraph and a rule.
    expect(kinds(parseMarkdown(text)).slice(0, 3)).toEqual(['rule', 'paragraph', 'rule']);
  });

  it('give every block, list item and table its first line', () => {
    const blocks = parseMarkdown('Intro\nstill intro\n\n| A | B |\n|---|--:|\n| x | 1 |\n| y | 2 |\n\n- a\n  - b\n- c');
    expect(blocks.map((b) => [b.kind, b.line])).toEqual([
      ['paragraph', 1],
      ['table', 4],
      ['list', 9],
    ]);
    const list = blocks[2] as Of<'list'>;
    expect(list.items.map((i) => i.line)).toEqual([9, 11]);
    expect((list.items[0]!.children[0] as Of<'list'>).items[0]!.line).toBe(10);
  });
});

describe('links', () => {
  it('read [words](address) and pictures, which are only linked to', () => {
    expect(parseInline('See [the rules](references/rules.md#refunds) and ![a chart](https://example.com/c.png).')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', text: 'the rules', href: 'references/rules.md#refunds' },
      { kind: 'text', text: ' and ' },
      { kind: 'link', text: 'a chart', href: 'https://example.com/c.png', image: true },
      { kind: 'text', text: '.' },
    ]);
    expect(parseInline('[`rules.md`](rules.md)')).toEqual([{ kind: 'link', text: '`rules.md`', href: 'rules.md' }]);
    // Parentheses in pairs belong to the address; the one after it is text.
    expect(parseInline('(see [Revenue](https://en.wikipedia.org/wiki/Revenue_(accounting)))')).toEqual([
      { kind: 'text', text: '(see ' },
      { kind: 'link', text: 'Revenue', href: 'https://en.wikipedia.org/wiki/Revenue_(accounting)' },
      { kind: 'text', text: ')' },
    ]);
  });

  it('leave brackets that are not links as text', () => {
    expect(parseInline('[draft] (not a link) and [x]( spaced )')).toEqual([{ kind: 'text', text: '[draft] (not a link) and [x]( spaced )' }]);
    expect(parseInline('Use `[x](y)` as written')).toEqual([
      { kind: 'text', text: 'Use ' },
      { kind: 'code', text: '[x](y)' },
      { kind: 'text', text: ' as written' },
    ]);
  });

  it('open only web pages: any other address is no address', () => {
    expect(webAddress('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(webAddress('HTTP://example.com')).toBe('http://example.com/');
    for (const bad of ['javascript:alert(1)', 'JavaScript:void(0)', 'data:text/html;base64,PGI+', 'mailto:a@example.com', '//example.com', 'vbscript:x', 'http:/broken', 'rules.md']) {
      expect(webAddress(bad)).toBeNull();
    }
  });

  it('read long lines of brackets, stars and backticks in time that grows with the line', () => {
    const nasty = ['['.repeat(40_000), '[a]('.repeat(10_000), '*'.repeat(40_000), '`'.repeat(40_000), '_a'.repeat(20_000), '](x'.repeat(10_000)];
    const started = performance.now();
    for (const line of nasty) {
      parseInline(line);
      parseMarkdown(line);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('read a table, or a paragraph after a blank line, inside a list item as blocks of the item', () => {
    const text = [
      '- **Processes** on each server:',
      '',
      '  | Process | What it does |',
      '  |---|---|',
      '  | `sync` | Copies orders. |',
      '  | `report` | Builds the report; see `rules.md`. |',
      '',
      '  Watchers restart a process that stops writing.',
      '- **Queues**:',
      '  continued on the next line.',
    ].join('\n');
    const list = parseMarkdown(text)[0] as Of<'list'>;
    expect(list.items.map((i) => i.text)).toEqual(['**Processes** on each server:', '**Queues**:\ncontinued on the next line.']);
    const [table, paragraph] = list.items[0]!.children;
    expect((table as Of<'table'>).rows).toEqual([['`sync`', 'Copies orders.'], ['`report`', 'Builds the report; see `rules.md`.']]);
    expect(table!.line).toBe(3);
    expect((paragraph as Of<'paragraph'>).lines).toEqual(['Watchers restart a process that stops writing.']);
    expect(paragraph!.line).toBe(8);
  });

  it('give a heading’s words without its marks', () => {
    expect(plainText('3. **Valid** orders in `sql/` and [rules](r.md)')).toBe('3. Valid orders in sql/ and rules');
  });
});

describe('the assistant’s answers in the chat', () => {
  it('read as before: paragraphs, headings, nested lists and tables', () => {
    const text = [
      '## Resumen',
      '',
      'Las ventas de **noviembre** subieron un 12 %:',
      '',
      '| Semana | Ventas |',
      '|---|---:|',
      '| Primera | 213 |',
      '',
      '1. **¿Con qué métrica?**',
      '   - Ventas válidas',
      '2. ¿En qué periodo?',
      '',
      'Si no tienes preferencia, uso `noviembre` y _ventas_.',
    ].join('\n');
    const blocks = parseMarkdown(text);
    expect(kinds(blocks)).toEqual(['heading', 'paragraph', 'table', 'list', 'paragraph']);
    expect(blocks[0]).toEqual({ kind: 'heading', level: 2, text: 'Resumen', line: 1 });
    expect((blocks[2] as Of<'table'>).align).toEqual([null, 'right']);
    const list = blocks[3] as Of<'list'>;
    expect(list.items.map((i) => i.text)).toEqual(['**¿Con qué métrica?**', '¿En qué periodo?']);
    expect((list.items[0]!.children[0] as Of<'list'>).items[0]!.text).toBe('Ventas válidas');
    expect(parseInline((blocks[4] as Of<'paragraph'>).lines[0]!).map((s) => s.kind)).toEqual(['text', 'code', 'text', 'em', 'text']);
  });
});
