import type { Principal } from './auth.js';
import { Dashboards, type PlatformServices } from './dashboards/service.js';
import type { ParamDef } from './params.js';
import { importTable, sampleTables } from './imports.js';
import { UserError } from './errors.js';
import { previousRange } from './shared/template.js';
import { Workspace } from './workspace.js';

/**
 * Sample data to try the platform without a database of one's own: two
 * imported tables (a small shop's orders and its web traffic), the datasets
 * that read them and a dashboard built on those, ready to open, change and
 * ask the assistant about. The rows are made up and end today.
 */

export const SAMPLE_DASHBOARD = 'sample-sales';

const CHANNELS: ParamDef = { name: 'channels', type: 'string[]', default: [], description: 'Sales channels; none means all.' };
const IN_PERIOD = 'order_date BETWEEN {from:Date} AND {to:Date}';
const IN_CHANNELS = '(len({channels:Array(String)}) = 0 OR list_contains({channels:Array(String)}, channel))';

/**
 * The sample's datasets. Their default period is the last 30 days up to
 * `today`, as the rows end today, and the period before is the one the
 * dashboard compares with.
 */
export function sampleDatasets(today = new Date()): { name: string; description: string; sql: string; parameters: ParamDef[] }[] {
  const day = (offset: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + offset)).toISOString().slice(0, 10);
  const from = day(-29);
  const to = day(0);
  const previous = previousRange(from, to);
  const PERIOD: ParamDef[] = [
    { name: 'from', type: 'date', default: from },
    { name: 'to', type: 'date', default: to },
  ];
  return [
  {
    name: 'sample_sales_totals',
    description: 'Sample data. Orders, revenue, average order and returns in a period and in the period it is compared with.',
    sql: `SELECT
  count(*) FILTER (WHERE ${IN_PERIOD}) AS orders,
  coalesce(sum(revenue) FILTER (WHERE ${IN_PERIOD}), 0) AS revenue,
  round(coalesce(sum(revenue) FILTER (WHERE ${IN_PERIOD}), 0) / nullif(count(*) FILTER (WHERE ${IN_PERIOD}), 0), 2) AS avg_order,
  round(100.0 * count(*) FILTER (WHERE ${IN_PERIOD} AND returned) / nullif(count(*) FILTER (WHERE ${IN_PERIOD}), 0), 1) AS return_rate,
  count(*) FILTER (WHERE order_date BETWEEN {previous_from:Date} AND {previous_to:Date}) AS orders_prev,
  coalesce(sum(revenue) FILTER (WHERE order_date BETWEEN {previous_from:Date} AND {previous_to:Date}), 0) AS revenue_prev,
  round(coalesce(sum(revenue) FILTER (WHERE order_date BETWEEN {previous_from:Date} AND {previous_to:Date}), 0)
    / nullif(count(*) FILTER (WHERE order_date BETWEEN {previous_from:Date} AND {previous_to:Date}), 0), 2) AS avg_order_prev,
  round(100.0 * count(*) FILTER (WHERE order_date BETWEEN {previous_from:Date} AND {previous_to:Date} AND returned)
    / nullif(count(*) FILTER (WHERE order_date BETWEEN {previous_from:Date} AND {previous_to:Date}), 0), 1) AS return_rate_prev
FROM sample_orders
WHERE ${IN_CHANNELS}`,
    parameters: [
      ...PERIOD,
      { name: 'previous_from', type: 'date', default: previous.previous_from },
      { name: 'previous_to', type: 'date', default: previous.previous_to },
      CHANNELS,
    ],
  },
  {
    name: 'sample_sales_by_day',
    description: 'Sample data. Orders and revenue per day.',
    sql: `SELECT order_date AS day, count(*) AS orders, sum(revenue) AS revenue
FROM sample_orders
WHERE ${IN_PERIOD} AND ${IN_CHANNELS}
GROUP BY order_date
ORDER BY order_date`,
    parameters: [...PERIOD, CHANNELS],
  },
  {
    name: 'sample_sales_by_category',
    description: 'Sample data. Revenue and units per product category.',
    sql: `SELECT category, sum(revenue) AS revenue, sum(quantity) AS units
FROM sample_orders
WHERE ${IN_PERIOD} AND ${IN_CHANNELS}
GROUP BY category
ORDER BY revenue DESC`,
    parameters: [...PERIOD, CHANNELS],
  },
  {
    name: 'sample_sales_by_store',
    description: 'Sample data. Orders, revenue, average order and returns per store and channel.',
    sql: `SELECT store, channel, count(*) AS orders, sum(revenue) AS revenue,
  round(sum(revenue) / count(*), 2) AS avg_order,
  count(*) FILTER (WHERE returned) AS returns
FROM sample_orders
WHERE ${IN_PERIOD} AND ${IN_CHANNELS}
GROUP BY store, channel
ORDER BY revenue DESC`,
    parameters: [...PERIOD, CHANNELS],
  },
  {
    name: 'sample_channels',
    description: 'Sample data. The sales channels, with their number of orders.',
    sql: `SELECT channel, count(*) AS orders FROM sample_orders GROUP BY channel ORDER BY orders DESC`,
    parameters: [],
  },
  {
    name: 'sample_traffic_by_channel',
    description: 'Sample data. Website sessions, visitors and orders per traffic channel, with the conversion rate.',
    sql: `SELECT channel, sum(sessions) AS sessions, sum(visitors) AS visitors, sum(orders) AS orders,
  round(100.0 * sum(orders) / nullif(sum(sessions), 0), 2) AS conversion
FROM sample_web_traffic
WHERE day BETWEEN {from:Date} AND {to:Date}
GROUP BY channel
ORDER BY sessions DESC`,
    parameters: PERIOD,
  },
  ];
}

