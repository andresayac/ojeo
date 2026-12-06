import { randomUUID } from 'node:crypto';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { cancelled } from '../connectors/pool.js';
import { fromWire, MAX_BATCH, ONLINE_MS, type AgentAnswer, type AgentJob } from './protocol.js';

/**
 * Hands jobs to database agents and their answers back to whoever asked.
 * A query waits here while its agent takes it (on its next request for
 * work), runs it and answers. Two kinds, as the platform shares its state
 * (runtime.ts): in this process's memory, or in the platform's database,
 * where any process can queue a job and any process the agent's request
 * reaches can hand it out.
 */
export interface AgentRelay {
  /** Runs a job on an agent: its answer, or the error it ran into. */
  run(agentId: string, job: AgentJob, options: RunOptions): Promise<unknown>;
  /**
   * Jobs waiting for an agent, and those it should stop; waits a while for
   * some when there are none. `valid` is asked before anything is handed
   * out: a token replaced meanwhile gets nothing.
   */
  take(agentId: string, options: TakeOptions): Promise<Taken>;
  /** Ends the waits of an agent's requests at once (its token was replaced, or it was deleted). */
  release(agentId: string): void;
  /** An agent's answer to a job it took. False when nobody waits for it any more. */
  answer(agentId: string, jobId: string, answer: AgentAnswer): Promise<boolean>;
  /** When the agent last asked for work (milliseconds since 1970), or null. */
  lastSeen(agentId: string): Promise<number | null>;
  close(): void;
}

export interface RunOptions {
  /** The connection's time limit: the job may take this, and some room to travel. */
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}

export interface TakeOptions {
  waitMs: number;
  signal?: AbortSignal | undefined;
  valid?: (() => Promise<boolean>) | undefined;
}

const NOTHING: Taken = { jobs: [], cancel: [] };

export interface Taken {
  jobs: { id: string; job: AgentJob }[];
  /** Jobs it took whose caller gave up: the agent stops them. */
  cancel: string[];
}

/** A job not taken within this time: the agent is not asking for work any more. */
export const PICKUP_MS = 15_000;
/** Room past the connection's time limit for a job and its answer to travel. */
export const TRAVEL_MS = 10_000;

export const agentOffline = () =>
  new UserError(
    "The agent that reaches this connection's database is not connected. Start it in the database's network, or look at its log.",
    'invalid',
    'connection.agent_offline',
  );
const notTaken = () => new UserError('The agent did not take the query: it may have lost its connection to the platform.', 'invalid', 'connection.agent_no_pickup');
const noAnswer = () => new UserError('The agent did not answer in time.', 'invalid', 'connection.agent_timeout');

function settle(answer: AgentAnswer): { value: unknown } | { error: Error } {
  return answer.ok ? { value: answer.value } : { error: fromWire(answer.error) };
}

interface Waiting {
  agentId: string;
  taken: boolean;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timers: NodeJS.Timeout[];
  signal?: AbortSignal | undefined;
  leave?: () => void;
}

/** How long a job waits to be taken, and the room it has past its time limit (tests shorten them). */
export interface RelayTimes {
  pickupMs?: number;
  travelMs?: number;
}

/** Jobs and answers in this process: the platform runs as one process. */
export class MemoryRelay implements AgentRelay {
  readonly #queued = new Map<string, { id: string; job: AgentJob }[]>();
  readonly #waiting = new Map<string, Waiting>();
  readonly #stop = new Map<string, Set<string>>();
  readonly #pollers = new Map<string, Set<() => void>>();
  readonly #seen = new Map<string, number>();
  readonly #pickupMs: number;
  readonly #travelMs: number;

  constructor(times: RelayTimes = {}) {
    this.#pickupMs = times.pickupMs ?? PICKUP_MS;
    this.#travelMs = times.travelMs ?? TRAVEL_MS;
  }

  run(agentId: string, job: AgentJob, options: RunOptions): Promise<unknown> {
    if (options.signal?.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const entry: Waiting = { agentId, taken: false, resolve, reject, timers: [] };
      this.#waiting.set(id, entry);
      const queue = this.#queued.get(agentId) ?? [];
      queue.push({ id, job });
      this.#queued.set(agentId, queue);
      entry.timers.push(
        setTimeout(() => {
          if (!entry.taken) this.#drop(id, notTaken());
        }, this.#pickupMs),
        setTimeout(() => this.#drop(id, noAnswer()), options.timeoutMs + this.#travelMs),
      );
      for (const t of entry.timers) t.unref();
      if (options.signal) {
        entry.signal = options.signal;
        entry.leave = () => this.#drop(id, cancelled());
        options.signal.addEventListener('abort', entry.leave, { once: true });
      }
      this.#wake(agentId);
    });
  }

  /** A job whose caller is gone: out of the queue, or stopped on the agent if it took it. */
  #drop(id: string, err: Error) {
    const entry = this.#finish(id);
    if (!entry) return;
    const queue = this.#queued.get(entry.agentId);
    const at = queue?.findIndex((q) => q.id === id) ?? -1;
    if (queue && at >= 0) queue.splice(at, 1);
    if (entry.taken) {
      const stop = this.#stop.get(entry.agentId) ?? new Set<string>();
      stop.add(id);
      this.#stop.set(entry.agentId, stop);
      this.#wake(entry.agentId);
    }
    entry.reject(err);
  }

