import { inflateRawSync } from 'node:zlib';
import { UserError } from './errors.js';

/**
 * Excel workbooks (.xlsx) as rows of text cells: the first sheet for files
 * imported as tables, the first few sheets for files attached for the
 * assistant. It trusts nothing the file declares: it counts the bytes it
 * really unpacks against a budget, reads a bounded number of zip entries,
 * unpacks only the entries it needs (the workbook, its links, the sheets
 * asked for, the shared strings and the styles) and scans the XML in one pass
 * with indexOf, so a damaged or hostile file costs at most the budget. Dates
 * come out as ISO text (2026-11-30, 2026-11-30 14:05:00) from the number
 * formats in the styles; numbers in exponent notation as decimals.
 */

/** Bytes unpacked at most from one workbook: a 25 MB file of 200,000 rows unpacks to about this much. */
export const MAX_XLSX_UNPACKED = 320 * 1024 * 1024;
/** Zip entries read at most: a workbook has tens; thousands mean something else. */
const MAX_ENTRIES = 5_000;

const damaged = () => new UserError('The file could not be read: the Excel workbook is damaged. Save it again and try once more.', 'invalid', 'import.bad_workbook');
const tooLarge = () =>
  new UserError(
    `The workbook unpacks to more than ${Math.round(MAX_XLSX_UNPACKED / 1024 / 1024)} MB. Save the sheet as CSV, or split it.`,
    'invalid',
    'import.workbook_too_large',
    { max: `${Math.round(MAX_XLSX_UNPACKED / 1024 / 1024)} MB` },
  );

interface Entry {
  method: number;
  packed: number;
  local: number;
}

/** The zip's central directory, by entry name. */
function entries(buf: Buffer): Map<string, Entry> {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw damaged();
  const count = buf.readUInt16LE(end + 10);
  const offset = buf.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) {
    throw new UserError('This workbook uses a zip format (ZIP64) the platform does not read. Save it again from Excel, or as CSV.', 'invalid', 'import.workbook_zip64');
  }
  if (count > MAX_ENTRIES) throw damaged();
  const out = new Map<string, Entry>();
  let p = offset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw damaged();
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const packed = buf.readUInt32LE(p + 20);
    const nameLength = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLength > buf.length) throw damaged();
    const name = buf.toString('utf8', p + 46, p + 46 + nameLength);
    if (flags & 1) throw new UserError('The workbook is protected with a password. Save it without one and try again.', 'invalid', 'import.encrypted_workbook');
    out.set(name, { method, packed, local });
    p += 46 + nameLength + extra + comment;
  }
  return out;
}

/** Unpacks the entries it is asked for, counting the bytes really unpacked. */
class Unpacker {
  readonly #buf: Buffer;
  readonly #entries: Map<string, Entry>;
  #left: number;

