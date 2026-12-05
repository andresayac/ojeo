import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FileStore, fileConnector } from '../src/connectors/files.js';
import { openDb, type Db } from '../src/db.js';
import { SecretBox } from '../src/crypto.js';
import { ConnectorPool } from '../src/connectors/pool.js';
import type { ConnectorFactory, QueryOptions } from '../src/connectors/types.js';
import { PluginRegistry } from '../src/plugins.js';
import type { McpServices } from '../src/mcp.js';
import type { ParamDef } from '../src/params.js';
import {
  createConnection,
  createOrganization,
  createTeam,
  createToken,
  createUser,
  setMember,
  setPassword,
} from '../src/admin.js';

export interface Call {
  password: string;
  defaultDatabase: string | undefined;
  sql: string;
  options: QueryOptions;
}

/** Sales per campaign the stand-in answers with: campaign_0 to campaign_6, 0 to 60. A test may change them. */
export const fakeSales = (): unknown[][] => Array.from({ length: 7 }, (_, i) => [`campaign_${i}`, i * 10]);

/**
 * A stand-in for a database driver. It knows which credential it was opened
 * with, so tests can prove each team only reaches its own connection.
 */
export function fakeFactory(calls: Call[], rows: (sql: string) => unknown[][] = fakeSales): ConnectorFactory {
  return (settings, password) => ({
    async listDatabases() {
      return password === 'secret-spain' ? ['sales_es', 'hr'] : ['sales_co'];
    },
    async listTables(databases) {
      return databases.map((database) => ({ database, name: 'orders', engine: 'MergeTree', rows: 7, comment: '' }));
    },
    async describeTable(_database, table) {
      return table === 'orders'
        ? [
            { name: 'day', type: 'Date' },
            { name: 'campaign', type: 'String' },
            { name: 'sales', type: 'UInt32' },
          ]
        : [];
    },
    async sampleRows() {
      return { columns: [], rows: [['2026-11-01', 'Home Fiber', 3]], truncated: false, elapsedMs: 1 };
    },
    async query(sql, options) {
      calls.push({ password, defaultDatabase: settings.defaultDatabase, sql, options });
      const all = rows(sql);
      return {
        columns: [
          { name: 'campaign', type: 'String' },
          { name: 'sales', type: 'UInt64' },
        ],
        rows: all.slice(0, options.maxRows),
        truncated: options.maxRows < all.length,
        elapsedMs: 3,
      };
    },
    async close() {},
  });
}

export const PASSWORD = 'correct horse battery';

export interface World {
  db: Db;
  services: McpServices;
  calls: Call[];
  tokens: Record<'anaSpain' | 'luisSpain' | 'evaColombia' | 'anaColombia', string>;
  files: FileStore;
}

/**
 * One organization with two teams:
 *   Spain:    Ana (lead), Luis (viewer)       connection to sales_es
 *   Colombia: Eva (editor), Ana (viewer)      connection to sales_co
 */
export async function buildWorld(options: { rows?: (sql: string) => unknown[][] } = {}): Promise<World> {
  const db = await openDb({ dataDir: 'memory' });
  const box = new SecretBox(randomBytes(32));
  const calls: Call[] = [];
  // Imported files live in a real file store, in a folder of its own for each world.
  const files = new FileStore(mkdtempSync(join(tmpdir(), 'platform-files-')));
  const pool = new ConnectorPool({ clickhouse: fakeFactory(calls, options.rows), files: (settings) => fileConnector(files, settings) }, box);
  const plugins = PluginRegistry.load(resolve('plugins'), () => undefined);

  await createOrganization(db, { name: 'Demo Company', slug: 'demo' });
  await createTeam(db, { organization: 'demo', name: 'Spain' });
  await createTeam(db, { organization: 'demo', name: 'Colombia' });
  for (const [email, name] of [
    ['ana@demo.com', 'Ana'],
    ['luis@demo.com', 'Luis'],
    ['eva@demo.com', 'Eva'],
  ] as const) {
    await createUser(db, { email, name });
    await setPassword(db, { email, password: PASSWORD });
  }
  await setMember(db, { team: 'demo/spain', email: 'ana@demo.com', role: 'lead' });
  await setMember(db, { team: 'demo/spain', email: 'luis@demo.com', role: 'viewer' });
  await setMember(db, { team: 'demo/colombia', email: 'eva@demo.com', role: 'editor' });
  await setMember(db, { team: 'demo/colombia', email: 'ana@demo.com', role: 'viewer' });

  const common = { kind: 'clickhouse' as const, url: 'http://ch.local:8123' };
  await createConnection(db, box, { ...common, team: 'demo/spain', name: 'replica', username: 'reader_es', password: 'secret-spain', databases: ['sales_es'] });
  await createConnection(db, box, { ...common, team: 'demo/colombia', name: 'replica', username: 'reader_co', password: 'secret-colombia', databases: ['sales_co'] });

  const tokens = {
    anaSpain: (await createToken(db, { team: 'demo/spain', email: 'ana@demo.com' })).token,
    luisSpain: (await createToken(db, { team: 'demo/spain', email: 'luis@demo.com' })).token,
    evaColombia: (await createToken(db, { team: 'demo/colombia', email: 'eva@demo.com' })).token,
    anaColombia: (await createToken(db, { team: 'demo/colombia', email: 'ana@demo.com' })).token,
  };

  return {
    db,
    calls,
    tokens,
    files,
    services: { db, pool, files, plugins, timeZone: 'Europe/Madrid', publicUrl: 'http://127.0.0.1:4000' },
  };
}

/** A dashboard that uses one dataset, a date filter, core components and template features. */
export function sampleDashboard(dataset = 'sales_by_campaign') {
  return {
    title: 'Sales',
    filters: [{ name: 'period', type: 'date_range', label: 'Period', default: 'last_30_days' }],
    data: { sales: { dataset, params: { from: '{{filters.period.from}}' } } },
    html: `
<section data-block="Summary" data-width="full">
  <h2 class="title">Sales</h2>
  <p class="subtitle">From {{filters.period.from|date}} to {{filters.period.to|date}}</p>
  <div class="kpis">
    <pt-kpi label="Sales" data="sales" value="sales" aggregate="sum" format="num"></pt-kpi>
  </div>
</section>
<section data-block="By campaign" data-width="half">
  <pt-bar-chart data="sales" x="campaign" y="sales" orientation="horizontal" sort="desc"></pt-bar-chart>
</section>
<section data-block="Detail" data-width="half">
  <table class="table">
    <tr data-each="r in sales"><td>{{r.campaign}}</td><td class="num" data-when="r.sales > 30" data-when-style="color: var(--good)">{{r.sales|num}}</td></tr>
  </table>
</section>`,
  };
}

export const DATASET = {
  name: 'sales_by_campaign',
  description: 'Sales per campaign since a date.',
  sql: 'SELECT campaign, count() AS sales FROM orders WHERE day >= {from:Date} GROUP BY campaign',
  parameters: [{ name: 'from', type: 'date', default: '2026-11-01' }] as ParamDef[],
};

/** A minimal zip archive, stored with deflate, for a workbook in a test. */
export function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const packed = deflateRawSync(data);
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
