import { UserError } from './errors.js';
import { readSheets, type Sheet } from './xlsx.js';

/**
 * Files a person attaches for the assistant to read, such as a report they
 * already receive and want rebuilt with the team's data. Images and PDFs go
 * to the model as they are; spreadsheets (Excel, CSV) as text. Workbooks are
 * read with the same hardened reader as imported files (src/xlsx.ts).
 */

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** The API reads images up to this size. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Text of a spreadsheet the model reads at most. */
export const MAX_TEXT_CHARS = 60_000;
/** Files attached to one message at most. */
export const MAX_FILES_PER_MESSAGE = 3;
/**
 * What the files of one conversation may add to every request to the model,
 * as sent: images and PDFs as base64 (a third more than the file), workbooks
 * and CSV as their text. The API takes requests of up to 32 MB, and the
 * conversation's own messages need room too. About 15 MB of images and PDFs.
 */
export const MAX_CONVERSATION_FILE_CHARS = 20 * 1024 * 1024;

/** Characters a file adds to each request: its text, or its base64 worked out from its size. */
export function sentChars(file: Pick<ReadFile, 'kind' | 'size' | 'data'>): number {
  return file.kind === 'text' ? file.data.length : Math.ceil(file.size / 3) * 4;
}

/** The same for the files stored with a conversation, in SQL, so base64 data is never read for it. */
export const SENT_CHARS_SQL = `coalesce(sum(CASE WHEN kind = 'text' THEN length(data) ELSE ceil(size / 3.0) * 4 END), 0)`;

export const conversationFilesFull = () =>
  new UserError('The files of this conversation would add up to more than 15 MB. Start a new conversation to attach more.', 'invalid', 'file.total_too_large', {
    max: '15 MB',
  });

/** Bytes a workbook may unpack to: an attachment is read for its first rows, so a larger one is better sent as CSV. */
const MAX_UNPACKED_BYTES = 40 * 1024 * 1024;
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
const unsupported = () =>
  new UserError('Attach an image (PNG, JPEG, GIF or WebP), a PDF, an Excel workbook (.xlsx) or a CSV file.', 'invalid', 'file.unsupported');

function startsWith(bytes: Uint8Array, ...values: number[]): boolean {
  return values.every((v, i) => bytes[i] === v);
}

/** What kind of file the bytes are: from their first bytes, not from the name or the type the browser says. */
export function sniff(bytes: Uint8Array): string | null {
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
  const buffer = () => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type?.startsWith('image/')) {
    if (bytes.length > MAX_IMAGE_BYTES) throw tooLarge('5 MB');
    return { name, media_type: type, kind: 'image', size: bytes.length, data: buffer().toString('base64') };
  }
  if (type === 'application/pdf') return { name, media_type: type, kind: 'pdf', size: bytes.length, data: buffer().toString('base64') };
  if (type === 'application/zip') {
    return { name, media_type: 'text/plain', kind: 'text', size: bytes.length, data: clipText(workbookText(name, buffer())) };
  }
  if (/\.(csv|tsv|txt)$/i.test(name)) {
    if (bytes.includes(0)) throw unreadable();
    const text = new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
    return { name, media_type: 'text/plain', kind: 'text', size: bytes.length, data: clipText(`File "${name}":\n${text}`) };
  }
  throw unsupported();
}

function clipText(text: string): string {
  if (text.length <= MAX_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_TEXT_CHARS)}\n[Cut: ${text.length - MAX_TEXT_CHARS} more characters.]`;
}

// ---------------------------------------------------------------- Excel

function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/**
 * The reader's errors, as an attached file's: a zip that is not a workbook is
 * a file the assistant does not take, one that unpacks to too much is too
 * large, and a damaged one could not be read. A protected workbook, or one
 * in a zip format the reader does not take, says so in its own words.
 */
function attachmentError(err: unknown): UserError {
  if (!(err instanceof UserError)) return unreadable();
  switch (err.code) {
    case 'import.not_workbook':
      return unsupported();
    case 'import.workbook_too_large':
      return tooLarge(`${MAX_UNPACKED_BYTES / 1024 / 1024} MB unpacked`);
    case 'import.encrypted_workbook':
    case 'import.workbook_zip64':
      return err;
    default:
      return unreadable();
  }
}

/** An Excel workbook as text: each of its first sheets as CSV, first rows only. Dates read as dates. */
function workbookText(name: string, file: Buffer): string {
  let sheets: Sheet[];
  try {
    sheets = readSheets(file, { maxSheets: MAX_SHEETS, maxRows: MAX_ROWS_PER_SHEET, maxColumns: MAX_COLUMNS, maxUnpacked: MAX_UNPACKED_BYTES });
  } catch (err) {
    throw attachmentError(err);
  }
  if (!sheets.length) throw unreadable();
  const parts = [`Excel workbook "${name}".`];
  for (const sheet of sheets) {
    const shown = sheet.rows.length < sheet.total ? ` (first ${sheet.rows.length} of ${sheet.total} rows)` : '';
    const body = sheet.rows.length ? sheet.rows.map((r) => r.map(csvField).join(',')).join('\n') : '(no values)';
    parts.push(`\nSheet "${sheet.name}"${shown}:\n${body}`);
  }
  return parts.join('\n');
}