  constructor(buf: Buffer, budget: number) {
    this.#buf = buf;
    this.#entries = entries(buf);
    this.#left = budget;
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  get(name: string): Buffer | undefined {
    const e = this.#entries.get(name);
    if (!e) return undefined;
    const buf = this.#buf;
    if (e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== 0x04034b50) throw damaged();
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    if (start + e.packed > buf.length) throw damaged();
    const raw = buf.subarray(start, start + e.packed);
    let out: Buffer;
    if (e.method === 0) out = raw;
    else if (e.method === 8) {
      try {
        out = inflateRawSync(raw, { maxOutputLength: Math.max(1, this.#left) });
      } catch (err) {
        if (err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge();
        throw damaged();
      }
    } else throw damaged();
    this.#left -= out.length;
    if (this.#left < 0) throw tooLarge();
    return out;
  }
}

// ---------------------------------------------------------------- XML, one pass

interface Tag {
  /** The name without its namespace prefix (x:row is row). */
  name: string;
  closing: boolean;
  empty: boolean;
  /** The text of the tag, for its attributes. */
  text: string;
  /** Where the tag starts and where the text after it starts. */
  start: number;
  end: number;
  /** Its attributes, read the first time one is asked for. */
  attrs?: Map<string, string>;
}

const LT = 0x3c;
const GT = 0x3e;

/** The tags of an XML document in order, found with indexOf. Comments, CDATA and declarations are skipped. */
function* tags(xml: Buffer): Generator<Tag> {
  let pos = 0;
  for (;;) {
    const lt = xml.indexOf(LT, pos);
    if (lt < 0) return;
    const next = xml[lt + 1];
    if (next === 0x21 /* ! */) {
      const isComment = xml[lt + 2] === 0x2d && xml[lt + 3] === 0x2d;
      const isData = xml.toString('latin1', lt, lt + 9) === '<![CDATA[';
      const close = xml.indexOf(isComment ? '-->' : isData ? ']]>' : '>', lt + 2);
      if (close < 0) throw damaged();
      pos = close + (isComment || isData ? 3 : 1);
      continue;
    }
    if (next === 0x3f /* ? */) {
      const close = xml.indexOf('?>', lt + 2);
      if (close < 0) throw damaged();
      pos = close + 2;
      continue;
    }
    // The end of the tag: the first ">" outside quoted attribute values.
    let gt = -1;
    let quote = 0;
    for (let i = lt + 1; i < xml.length; i++) {
      const c = xml[i]!;
      if (quote) {
        if (c === quote) quote = 0;
      } else if (c === 0x22 || c === 0x27) quote = c;
      else if (c === GT) {
        gt = i;
        break;
      } else if (c === LT) throw damaged();
    }
    if (gt < 0) throw damaged();
    const text = xml.toString('utf8', lt + 1, gt);
    const closing = text.startsWith('/');
    const raw = /^\/?([^\s/>]+)/.exec(text)?.[1] ?? '';
    const colon = raw.indexOf(':');
    yield { name: colon >= 0 ? raw.slice(colon + 1) : raw, closing, empty: text.endsWith('/'), text, start: lt, end: gt + 1 };
    pos = gt + 1;
  }
}

/** An attribute of a tag, by its name without namespace prefix (r:id is id). */
function attribute(tag: Tag, name: string): string | undefined {
  if (!tag.attrs) {
    // The attributes of one tag, which is short: no pattern runs across the document.
    tag.attrs = new Map();
    for (const m of tag.text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const key = m[1]!;
      const colon = key.indexOf(':');
      const local = colon >= 0 && !key.startsWith('xmlns') ? key.slice(colon + 1) : key;
      if (!tag.attrs.has(local)) tag.attrs.set(local, unescape(m[2] ?? m[3] ?? ''));
    }
  }
  return tag.attrs.get(name);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescape(text: string): string {
  if (!text.includes('&') && !text.includes('_x')) return text;
  return text
    .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,4});/gi, (whole, code: string) => {
      if (code[0] === '#') {
        const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
      }
      return ENTITIES[code] ?? whole;
    })
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** The text between a tag and the next tag. */
function textAfter(xml: Buffer, tag: Tag): string {
  const lt = xml.indexOf(LT, tag.end);
  return unescape(xml.toString('utf8', tag.end, lt < 0 ? xml.length : lt));
}

// ---------------------------------------------------------------- numbers and dates

/** Built-in number formats that are dates (14-17, 22, 27-36, 50-58) or times (18-21, 45-47). */
const BUILTIN_DATE = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58]);
const BUILTIN_TIME = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47, 55, 56]);

type CellFormat = 'date' | 'datetime' | 'time' | undefined;

/** Whether a custom number format shows a date, a date and time, or a time. */
function formatKind(code: string): CellFormat {
  const bare = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .toLowerCase();
  const date = /[yd]/.test(bare) || /(^|[^h:])m{3,}/.test(bare);
  const time = /[hs]/.test(bare);
  if (date) return time ? 'datetime' : 'date';
  return time ? 'time' : undefined;
}

/** The format of each cell style (the s attribute of a cell), from styles.xml. */
function cellFormats(xml: Buffer | undefined): CellFormat[] {
  if (!xml) return [];
  const custom = new Map<number, CellFormat>();
  const out: CellFormat[] = [];
  let inXfs = false;
  for (const tag of tags(xml)) {
    if (tag.name === 'numFmt' && !tag.closing) {
      const id = Number(attribute(tag, 'numFmtId'));
      custom.set(id, formatKind(attribute(tag, 'formatCode') ?? ''));
    } else if (tag.name === 'cellXfs') inXfs = !tag.closing && !tag.empty;
    else if (inXfs && tag.name === 'xf' && !tag.closing) {
      const id = Number(attribute(tag, 'numFmtId') ?? 0);
      out.push(custom.has(id) ? custom.get(id) : BUILTIN_DATE.has(id) ? (id === 22 ? 'datetime' : 'date') : BUILTIN_TIME.has(id) ? 'time' : undefined);
    }
  }
  return out;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** An Excel date serial as ISO text. Days count from 1899-12-30 (1900 system, with its 29 February 1900) or 1904-01-01. */
export function excelDate(serial: number, kind: Exclude<CellFormat, undefined>, date1904 = false): string | undefined {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return undefined;
  if (kind === 'time') {
    const seconds = Math.round((serial % 1) * 86_400) % 86_400;
    return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
  }
  const days = date1904 ? serial + 1462 : serial < 61 ? serial + 1 : serial;
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(days * 86_400) * 1000);
  const day = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const clock = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  if (kind === 'date' && clock === '00:00:00') return day;
  return `${day} ${clock}`;
}

/** A number as Excel stores it, written without an exponent (1.2E-5 is 0.000012). */
export function plainNumber(text: string): string {
  if (!/e/i.test(text)) return text;
  const n = Number(text);
  if (!Number.isFinite(n)) return text;
  const s = String(n);
  if (!/e/i.test(s)) return s;
  const [mantissa, exponent] = s.split('e') as [string, string];
  const e = Number(exponent);
  if (e < 0) return n.toFixed(Math.min(100, (mantissa.split('.')[1]?.length ?? 0) - e));
  return BigInt(n).toString();
}

function columnIndex(ref: string): number {
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
    if (n > 20_000) return -1;
  }
  return n - 1;
}