  #finish(id: string): Waiting | undefined {
    const entry = this.#waiting.get(id);
    if (!entry) return undefined;
    this.#waiting.delete(id);
    for (const t of entry.timers) clearTimeout(t);
    if (entry.leave) entry.signal?.removeEventListener('abort', entry.leave);
    return entry;
  }

  #wake(agentId: string) {
    const pollers = this.#pollers.get(agentId);
    if (!pollers) return;
    this.#pollers.delete(agentId);
    for (const go of pollers) go();
  }

  #grab(agentId: string): Taken {
    const queue = this.#queued.get(agentId) ?? [];
    const jobs = queue.splice(0, MAX_BATCH);
    for (const j of jobs) {
      const entry = this.#waiting.get(j.id);
      if (entry) entry.taken = true;
    }
    const stop = this.#stop.get(agentId);
    this.#stop.delete(agentId);
    return { jobs, cancel: stop ? [...stop] : [] };
  }

  release(agentId: string): void {
    this.#seen.delete(agentId);
    this.#wake(agentId);
  }

  async take(agentId: string, options: TakeOptions): Promise<Taken> {
    if (options.valid && !(await options.valid())) return NOTHING;
    this.#seen.set(agentId, Date.now());
    const now = this.#grab(agentId);
    if (now.jobs.length || now.cancel.length || options.waitMs <= 0) return now;
    await new Promise<void>((resolve) => {
      const pollers = this.#pollers.get(agentId) ?? new Set<() => void>();
      const go = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', go);
        pollers.delete(go);
        resolve();
      };
      const timer = setTimeout(go, options.waitMs);
      timer.unref();
      options.signal?.addEventListener('abort', go, { once: true });
      pollers.add(go);
      this.#pollers.set(agentId, pollers);
    });
    // A request whose agent went away, or whose token was replaced meanwhile, hands out nothing.
    if (options.signal?.aborted) return NOTHING;
    if (options.valid && !(await options.valid())) return NOTHING;
    this.#seen.set(agentId, Date.now());
    return this.#grab(agentId);
  }

  async answer(agentId: string, jobId: string, answer: AgentAnswer): Promise<boolean> {
    const entry = this.#waiting.get(jobId);
    if (!entry || entry.agentId !== agentId || !entry.taken) return false;
    this.#finish(jobId);
    const done = settle(answer);
    if ('error' in done) entry.reject(done.error);
    else entry.resolve(done.value);
    return true;
  }

  async lastSeen(agentId: string): Promise<number | null> {
    return this.#seen.get(agentId) ?? null;
  }

  close(): void {
    for (const id of [...this.#waiting.keys()]) this.#drop(id, new UserError('The server is stopping.'));
    for (const agentId of [...this.#pollers.keys()]) this.#wake(agentId);
  }
}

/** How often a process looks in the database for jobs, answers and stops it was not told of. */
const TICK_MS = 200;

/**
 * Jobs and answers in the platform's database, for several processes on one
 * PostgreSQL: a job is queued by the process a query runs on and taken by
 * whichever process the agent's request reaches. The job (it carries the
 * credential) is kept encrypted, and only until it is answered.
 */
export class DatabaseRelay implements AgentRelay {
  readonly #local = new Map<string, Set<() => void>>();
  readonly #seenCache = new Map<string, { at: number; value: number | null }>();
  #closed = false;
  readonly #pickupMs: number;
  readonly #travelMs: number;

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    times: RelayTimes = {},
  ) {
    this.#pickupMs = times.pickupMs ?? PICKUP_MS;
    this.#travelMs = times.travelMs ?? TRAVEL_MS;
  }

  /** Wakes what waits in this process on a key (an agent's id, or a job's). */
  #wake(key: string) {
    const set = this.#local.get(key);
    if (!set) return;
    this.#local.delete(key);
    for (const go of set) go();
  }

  /** Waits for a wake on a key, a tick, or the signal. */
  #nap(key: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const set = this.#local.get(key) ?? new Set<() => void>();
      const go = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', go);
        set.delete(go);
        resolve();
      };
      const timer = setTimeout(go, ms);
      timer.unref();
      signal?.addEventListener('abort', go, { once: true });
      set.add(go);
      this.#local.set(key, set);
    });
  }

  async run(agentId: string, job: AgentJob, options: RunOptions): Promise<unknown> {
    if (options.signal?.aborted) throw cancelled();
    const id = randomUUID();
    await this.db.query(`DELETE FROM agent_jobs WHERE created_at < now() - interval '15 minutes'`);
    await this.db.query(`INSERT INTO agent_jobs (id, agent_id, job, state) VALUES ($1, $2, $3, 'queued')`, [id, agentId, this.box.seal(JSON.stringify(job))]);
    this.#wake(agentId);
    const started = Date.now();
    try {
      for (;;) {
        if (options.signal?.aborted) throw cancelled();
        if (this.#closed) throw new UserError('The server is stopping.');
        const row = (await this.db.query<{ state: string; answer: string | null }>('SELECT state, answer FROM agent_jobs WHERE id = $1', [id]))[0];
        if (!row) throw noAnswer();
        if (row.state === 'done') {
          await this.db.query('DELETE FROM agent_jobs WHERE id = $1', [id]);
          const done = settle(JSON.parse(row.answer ?? '{"ok":false,"error":{"message":"No answer"}}') as AgentAnswer);
          if ('error' in done) throw done.error;
          return done.value;
        }
        const taken = row.state === 'running';
        const waited = Date.now() - started;
        if (!taken && waited > this.#pickupMs) throw notTaken();
        if (waited > options.timeoutMs + this.#travelMs) throw noAnswer();
        await this.#nap(`job:${id}`, TICK_MS, options.signal);
      }
    } catch (err) {
      // Not taken yet: it goes. Taken: the agent hears to stop it at its next request.
      await this.db.query(`DELETE FROM agent_jobs WHERE id = $1 AND state = 'queued'`, [id]).catch(() => undefined);
      await this.db
        .query(`UPDATE agent_jobs SET state = 'cancelled', job = '' WHERE id = $1 AND state = 'running'`, [id])
        .then(() => this.#wake(agentId))
        .catch(() => undefined);
      throw err;
    }
  }

  async #grab(agentId: string): Promise<Taken> {
    const rows = await this.db.query<{ id: string; job: string }>(
      `UPDATE agent_jobs SET state = 'running', taken_at = now()
        WHERE id IN (SELECT id FROM agent_jobs WHERE agent_id = $1 AND state = 'queued' ORDER BY created_at LIMIT ${MAX_BATCH} FOR UPDATE SKIP LOCKED)
        RETURNING id, job`,
      [agentId],
    );
    const stopped = await this.db.query<{ id: string; taken: boolean }>(
      `DELETE FROM agent_jobs WHERE agent_id = $1 AND state = 'cancelled' RETURNING id, taken_at IS NOT NULL AS taken`,
      [agentId],
    );
    return {
      jobs: rows.map((r) => ({ id: r.id, job: JSON.parse(this.box.open(r.job)) as AgentJob })),
      cancel: stopped.filter((s) => s.taken).map((s) => s.id),
    };
  }

  release(agentId: string): void {
    this.#seenCache.delete(agentId);
    this.#wake(agentId);
  }

  async take(agentId: string, options: TakeOptions): Promise<Taken> {
    const until = Date.now() + options.waitMs;
    for (;;) {
      // Asked each time: a token replaced from another process ends this wait within a tick.
      if (options.valid && !(await options.valid())) return NOTHING;
      const now = await this.#grab(agentId);
      if (now.jobs.length || now.cancel.length) return now;
      const left = until - Date.now();
      if (left <= 0 || options.signal?.aborted || this.#closed) return now;
      await this.#nap(agentId, Math.min(TICK_MS * 2, left), options.signal);
    }
  }

  async answer(agentId: string, jobId: string, answer: AgentAnswer): Promise<boolean> {
    const rows = await this.db.query(`UPDATE agent_jobs SET state = 'done', answer = $3, job = '' WHERE id = $2 AND agent_id = $1 AND state = 'running' RETURNING id`, [
      agentId,
      jobId,
      JSON.stringify(answer),
    ]);
    this.#wake(`job:${jobId}`);
    return rows.length > 0;
  }

  async lastSeen(agentId: string): Promise<number | null> {
    const hit = this.#seenCache.get(agentId);
    if (hit && Date.now() - hit.at < 2_000) return hit.value;
    const row = (await this.db.query<{ last_seen_at: Date | string | null }>('SELECT last_seen_at FROM db_agents WHERE id = $1', [agentId]))[0];
    const value = row?.last_seen_at ? new Date(row.last_seen_at).getTime() : null;
    this.#seenCache.set(agentId, { at: Date.now(), value });
    return value;
  }

  close(): void {
    this.#closed = true;
    for (const key of [...this.#local.keys()]) this.#wake(key);
  }
}

/** Whether an agent asked for work recently enough to be taken as connected. */
export async function isOnline(relay: AgentRelay, agentId: string): Promise<boolean> {
  const seen = await relay.lastSeen(agentId);
  return seen !== null && Date.now() - seen < ONLINE_MS;
}
