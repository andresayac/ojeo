import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticate } from '../src/auth.js';
import { briefDescription, splitTableName, Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, type World } from './helpers.js';

/**
 * What the assistant reads goes into its context on every later step: lists
 * stay short, and the detail of one thing comes when it asks for it.
 */

const LONG = `Orders per campaign since a date, counted once per order.\n\n${'Each order is counted on the day it was placed, in the team time zone. '.repeat(10)}`;

describe("the assistant's reads stay small", () => {
  let world: World;
  let ws: Workspace;

  beforeAll(async () => {
    world = await buildWorld();
    const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    ws = new Workspace(world.services, ana);
    await ws.saveDataset({ ...DATASET, description: LONG });
  });
  afterAll(async () => {
    await world.db.close();
  });

  it('cuts a long description at a word, on one line', () => {
    expect(briefDescription('  Sales  per\ncampaign. ')).toBe('Sales per campaign.');
    const brief = briefDescription(LONG);
    expect(brief.length).toBeLessThanOrEqual(201);
    expect(brief.endsWith('…')).toBe(true);
    expect(brief).not.toMatch(/\n/);
    // At a word's end, not inside one.
    expect(LONG.replace(/\s+/g, ' ')).toContain(brief.slice(0, -1));
    expect(brief.slice(0, -1)).toMatch(/[a-z]$/);
  });

  it('lists datasets in short, and gives one in full by name', async () => {
    const list = await ws.listDatasets();
    expect(list.datasets).toEqual([
      { name: DATASET.name, certified: false, description: briefDescription(LONG), connection: 'replica', parameters: ['from'] },
    ]);
    expect(list.note).toMatch(/Give a name/);
    const full = await ws.datasetDetail(DATASET.name);
    expect(full).toMatchObject({ name: DATASET.name, description: LONG.trim(), sql: DATASET.sql, parameters: DATASET.parameters });
    expect(full.columns.length).toBeGreaterThan(0);
    // The tool with a name answers the same, in a list of one.
    expect((await ws.listDatasets({ name: DATASET.name })).datasets).toEqual([full]);
    await expect(ws.datasetDetail('missing')).rejects.toThrow(/no dataset "missing"/);
    // The workspace lists them in short too.
    expect((await ws.info()).datasets).toEqual([{ name: DATASET.name, certified: false, description: briefDescription(LONG) }]);
  });

  it('takes a table written as database.table, quoted or not', () => {
    const dbs = ['sales_es', 'sales_co'];
    expect(splitTableName(dbs, undefined, 'sales_es.orders')).toEqual({ database: 'sales_es', table: 'orders' });
    expect(splitTableName(dbs, undefined, '`sales_es`.`orders`')).toEqual({ database: 'sales_es', table: 'orders' });
    expect(splitTableName(dbs, undefined, '"sales_co"."orders"')).toEqual({ database: 'sales_co', table: 'orders' });
    expect(splitTableName(dbs, 'sales_es', 'sales_es.orders')).toEqual({ database: 'sales_es', table: 'orders' });
    expect(splitTableName(dbs, undefined, ' `orders` ')).toEqual({ database: undefined, table: 'orders' });
    // Not one of the connection's databases, or another than the one given: left as written.
    expect(splitTableName(dbs, undefined, 'other.orders')).toEqual({ database: undefined, table: 'other.orders' });
    expect(splitTableName(dbs, 'sales_co', 'sales_es.orders')).toEqual({ database: 'sales_co', table: 'sales_es.orders' });
  });

  it('describes a table named with its database', async () => {
    const described = await ws.describeTable({ table: 'sales_es.orders', sample_rows: 0 });
    expect(described).toMatchObject({ database: 'sales_es', table: 'orders' });
    expect(described.columns.map((c) => c.name)).toEqual(['day', 'campaign', 'sales']);
  });
});
