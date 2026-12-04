import { inflateRawSync } from 'node:zlib';
import { UserError } from './errors.js';

/**
 * Files a person attaches for the assistant to read, such as a report they
 * already receive and want rebuilt with the team's data. Images and PDFs go
 * to the model as they are; spreadsheets (Excel, CSV) as text.
 */

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** The API reads images up to this size. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Text of a spreadsheet the model reads at most. */
export const MAX_TEXT_CHARS = 60_000;
/** Files attached to one message at most. */
export const MAX_FILES_PER_MESSAGE = 3;

const MAX_UNZIPPED_BYTES = 40 * 1024 * 1024;
const MAX_ROWS_PER_SHEET = 300;
const MAX_COLUMNS = 100;
const MAX_SHEETS = 8;

export type FileKind = 'image' | 'pdf' | 'text';

export interface ReadFile {
  name: string;
  media_type: string;
  kind: FileKind;
  /** Bytes of the file as uploaded. */
  size: number;
  /** base64 for images and PDFs, the text itself for spreadsheets. */
  data: string;
}

const tooLarge = (max: string) => new UserError(`The file is too large (at most ${max}).`, 'invalid', 'file.too_large', { max });
const unreadable = () => new UserError('The file could not be read. Save it again and try once more.', 'invalid', 'file.unreadable');

function startsWith(bytes: Uint8Array, ...values: number[]): boolean {
  return values.every((v, i) => bytes[i] === v);
}