const period = { from: '{{filters.period.from}}', to: '{{filters.period.to}}' };
const filtered = { ...period, channels: '{{filters.channel}}' };

const DASHBOARD = {
  title: 'Sample shop sales',
  description: 'Made-up data of a small shop with three stores and a website, to try the platform. Change it, or ask the assistant about it.',
  filters: [
    { name: 'period', type: 'date_range', label: 'Period', default: 'last_30_days' },
    { name: 'channel', type: 'list', label: 'Channel', options: { data: 'channels', column: 'channel', count: 'orders' } },
  ],
  data: {
    totals: { dataset: 'sample_sales_totals', params: { ...filtered, previous_from: '{{filters.period.previous_from}}', previous_to: '{{filters.period.previous_to}}' } },
    daily: { dataset: 'sample_sales_by_day', params: filtered },
    categories: { dataset: 'sample_sales_by_category', params: filtered },
    stores: { dataset: 'sample_sales_by_store', label: 'Sales by store', params: filtered },
    channels: { dataset: 'sample_channels', params: {} },
    traffic: { dataset: 'sample_traffic_by_channel', label: 'Web traffic', params: period },
  },
  html: `<section data-block="Summary" data-width="full">
  <div class="kpis">
    <pt-kpi label="Revenue" data="totals" value="revenue" format="money0" compare="revenue_prev" better="up"></pt-kpi>
    <pt-kpi label="Orders" data="totals" value="orders" format="int" compare="orders_prev" better="up"></pt-kpi>
    <pt-kpi label="Average order" data="totals" value="avg_order" format="money" compare="avg_order_prev" better="up"></pt-kpi>
    <pt-kpi label="Returns" data="totals" value="return_rate" format="pct" compare="return_rate_prev" better="down"></pt-kpi>
  </div>
</section>
<section data-block="Revenue by day" data-width="two-thirds">
  <pt-line-chart data="daily" x="day" y="revenue" choices="revenue:Revenue:money0, orders:Orders:int" area="true" title="Revenue by day"></pt-line-chart>
</section>
<section data-block="By category" data-width="third">
  <pt-bar-chart data="categories" x="category" y="revenue" orientation="horizontal" sort="desc" format="money0" title="Revenue by category"></pt-bar-chart>
</section>
<section data-block="Stores" data-width="full">
  <pt-table data="stores" title="Stores and channels" columns="store,channel,orders,revenue,avg_order,returns" headers="Store,Channel,Orders,Revenue,Average order,Returns" formats="orders:int,revenue:money0,avg_order:money,returns:int" totals="orders,revenue,returns" ratios="avg_order=revenue/orders" download="true"></pt-table>
</section>
<section data-block="Web traffic" data-width="full">
  <pt-table data="traffic" title="Web traffic by channel" columns="channel,sessions,visitors,orders,conversion" headers="Channel,Sessions,Visitors,Orders,Conversion" formats="sessions:int,visitors:int,orders:int,conversion:pct" totals="sessions,visitors,orders" ratios="conversion=orders/sessions*100"></pt-table>
</section>`,
};

/**
 * Loads the sample into the team: imports its tables (replacing earlier
 * sample tables), saves the datasets the team does not have (one it has,
 * perhaps changed, stays as it is) and, unless the team already has it, its
 * dashboard as a draft of the person who loaded it.
 */
export async function loadSample(services: PlatformServices, who: Principal, today = new Date()) {
  if (!services.files) throw new UserError('Imported files are not available on this installation.', 'invalid', 'import.unavailable');
  if (who.role === 'viewer') throw new UserError('Viewers cannot load sample data. Ask an editor or a team lead.', 'forbidden', 'import.viewer');
  let connection = '';
  const tables: string[] = [];
  for (const t of sampleTables(today)) {
    const saved = await importTable(services.db, services.files, services.pool, who, {
      table: t.name,
      fileName: t.fileName,
      header: t.header,
      rows: t.rows,
      commaDecimals: false,
      replace: true,
    });
    connection = saved.connection;
    tables.push(saved.name);
  }
  const ws = new Workspace(services, who);
  const datasets = sampleDatasets(today);
  const have = new Set(
    (
      await services.db.query<{ name: string }>('SELECT name FROM datasets WHERE team_id = $1 AND name = ANY($2)', [who.teamId, datasets.map((d) => d.name)])
    ).map((r) => r.name),
  );
  for (const d of datasets) if (!have.has(d.name)) await ws.saveDataset({ ...d, connection });
  // A team that already has the sample dashboard (perhaps changed, or archived) keeps it.
  const existing = await services.db.query('SELECT 1 FROM dashboards WHERE team_id = $1 AND slug = $2', [who.teamId, SAMPLE_DASHBOARD]);
  if (!existing.length) await new Dashboards(services, who).save({ name: SAMPLE_DASHBOARD, doc: DASHBOARD, source: 'web' });
  return { connection, tables, datasets: datasets.map((d) => d.name), dashboard: SAMPLE_DASHBOARD, created: !existing.length };
}
