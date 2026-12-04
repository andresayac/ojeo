import { describe, expect, it } from 'vitest';
import { readUpload } from '../src/files.js';
import { readSheets } from '../src/xlsx.js';
import { zip } from './helpers.js';

/**
 * The assistant, continued: attachments read with the hardened workbook
 * reader, usage of answers that do not finish, fallback answers, retired
 * models, long conversations and the size of what is sent.
 */

// ---------------------------------------------------------------- workbooks attached for the assistant

/** A workbook with the given sheets; style 1 shows a date. */
function workbook(sheets: { name: string; xml: string }[], extra: Record<string, string> = {}): Buffer {
  const files: Record<string, string> = {
    'xl/workbook.xml': `<workbook><sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${sheets
      .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
      .join('')}</Relationships>`,
    'xl/styles.xml': '<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    ...extra,
  };
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = s.xml));
  return zip(files);
}

const rows = (cells: string[][]) =>
  `<worksheet><sheetData>${cells.map((r, i) => `<row r="${i + 1}">${r.join('')}</row>`).join('')}</sheetData></worksheet>`;
const inline = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const num = (ref: string, value: number, style = 0) => `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${value}</v></c>`;

describe('workbooks attached for the assistant', () => {
  it('reads every sheet up to the limit with the hardened reader, dates as dates', () => {
    const book = workbook([
      { name: 'Orders', xml: rows([[inline('A1', 'day'), inline('B1', 'orders')], [num('A2', 46000, 1), num('B2', 12)]]) },
      { name: 'Notes', xml: rows([[inline('A1', 'Checked, "twice"')]]) },
    ]);
    const file = readUpload('report.xlsx', new Uint8Array(book));
    expect(file.kind).toBe('text');
    expect(file.data).toContain('Excel workbook "report.xlsx".');
    expect(file.data).toContain('Sheet "Orders":\nday,orders\n2025-12-09,12');
    expect(file.data).toContain('Sheet "Notes":\n"Checked, ""twice"""');
  });

  it('keeps to 8 sheets and 300 rows each, saying how many rows there were', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ name: `S${i + 1}`, xml: rows([[inline('A1', `sheet ${i + 1}`)]]) }));
    const tall = rows(Array.from({ length: 450 }, (_, i) => [num(`A${i + 1}`, i + 1)]));
    many[0] = { name: 'S1', xml: tall };
    const file = readUpload('many.xlsx', new Uint8Array(workbook(many)));
    expect(file.data).toContain('Sheet "S1" (first 300 of 450 rows):');
    expect(file.data).toContain('Sheet "S8":');
    expect(file.data).not.toContain('Sheet "S9"');
    // The reader itself: a sheet the workbook lists but does not hold is left out.
    const sheets = readSheets(
      zip({
        'xl/workbook.xml': '<workbook><sheets><sheet name="Here" r:id="rId1"/><sheet name="Gone" r:id="rId2"/></sheets></workbook>',
        'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/gone.xml"/></Relationships>',
        'xl/worksheets/sheet1.xml': rows([[inline('A1', 'x')]]),
      }),
      { maxSheets: 8, maxRows: 10, maxColumns: 10 },
    );
    expect(sheets.map((s) => s.name)).toEqual(['Here']);
  });

  it("explains the reader's refusals as an attachment's", () => {
    expect(() => readUpload('notes.docx', new Uint8Array(zip({ 'word/document.xml': '<w/>' })))).toThrow(expect.objectContaining({ code: 'file.unsupported' }));
    expect(() => readUpload('broken.xlsx', Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toThrow(expect.objectContaining({ code: 'file.unreadable' }));
    // A sheet that unpacks to more than 40 MB is too large, counted as it unpacks.
    const huge = workbook([{ name: 'Big', xml: `<worksheet><sheetData>${' '.repeat(41 * 1024 * 1024)}</sheetData></worksheet>` }]);
    expect(huge.length).toBeLessThan(1024 * 1024);
    expect(() => readUpload('big.xlsx', new Uint8Array(huge))).toThrow(expect.objectContaining({ code: 'file.too_large', params: { max: '40 MB unpacked' } }));
  });
});
