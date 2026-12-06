import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * Zip archives. Written: text files, compressed with deflate, with UTF-8 names
 * and the time they were made, enough to download a guide as the folder it
 * came from. Archives stay far below the 4 GB a zip without its 64-bit
 * extension holds (a guide has a few megabytes).
 *
 * Read (ZipReader): Excel workbooks and pages made outside the platform. It
 * trusts nothing the archive declares: it reads a bounded number of entries,
 * unpacks only those asked for and counts the bytes it really unpacks against
 * a budget, so a damaged or hostile archive costs at most that budget.
 */

/** What a reader says when an archive cannot be read: each caller words it for its own kind of file. */
export interface ZipErrors {
  damaged(): Error;
  tooLarge(): Error;
  /** The 64-bit format (archives over 4 GB, or of more than 65,535 entries). */
  zip64(): Error;
  encrypted(): Error;
}

interface ZipEntry {
  method: number;
  packed: number;
  local: number;
}

export class ZipReader {
  readonly #buf: Buffer;
  readonly #entries = new Map<string, ZipEntry>();
  readonly #errors: ZipErrors;
  #left: number;

  constructor(buf: Buffer, options: { budget: number; maxEntries: number; errors: ZipErrors }) {
    this.#buf = buf;
    this.#errors = options.errors;
    this.#left = options.budget;
    this.#read(options.maxEntries);
  }

  /** The archive's central directory, by entry name. */
  #read(maxEntries: number) {
    const buf = this.#buf;
    const damaged = this.#errors.damaged;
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
    if (count === 0xffff || offset === 0xffffffff) throw this.#errors.zip64();
    if (count > maxEntries) throw damaged();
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
      if (flags & 1) throw this.#errors.encrypted();
      this.#entries.set(name, { method, packed, local });
      p += 46 + nameLength + extra + comment;
    }
  }

  /** The names of the entries, folders (ending in /) included. */
  names(): string[] {
    return [...this.#entries.keys()];
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  /** An entry unpacked, counted against the budget. */
  get(name: string): Buffer | undefined {
    const e = this.#entries.get(name);
    if (!e) return undefined;
    const buf = this.#buf;
    const damaged = this.#errors.damaged;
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
        if (err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw this.#errors.tooLarge();
        throw damaged();
      }
    } else throw damaged();
    this.#left -= out.length;
    if (this.#left < 0) throw this.#errors.tooLarge();
    return out;
  }
}

/** Date and time as zip keeps them (MS-DOS), in UTC. */
function dosTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((Math.max(1980, d.getUTCFullYear()) - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

/** Files as a zip: text, or bytes (a plugin's pictures and fonts). The same files and date make the same bytes. */
export function zipFiles(files: ({ path: string; text: string } | { path: string; data: Buffer })[], made = new Date()): Buffer {
  const { time, date } = dosTime(made);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const data = 'data' in f ? f.data : Buffer.from(f.text, 'utf8');
    const packed = deflateRawSync(data);
    const name = Buffer.from(f.path, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0
    local.writeUInt16LE(0x0800, 6); // names in UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, packed);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
