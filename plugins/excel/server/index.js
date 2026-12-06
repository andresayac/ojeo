/*
 * Excel format (platform contract 1): a data source as an .xlsx workbook. Runs
 * in the server, so it is loaded only when SERVER_PLUGINS allows it (it ships
 * with the platform, and is allowed unless SERVER_PLUGINS says otherwise).
 *
 * One sheet named as the data, the columns as a bold header row that stays in
 * view, filters on it, and each value as what it is: numbers as numbers, dates
 * and times as Excel dates, the rest as text. Text is never a formula: it is
 * written as text, whatever it starts with.
 */
import { zip } from './zip.js';

/** Number types in the platform's words (ClickHouse, DuckDB, PostgreSQL, MySQL, SQLite). */
const NUMBER_TYPE = /^(?:Nullable\()?(?:U?Int\d*|Float\d*|Decimal|TINYINT|SMALLINT|INTEGER|INT\b|BIGINT|HUGEINT|NUMERIC|FLOAT|REAL|DOUBLE|MONEY)/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
/** Longest text a cell holds. */
const MAX_TEXT = 32_767;

/** Text as XML, without the characters XML cannot hold. */
const xml = (text) =>
  String(text)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** A, B … Z, AA, AB … */
function letters(index) {
  let out = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  return out;
}

/** Days since 30 December 1899, Excel's day zero, with the time as a fraction. */
function serial(y, m, d, hh = 0, mm = 0, ss = 0) {
  return (Date.UTC(y, m - 1, d, hh, mm, ss) - Date.UTC(1899, 11, 30)) / 86_400_000;
}

/** A sheet name Excel takes: 31 characters, none of []:*?/\ */
function sheetName(title) {
  const clean = String(title || 'Data')
    .replace(/[[\]:*?/\\]/g, ' ')
    .replace(/^'+|'+$/g, '')
    .trim()
    .slice(0, 31);
  return clean || 'Data';
}

/** One cell: its XML, and how wide its text is. */
function cell(ref, value, numeric) {
  if (value === null || value === undefined || value === '') return { xml: '', width: 0 };
  if (typeof value === 'boolean') return { xml: `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`, width: 5 };
  if (typeof value === 'number' && Number.isFinite(value)) return { xml: `<c r="${ref}"><v>${value}</v></c>`, width: String(value).length };
  const text = String(value);
  if (numeric && /^-?\d+(\.\d+)?$/.test(text) && Number.isFinite(Number(text))) return { xml: `<c r="${ref}"><v>${Number(text)}</v></c>`, width: text.length };
  let m = DATE.exec(text);
  if (m) return { xml: `<c r="${ref}" s="2"><v>${serial(+m[1], +m[2], +m[3])}</v></c>`, width: 10 };
  m = DATETIME.exec(text);
  if (m) return { xml: `<c r="${ref}" s="3"><v>${serial(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] ?? 0))}</v></c>`, width: 16 };
  const kept = text.slice(0, MAX_TEXT);
  return { xml: `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(kept)}</t></is></c>`, width: Math.min(kept.length, 60) };
}

function sheet(columns, rows) {
  const widths = columns.map((c) => Math.min(Math.max(String(c.name).length, 6), 60));
  const numeric = columns.map((c) => NUMBER_TYPE.test(String(c.type ?? '')));
  const lines = [];
  const header = columns.map((c, i) => `<c r="${letters(i)}1" t="inlineStr" s="1"><is><t xml:space="preserve">${xml(c.name)}</t></is></c>`).join('');
  lines.push(`<row r="1">${header}</row>`);
  rows.forEach((row, r) => {
    const cells = columns.map((_, i) => {
      const c = cell(`${letters(i)}${r + 2}`, row[i], numeric[i]);
      widths[i] = Math.max(widths[i], Math.min(c.width, 60));
      return c.xml;
    });
    lines.push(`<row r="${r + 2}">${cells.join('')}</row>`);
  });
  const last = `${letters(Math.max(columns.length - 1, 0))}${rows.length + 1}`;
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w + 2}" customWidth="1"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${lines.join('')}</sheetData>${columns.length ? `<autoFilter ref="A1:${last}"/>` : ''}</worksheet>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

/** The workbook's files, around its one sheet. */
function workbook(name, sheetXml) {
  const file = (path, text) => ({ name: path, data: Buffer.from(text, 'utf8') });
  return [
    file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    ),
    file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
    file(
      'xl/workbook.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(name)}" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${xml(name.replace(/'/g, "''"))}'!$A$1</definedName></definedNames></workbook>`,
    ),
    file(
      'xl/_rels/workbook.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ),
    file('xl/styles.xml', STYLES),
    file('xl/worksheets/sheet1.xml', sheetXml),
  ];
}

export const formats = {
  xlsx: {
    write({ title, columns, rows }) {
      return zip(workbook(sheetName(title), sheet(columns, rows)));
    },
  },
};
