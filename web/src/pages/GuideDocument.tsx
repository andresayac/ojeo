import { useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { Check, Copy, ExternalLink, Image } from 'lucide-react';
import { parseInline, type MdBlock, type MdSpan } from '../markdown';
import { formatOf, linkTarget, resolveGuidePath, type GuideIndex, type GuideTarget, type OutlineEntry } from '../guideReader';
import { t } from '../i18n';
import { copyText, Icon } from '../ui';

/**
 * A file of a guide drawn for reading: Markdown as headings with anchors,
 * paragraphs, lists, tables, code blocks and quotes; any other format as
 * code with line numbers. Every element that starts a line of the file says
 * which (data-line), so the reader can go to a line a search found. Text
 * that names another file of the guide links to it. Nothing is drawn as HTML.
 */

export interface DocLinks {
  /** The file the document is: paths in it are relative to it. */
  from: string;
  index: GuideIndex;
  /** The address a file opens at, for its link (opening it in a new tab works too). */
  urlOf: (path: string) => string;
  /** Opens a file of the guide (maybe at a section), or shows a folder in the tree. */
  open: (target: GuideTarget) => void;
  /** Goes to a section of this document, by its anchor ("refunds", "3-returns"). */
  goTo: (anchor: string) => void;
}

/** A plain click: one with a key held, or another button, does what the browser does with a link. */
const plainClick = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

/** A link to a file or folder of the guide. A folder has no page of its own: it opens in the tree. */
function GuideLink({ target, links, children }: { target: GuideTarget; links: DocLinks; children: ReactNode }) {
  if (target.kind === 'folder') {
    return (
      <button type="button" className="md-link guide-link" title={t('team.guides.reader.showFolder', { folder: `${target.path}/` })} onClick={() => links.open(target)}>
        {children}
      </button>
    );
  }
  return (
    <a
      className="md-link guide-link"
      href={links.urlOf(target.path)}
      onClick={(e) => {
        if (!plainClick(e)) return;
        e.preventDefault();
        links.open(target);
      }}
    >
      {children}
    </a>
  );
}

/** Bold, italic, code and links in a line. Inside a link's words (linked false), nothing links again. */
export function Inline({ text, links, linked = true }: { text: string; links: DocLinks; linked?: boolean }) {
  return (
    <>
      {parseInline(text).map((span, i) => (
        <Span key={i} span={span} links={links} linked={linked} />
      ))}
    </>
  );
}

function Span({ span, links, linked }: { span: MdSpan; links: DocLinks; linked: boolean }) {
  switch (span.kind) {
    case 'text':
      return <>{span.text}</>;
    case 'strong':
      return (
        <strong>
          <Inline text={span.text} links={links} linked={linked} />
        </strong>
      );
    case 'em':
      return (
        <em>
          <Inline text={span.text} links={links} linked={linked} />
        </em>
      );
    case 'code': {
      const code = <code className="md-inline-code">{span.text}</code>;
      const target = linked ? resolveGuidePath(span.text, links.from, links.index) : null;
      return target ? (
        <GuideLink target={target} links={links}>
          {code}
        </GuideLink>
      ) : (
        code
      );
    }
    case 'link': {
      const words = (
        <>
          {span.image && <Icon icon={Image} className="md-link-ico" />}
          <Inline text={span.text} links={links} linked={false} />
        </>
      );
      const target = linked ? linkTarget(span, links.from, links.index) : null;
      // Unsafe or unknown addresses (javascript:, data:, a file the guide does not have): just the words.
      if (!target) return words;
      if (target.kind === 'web') {
        return (
          <a className="md-link" href={target.href} target="_blank" rel="noopener noreferrer">
            {words}
            <Icon icon={ExternalLink} className="md-link-ico" />
          </a>
        );
      }
      if (target.kind === 'anchor') {
        return (
          <a
            className="md-link"
            href={`#${target.anchor}`}
            onClick={(e) => {
              if (!plainClick(e)) return;
              e.preventDefault();
              links.goTo(target.anchor);
            }}
          >
            {words}
          </a>
        );
      }
      return (
        <GuideLink target={target} links={links}>
          {words}
        </GuideLink>
      );
    }
  }
}

/** The blocks of a Markdown document. ids gives each heading's anchor, by the line it is on. */
export function MarkdownBody({ blocks, ids, links }: { blocks: MdBlock[]; ids: Map<number, OutlineEntry>; links: DocLinks }) {
  return (
    <>
      {blocks.map((b, i) => (
        <Block key={i} block={b} ids={ids} links={links} />
      ))}
    </>
  );
}

function Block({ block: b, ids, links }: { block: MdBlock; ids: Map<number, OutlineEntry>; links: DocLinks }) {
  switch (b.kind) {
    case 'heading': {
      const entry = ids.get(b.line);
      // The page's own title is the h1: a document's headings sit one level under it.
      const Tag = `h${Math.min(b.level + 1, 6)}` as 'h2';
      return (
        <Tag id={entry?.id} className={`md-h md-h${b.level}`} data-line={b.line}>
          <Inline text={b.text} links={links} />
          {entry && (
            <a
              className="md-anchor"
              href={`#${entry.id}`}
              aria-label={t('team.guides.reader.anchor', { section: entry.text })}
              onClick={(e) => {
                e.preventDefault();
                links.goTo(entry.id.slice(3));
              }}
            >
              #
            </a>
          )}
        </Tag>
      );
    }
    case 'paragraph':
      // Lines of a paragraph run on: in Markdown a line break inside one is a space.
      return (
        <p data-line={b.line}>
          <Inline text={b.lines.join(' ')} links={links} />
        </p>
      );
    case 'list': {
      const items = b.items.map((item, j) => (
        <li key={j} data-line={item.line}>
          <Inline text={item.text.replace(/\n/g, ' ')} links={links} />
          {item.children.length > 0 && <MarkdownBody blocks={item.children} ids={ids} links={links} />}
        </li>
      ));
      return b.ordered ? (
        <ol start={b.start} data-line={b.line}>
          {items}
        </ol>
      ) : (
        <ul data-line={b.line}>{items}</ul>
      );
    }
    case 'table':
      return (
        <div className="md-table-wrap" data-line={b.line} tabIndex={0} role="region" aria-label={t('team.guides.reader.table')}>
          <table className="md-table">
            <thead>
              <tr>
                {b.head.map((h, j) => (
                  <th key={j} style={{ textAlign: b.align[j] ?? 'left' }}>
                    <Inline text={h} links={links} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((row, r) => (
                // The head and the line under it come first: row r is on line + 2 + r.
                <tr key={r} data-line={b.line + 2 + r}>
                  {b.head.map((_h, j) => (
                    <td key={j} className={b.align[j] === 'right' ? 'num' : undefined} style={b.align[j] ? { textAlign: b.align[j]! } : undefined}>
                      <Inline text={row[j] ?? ''} links={links} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'code':
      return <CodeBlock block={b} />;
    case 'quote':
      return (
        <blockquote className="md-quote" data-line={b.line}>
          <MarkdownBody blocks={b.blocks} ids={ids} links={links} />
        </blockquote>
      );
    case 'rule':
      return <hr className="md-rule" data-line={b.line} />;
  }
}

/** A button that copies some text and says so for a moment. */
export function CopyTextButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={className ?? 'btn btn-small btn-ghost'}
      title={label}
      onClick={() =>
        void copyText(text).then((ok) => {
          if (!ok) return;
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        })
      }
    >
      <Icon icon={done ? Check : Copy} />
      <span className="btn-text">{done ? t('team.guides.reader.copied') : label}</span>
    </button>
  );
}

/** A fenced code block: its language, a copy button, and its lines (each with the line of the file it is on). */
function CodeBlock({ block }: { block: Extract<MdBlock, { kind: 'code' }> }) {
  const lines = block.text.split('\n');
  const language = block.lang ? formatOf(`x.${block.lang}`) || block.lang : '';
  return (
    <figure className="md-code" data-line={block.line}>
      <figcaption className="md-code-head">
        <span className="md-code-lang">{language}</span>
        <CopyTextButton text={block.text} label={t('team.guides.reader.copyCode')} className="btn btn-small btn-ghost md-code-copy" />
      </figcaption>
      <pre tabIndex={0}>
        <code>
          {lines.map((line, k) => (
            <span key={k} className="code-line" data-line={block.line + 1 + k}>
              {line}
            </span>
          ))}
        </code>
      </pre>
    </figure>
  );
}

/** A file that is not Markdown (SQL, a script, data, plain text): its lines, numbered. */
export function CodeDocument({ text, path }: { text: string; path: string }) {
  const lines = text.split('\n');
  return (
    <div className="code-view" role="region" aria-label={path} tabIndex={0}>
      <pre style={{ '--ln': `${String(lines.length).length}ch` } as CSSProperties}>
        <code>
          {lines.map((line, i) => (
            <span key={i} className="code-line numbered" data-line={i + 1}>
              <span className="code-ln" aria-hidden="true">
                {i + 1}
              </span>
              {line}
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
}

/** The element a line of the document is drawn in: the last one, in order, that starts on that line or before it. */
export function lineElement(root: HTMLElement, line: number): HTMLElement | null {
  let best: HTMLElement | null = null;
  // In document order the lines never go down (a block comes before what is inside it), so the search stops early.
  for (const el of root.querySelectorAll<HTMLElement>('[data-line]')) {
    if (Number(el.dataset['line']) > line) break;
    best = el;
  }
  return best;
}