// ---------------------------------------------------------------- the workbook

/** Text of a shared string or an inline string: its <t> runs, without phonetic guides (<rPh>). */
function sharedStrings(xml: Buffer | undefined): string[] {
  if (!xml) return [];
  const out: string[] = [];
  let current: string[] | undefined;
  let phonetic = 0;
  for (const tag of tags(xml)) {
    if (tag.name === 'si') {
      if (tag.closing) {
        out.push((current ?? []).join(''));
        current = undefined;
      } else if (tag.empty) out.push('');
      else current = [];
    } else if (tag.name === 'rPh') {
      if (!tag.empty) phonetic += tag.closing ? -1 : 1;
    } else if (tag.name === 't' && !tag.closing && !tag.empty && current && phonetic === 0) {
      current.push(textAfter(xml, tag));
    }
  }
  return out;
}

export interface Sheet {
  name: string;
  /** Rows with a value, up to the maximum asked for. */
  rows: string[][];
  /** All rows with a value in the sheet. */
  total: number;
  /** Columns up to the last one with a value. */
  width: number;
}

function resolveTarget(target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = ['xl'];
  for (const p of target.split('/')) {
    if (p === '..') parts.pop();
    else if (p && p !== '.') parts.push(p);
  }
  return parts.join('/');
}

/** A workbook opened for reading: its first sheets (up to the number asked for), where each one is, and where its strings and styles are. */
interface Workbook {
  zip: Unpacker;
  sheets: { name: string; path: string }[];
  date1904: boolean;
  stringsPath: string;
  stylesPath: string;
}

/** Reads the workbook's list of sheets and its links, unpacking only those two entries. */
function openWorkbook(file: Buffer, maxSheets: number, maxUnpacked: number): Workbook {
  const zip = new Unpacker(file, maxUnpacked);
  const workbook = zip.get('xl/workbook.xml');
  if (!workbook) throw new UserError('The file is not an Excel workbook (.xlsx). Import a CSV, an Excel workbook or a JSON file.', 'invalid', 'import.not_workbook');
  const listed: { name: string; rel: string }[] = [];
  let date1904 = false;
  for (const tag of tags(workbook)) {
    if (tag.name === 'workbookPr' && !tag.closing) date1904 = ['1', 'true'].includes(attribute(tag, 'date1904') ?? '');
    if (tag.name === 'sheet' && !tag.closing && listed.length < maxSheets) listed.push({ name: attribute(tag, 'name') ?? 'Sheet', rel: attribute(tag, 'id') ?? '' });
  }
  if (!listed.length) throw new UserError('The file could not be read: the workbook has no sheets.', 'invalid', 'import.empty_sheet');
  const paths = new Map<string, string>();
  let stringsPath = 'xl/sharedStrings.xml';
  let stylesPath = 'xl/styles.xml';
  const rels = zip.get('xl/_rels/workbook.xml.rels');
  if (rels) {
    const wanted = new Set(listed.map((s) => s.rel));
    for (const tag of tags(rels)) {
      if (tag.name !== 'Relationship' || tag.closing) continue;
      const target = attribute(tag, 'Target');
      const type = attribute(tag, 'Type') ?? '';
      const id = attribute(tag, 'Id') ?? '';
      if (!target) continue;
      if (wanted.has(id)) {
        if (!paths.has(id)) paths.set(id, resolveTarget(target));
      } else if (type.endsWith('/sharedStrings')) stringsPath = resolveTarget(target);
      else if (type.endsWith('/styles')) stylesPath = resolveTarget(target);
    }
  }
  // Without links, sheets are where Excel puts them.
  const sheets = listed.map((s, i) => ({ name: s.name, path: paths.get(s.rel) ?? `xl/worksheets/sheet${i + 1}.xml` }));
  return { zip, sheets, date1904, stringsPath, stylesPath };
}