/** What kind of file the bytes are: from their first bytes, not from the name or the type the browser says. */
function sniff(bytes: Uint8Array): string | null {
  if (startsWith(bytes, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (startsWith(bytes, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (startsWith(bytes, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (startsWith(bytes, 0x52, 0x49, 0x46, 0x46) && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  if (startsWith(bytes, 0x25, 0x50, 0x44, 0x46)) return 'application/pdf';
  if (startsWith(bytes, 0x50, 0x4b, 0x03, 0x04)) return 'application/zip';
  return null;
}

/** Reads an uploaded file into what the model can take, or explains why not. */
export function readUpload(rawName: string, bytes: Uint8Array): ReadFile {
  const name = (rawName.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200) || 'file';
  if (!bytes.length) throw new UserError('The file is empty.', 'invalid', 'file.empty');
  if (bytes.length > MAX_UPLOAD_BYTES) throw tooLarge('10 MB');
  const type = sniff(bytes);
  const base64 = () => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  if (type?.startsWith('image/')) {
    if (bytes.length > MAX_IMAGE_BYTES) throw tooLarge('5 MB');
    return { name, media_type: type, kind: 'image', size: bytes.length, data: base64() };
  }
  if (type === 'application/pdf') return { name, media_type: type, kind: 'pdf', size: bytes.length, data: base64() };
  if (type === 'application/zip') {
    return { name, media_type: 'text/plain', kind: 'text', size: bytes.length, data: clipText(workbookText(name, Buffer.from(bytes))) };
  }
  if (/\.(csv|tsv|txt)$/i.test(name)) {
    if (bytes.includes(0)) throw unreadable();
    const text = new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
    return { name, media_type: 'text/plain', kind: 'text', size: bytes.length, data: clipText(`File "${name}":\n${text}`) };
  }
  throw new UserError('Attach an image (PNG, JPEG, GIF or WebP), a PDF, an Excel workbook (.xlsx) or a CSV file.', 'invalid', 'file.unsupported');
}

function clipText(text: string): string {
  if (text.length <= MAX_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_TEXT_CHARS)}\n[Cut: ${text.length - MAX_TEXT_CHARS} more characters.]`;
}

// ---------------------------------------------------------------- Excel

/** Entries a workbook may list in its zip directory; real ones have a few dozen. */
const MAX_ZIP_ENTRIES = 10_000;

interface ZipEntry {
  method: number;
  packed: number;
  local: number;
}

/** The directory of a zip archive: where each file's bytes are, without unpacking anything. */
function zipDirectory(buf: Buffer): Map<string, ZipEntry> {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw unreadable();
  const count = buf.readUInt16LE(end + 10);
  if (count > MAX_ZIP_ENTRIES) throw unreadable();
  let p = buf.readUInt32LE(end + 16);
  const entries = new Map<string, ZipEntry>();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw unreadable();
    const nameLength = buf.readUInt16LE(p + 28);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLength);
    // Two entries with one name: a well-formed workbook never has them.
    if (entries.has(name)) throw unreadable();
    entries.set(name, { method: buf.readUInt16LE(p + 10), packed: buf.readUInt32LE(p + 20), local: buf.readUInt32LE(p + 42) });
    p += 46 + nameLength + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return entries;
}

/**
 * Unpacks the named files of a zip archive. The limit counts the bytes really
 * produced, never the sizes the archive declares, which a crafted file can fake.
 */
function unzip(buf: Buffer, names: readonly string[], budget = { left: MAX_UNZIPPED_BYTES }): Map<string, Buffer> {
  try {
    const directory = zipDirectory(buf);
    const out = new Map<string, Buffer>();
    for (const name of new Set(names)) {
      const entry = directory.get(name);
      if (!entry) continue;
      if (buf.readUInt32LE(entry.local) !== 0x04034b50) throw unreadable();
      const start = entry.local + 30 + buf.readUInt16LE(entry.local + 26) + buf.readUInt16LE(entry.local + 28);
      const raw = buf.subarray(start, start + entry.packed);
      let data: Buffer;
      if (entry.method === 0) data = raw;
      else if (entry.method === 8) {
        if (budget.left <= 0) throw tooLarge('40 MB unpacked');
        try {
          data = inflateRawSync(raw, { maxOutputLength: budget.left });
        } catch (err) {
          if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge('40 MB unpacked');
          throw err;
        }
      } else throw unreadable();
      budget.left -= data.length;
      if (budget.left < 0) throw tooLarge('40 MB unpacked');
      out.set(name, data);
    }
    return out;
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw unreadable();
  }
}

/**
 * The elements named `tag` in a piece of XML, in order: their attributes and
 * inner text. It walks the text once with indexOf, so a file full of opening
 * tags that never close costs one pass, not one pass per tag.
 */
function* elements(xml: string, tag: string): Generator<{ attrs: string; inner: string }> {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let from = 0;
  for (;;) {
    const at = xml.indexOf(open, from);
    if (at < 0) return;
    const next = xml[at + open.length];
    // <c> is not <col>, <row> is not <rowBreaks>.
    if (next !== '>' && next !== '/' && next !== ' ' && next !== '\t' && next !== '\n' && next !== '\r') {
      from = at + open.length;
      continue;
    }
    const startEnd = xml.indexOf('>', at + open.length);
    if (startEnd < 0) return;
    const selfClosing = xml[startEnd - 1] === '/';
    const attrs = xml.slice(at + open.length, selfClosing ? startEnd - 1 : startEnd);
    if (selfClosing) {
      yield { attrs, inner: '' };
      from = startEnd + 1;
      continue;
    }
    const end = xml.indexOf(close, startEnd + 1);
    if (end < 0) return;
    yield { attrs, inner: xml.slice(startEnd + 1, end) };
    from = end + close.length;
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return ENTITIES[code] ?? whole;
  });
}

function attribute(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? unescapeXml(m[1]!) : undefined;
}

/** Text of all <t> elements inside a piece of XML: a shared string may be split in runs. */
function texts(xml: string): string {
  let out = '';
  for (const t of elements(xml, 't')) out += unescapeXml(t.inner);
  return out;
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** The sheets of an Excel workbook as rows of text cells, up to maxRows rows each. */
export function readWorkbook(buf: Buffer, maxRows: number, maxSheets = MAX_SHEETS): { name: string; rows: string[][]; total: number }[] {
  const budget = { left: MAX_UNZIPPED_BYTES };
  const head = unzip(buf, ['xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/sharedStrings.xml'], budget);
  const workbook = head.get('xl/workbook.xml')?.toString('utf8');
  if (!workbook) throw new UserError('Attach an image (PNG, JPEG, GIF or WebP), a PDF, an Excel workbook (.xlsx) or a CSV file.', 'invalid', 'file.unsupported');
  const rels = new Map<string, string>();
  for (const r of elements(head.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '', 'Relationship')) {
    const id = attribute(` ${r.attrs}`, 'Id');
    const target = attribute(` ${r.attrs}`, 'Target');
    if (id && target) rels.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`);
  }
  const shared: string[] = [];
  for (const si of elements(head.get('xl/sharedStrings.xml')?.toString('utf8') ?? '', 'si')) shared.push(texts(si.inner));
  const sheets = [...elements(workbook, 'sheet')]
    .slice(0, maxSheets)
    .map((s) => ({ name: attribute(` ${s.attrs}`, 'name') ?? 'Sheet', path: rels.get(attribute(` ${s.attrs}`, 'r:id') ?? '') ?? '' }));
  // Only the sheets that will be read are unpacked.
  const files = unzip(buf, sheets.map((s) => s.path).filter((p) => /^xl\/worksheets\/[^/]+\.xml$/.test(p)), budget);
  const out: { name: string; rows: string[][]; total: number }[] = [];
  for (const sheet of sheets) {
    const xml = files.get(sheet.path)?.toString('utf8');
    if (!xml) continue;
    const rows: string[][] = [];
    let total = 0;
    for (const row of elements(xml, 'row')) {
      const cells: string[] = [];
      for (const cell of elements(row.inner, 'c')) {
        const attrs = ` ${cell.attrs}`;
        const ref = attribute(attrs, 'r');
        // Some writers leave out the cell reference: the cell is then the next one.
        const col = ref === undefined ? cells.length : columnIndex(ref);
        if (col < 0 || col >= MAX_COLUMNS) continue;
        const inner = cell.inner;
        const kind = attribute(attrs, 't');
        const v = elements(inner, 'v').next();
        const raw = v.done ? undefined : v.value.inner;
        let value = '';
        if (kind === 's') value = shared[Number(raw)] ?? '';
        else if (kind === 'inlineStr') value = texts(inner);
        else if (kind === 'b') value = raw === '1' ? 'TRUE' : 'FALSE';
        else if (raw !== undefined) value = unescapeXml(raw);
        while (cells.length < col) cells.push('');
        cells[col] = value;
      }
      if (!cells.some((c) => c.trim())) continue;
      total += 1;
      if (rows.length < maxRows) rows.push(cells);
    }
    out.push({ name: sheet.name, rows, total });
  }
  return out;
}

/** An Excel workbook as text: each sheet as CSV, first rows only. */
export function workbookText(name: string, buf: Buffer): string {
  const parts = [`Excel workbook "${name}".`];
  for (const sheet of readWorkbook(buf, MAX_ROWS_PER_SHEET)) {
    const shown = sheet.rows.length < sheet.total ? ` (first ${sheet.rows.length} of ${sheet.total} rows)` : '';
    parts.push(`\nSheet "${sheet.name}"${shown}:\n${sheet.rows.map((r) => r.map(csvField).join(',')).join('\n')}`);
  }
  if (parts.length === 1) throw unreadable();
  return parts.join('\n');
}
