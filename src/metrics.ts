/**
 * What the server counts for those who run it: requests, queries on the
 * teams' connections, the dashboard cache, the assistant's use and emails, in
 * Prometheus' text format at /metrics (with METRICS_TOKEN). Each process
 * counts from its start: with several server processes, each is scraped on
 * its own. Labels only take values from short fixed lists, never names,
 * addresses or anything a person typed.
 */

type Labels = Record<string, string>;

const key = (labels: Labels) =>
  Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join(',');

/** A label value as the format writes it: backslashes, quotes and new lines escaped. */
const quote = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;

function labelText(labels: Labels, extra?: [string, string]): string {
  const pairs = Object.keys(labels)
    .sort()
    .map((k) => `${k}=${quote(labels[k]!)}`);
  if (extra) pairs.push(`${extra[0]}=${quote(extra[1])}`);
  return pairs.length ? `{${pairs.join(',')}}` : '';
}

const number = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(12))));

export class Counter {
  readonly #values = new Map<string, { labels: Labels; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  inc(labels: Labels = {}, by = 1) {
    if (!(by >= 0) || !Number.isFinite(by)) return;
    const k = key(labels);
    const entry = this.#values.get(k) ?? { labels, value: 0 };
    entry.value += by;
    this.#values.set(k, entry);
  }

  /** What it counted with these labels: for tests. */
  value(labels: Labels = {}): number {
    return this.#values.get(key(labels))?.value ?? 0;
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.#values.values()) lines.push(`${this.name}${labelText(labels)} ${number(value)}`);
    return lines.join('\n');
  }
}

export class Histogram {
  readonly #values = new Map<string, { labels: Labels; counts: number[]; sum: number; count: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets: readonly number[],
  ) {}

  observe(labels: Labels, value: number) {
    if (!Number.isFinite(value) || value < 0) return;
    const k = key(labels);
    const entry = this.#values.get(k) ?? { labels, counts: this.buckets.map(() => 0), sum: 0, count: 0 };
    this.buckets.forEach((b, i) => {
      if (value <= b) entry.counts[i]! += 1;
    });
    entry.sum += value;
    entry.count += 1;
    this.#values.set(k, entry);
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const { labels, counts, sum, count } of this.#values.values()) {
      this.buckets.forEach((b, i) => lines.push(`${this.name}_bucket${labelText(labels, ['le', number(b)])} ${counts[i]}`));
      lines.push(`${this.name}_bucket${labelText(labels, ['le', '+Inf'])} ${count}`);
      lines.push(`${this.name}_sum${labelText(labels)} ${number(sum)}`);
      lines.push(`${this.name}_count${labelText(labels)} ${count}`);
    }
    return lines.join('\n');
  }
}

const SECONDS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

export const metrics = {
  httpRequests: new Counter('platform_http_requests_total', 'HTTP requests answered, by part of the platform and status class.'),
  httpSeconds: new Histogram('platform_http_request_duration_seconds', 'Time to answer an HTTP request (event streams left out), by part of the platform.', SECONDS),
  queries: new Counter('platform_queries_total', "Queries run on the teams' connections, by what asked for them and outcome."),
  querySeconds: new Histogram('platform_query_duration_seconds', "Time a query on a team's connection took, by what asked for it.", SECONDS),
  resultCache: new Counter('platform_result_cache_total', 'Dashboard data asked for: served from the cache (hit), joined to a query already running (shared), or read from the database (miss).'),
  aiCalls: new Counter('platform_ai_calls_total', 'Answers of the AI provider whose use was recorded, by model.'),
  aiTokens: new Counter('platform_ai_tokens_total', 'Tokens of the AI provider used, by kind (input, output, cache_read, cache_write).'),
  aiCost: new Counter('platform_ai_cost_usd_total', 'What the AI provider was paid, in US dollars, as the platform counts it.'),
  emails: new Counter('platform_emails_total', 'Emails handed to the mail server, by outcome.'),
  appCalls: new Counter('platform_app_calls_total', "Calls of the assistant to tools of the teams' applications (MCP), by outcome."),
  extracts: new Counter('platform_extracts_total', 'Scheduled extracts run (a dataset saved into a table of imported files), by outcome.'),
  housekeeping: new Counter('platform_housekeeping_deleted_total', 'Rows the hourly housekeeping deleted, by table.'),
};

/** The part of the platform a request is for: a short fixed list, so a path never becomes a label. */
export function partOf(path: string): string {
  if (path === '/health' || path === '/metrics') return path.slice(1);
  if (path.startsWith('/api/')) return 'api';
  if (path === '/mcp' || path.startsWith('/mcp/')) return 'mcp';
  if (path.startsWith('/scim/')) return 'scim';
  if (path.startsWith('/agent/')) return 'agent';
  if (path.startsWith('/frame') || path.startsWith('/embed/')) return 'frame';
  if (path.startsWith('/s/') || path.startsWith('/unsubscribe/')) return 'public';
  return 'app';
}

/** A status as its class: 2xx, 3xx, 4xx or 5xx. */
export const statusClass = (status: number) => `${Math.floor(status / 100)}xx`;

/** Every metric, then the values read at the moment of the scrape (gauges), in the text format. */
export function renderMetrics(gauges: { name: string; help: string; value: number; labels?: Labels }[]): string {
  const counted = Object.values(metrics).map((m) => m.render());
  const read = gauges.map((g) => [`# HELP ${g.name} ${g.help}`, `# TYPE ${g.name} gauge`, `${g.name}${labelText(g.labels ?? {})} ${number(g.value)}`].join('\n'));
  return `${[...read, ...counted].join('\n')}\n`;
}