/** The first sheet of a workbook. Rows past maxRows are counted, not kept; columns past maxColumns only widen `width`. */
export function readFirstSheet(file: Buffer, maxRows: number, maxColumns: number, maxUnpacked = MAX_XLSX_UNPACKED): Sheet {
  const book = openWorkbook(file, 1, maxUnpacked);
  const first = book.sheets[0]!;
  const sheet = book.zip.get(first.path);
  if (!sheet) throw damaged();
  const strings = sharedStrings(book.zip.get(book.stringsPath));
  const formats = cellFormats(book.zip.get(book.stylesPath));
  return { name: first.name, ...sheetRows(sheet, strings, formats, book.date1904, maxRows, maxColumns) };
}

/**
 * The first sheets of a workbook, up to maxSheets, each read like the first
 * one in readFirstSheet. All of them share one budget of unpacked bytes.
 * A sheet the workbook lists but does not hold is left out.
 */
export function readSheets(file: Buffer, options: { maxSheets: number; maxRows: number; maxColumns: number; maxUnpacked?: number }): Sheet[] {
  const book = openWorkbook(file, Math.max(1, options.maxSheets), options.maxUnpacked ?? MAX_XLSX_UNPACKED);
  const strings = sharedStrings(book.zip.get(book.stringsPath));
  const formats = cellFormats(book.zip.get(book.stylesPath));
  const out: Sheet[] = [];
  for (const s of book.sheets) {
    const xml = book.zip.get(s.path);
    if (xml) out.push({ name: s.name, ...sheetRows(xml, strings, formats, book.date1904, options.maxRows, options.maxColumns) });
  }
  return out;
}

/** The rows of one sheet's XML. */
function sheetRows(sheet: Buffer, strings: string[], formats: CellFormat[], date1904: boolean, maxRows: number, maxColumns: number): Omit<Sheet, 'name'> {
  const rows: string[][] = [];
  let total = 0;
  let width = 0;
  let cells: string[] | undefined;
  let cell: { col: number; type: string; style: number; value?: string; inline: string[] } | undefined;
  let previousCol = -1;
  let phonetic = 0;
  const endRow = () => {
    if (cells && cells.some((c) => c.trim() !== '')) {
      total += 1;
      if (rows.length < maxRows) rows.push(cells);
    }
    cells = undefined;
  };
  for (const tag of tags(sheet)) {
    switch (tag.name) {
      case 'row':
        if (tag.closing) endRow();
        else {
          cells = [];
          previousCol = -1;
          if (tag.empty) endRow();
        }
        break;
      case 'c': {
        if (tag.closing) {
          if (cell && cells) {
            const value = cellValue(cell, strings, formats, date1904);
            if (value !== '') {
              width = Math.max(width, cell.col + 1);
              if (cell.col < maxColumns) {
                while (cells.length < cell.col) cells.push('');
                cells[cell.col] = value;
              }
            }
          }
          cell = undefined;
          break;
        }
        const ref = attribute(tag, 'r');
        const col = ref ? columnIndex(ref) : previousCol + 1;
        previousCol = col;
        if (col < 0 || tag.empty) {
          cell = undefined;
          break;
        }
        cell = { col, type: attribute(tag, 't') ?? 'n', style: Number(attribute(tag, 's') ?? 0), inline: [] };
        break;
      }
      case 'v':
        if (cell && !tag.closing && !tag.empty) cell.value = textAfter(sheet, tag);
        break;
      case 'rPh':
        if (!tag.empty) phonetic += tag.closing ? -1 : 1;
        break;
      case 't':
        if (cell && !tag.closing && !tag.empty && phonetic === 0) cell.inline.push(textAfter(sheet, tag));
        break;
    }
  }
  return { rows, total, width };
}

function cellValue(cell: { type: string; style: number; value?: string; inline: string[] }, strings: string[], formats: CellFormat[], date1904: boolean): string {
  const raw = cell.value;
  switch (cell.type) {
    case 's':
      return strings[Number(raw)] ?? '';
    case 'inlineStr':
      return cell.inline.join('');
    case 'b':
      return raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : '';
    case 'e':
      // #N/A, #DIV/0!: an error in the sheet is an empty value.
      return '';
    case 'str':
      return raw ?? '';
    case 'd':
      // ISO 8601 date cells (rare): kept as they are written.
      return raw ?? '';
    default: {
      if (raw === undefined || raw.trim() === '') return '';
      const kind = formats[cell.style];
      if (kind) {
        const date = excelDate(Number(raw), kind, date1904);
        if (date !== undefined) return date;
      }
      return plainNumber(raw.trim());
    }
  }
}
