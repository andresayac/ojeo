/*
 * SQLite connector (platform contract 1). Runs in the server, so it is loaded
 * only when SERVER_PLUGINS allows it (it ships with the platform, and is
 * allowed unless SERVER_PLUGINS says otherwise).
 *
 * A connection's address names a file in the folder SQLITE_DIR holds:
 * sqlite:sales.db, or sqlite:shops/2026.sqlite in a folder inside it. Nothing
 * outside that folder is ever opened, and files are opened read-only.
 *
 * node:sqlite answers synchronously and cannot stop a query once it runs, so
 * each query runs in a process of its own (reader.js), one per query running
 * at once (the platform lets at most the connection's limit run together). A
 * query past its time limit ends its process, and with it the query; a
 * process that answered waits for the next one.
 */
import { fork } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTENSIONS = /\.(db|sqlite|sqlite3|db3)$/i;
const READER = fileURLToPath(new URL('./reader.js', import.meta.url));

/** The folder of SQLite files, as its real path. */
function folder() {
  const dir = process.env.SQLITE_DIR;
  if (!dir) throw new Error('this server has no SQLite folder: whoever runs it sets SQLITE_DIR to the folder that holds the database files');
  if (!existsSync(dir)) throw new Error('the SQLite folder (SQLITE_DIR) does not exist on the server');
  return realpathSync(resolve(dir));
}

/** The file an address names, inside the SQLite folder. */
export function fileOf(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Error(`"${address}" is not an address: write sqlite:sales.db`);
  }
  const name = decodeURIComponent(`${url.host}${url.pathname}`).replace(/^\/+/, '');
  if (!name || !EXTENSIONS.test(name)) throw new Error('name a database file in the SQLite folder, ending in .db, .sqlite, .sqlite3 or .db3: sqlite:sales.db');
  const root = folder();
  const wanted = resolve(root, name);
  if (!wanted.startsWith(root + sep)) throw new Error('the file must be inside the SQLite folder');
  if (!existsSync(wanted) || !statSync(wanted).isFile()) throw new Error(`there is no file ${name} in the SQLite folder`);
  // A link that leads out of the folder is refused too.
  const real = realpathSync(wanted);
  if (!real.startsWith(root + sep)) throw new Error('the file must be inside the SQLite folder');
  return real;
}

/** Values as SQLite takes them: true and false are 1 and 0. */
const bindable = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v === undefined ? null : v);

function connect(settings) {
  const file = fileOf(settings.url);
  const idle = [];
  const busy = new Set();

  // Without the server's own flags (a loader such as tsx): the reader is plain JavaScript.
  const start = () => fork(READER, [file], { execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  /** A waiting process does not keep the server running; a busy one does. */
  const hold = (child, on) => {
    if (on) {
      child.ref();
      child.channel?.ref();
    } else {
      child.unref();
      child.channel?.unref();
    }
  };

  /** Asks a reader one thing; past the time limit, or when the platform gives up, the reader ends. */
  function ask(message, timeoutMs, signal) {
    const child = idle.pop() ?? start();
    busy.add(child);
    hold(child, true);
    return new Promise((answer, reject) => {
      let done = false;
      const finish = (keep) => {
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        child.off('message', onMessage);
        child.off('exit', onExit);
        busy.delete(child);
        if (keep && child.connected) {
          hold(child, false);
          idle.push(child);
        } else child.kill('SIGKILL');
      };
      const onMessage = (reply) => {
        if (done) return;
        finish(true);
        if (reply.error) reject(new Error(reply.error));
        else answer(reply.result);
      };
      const onExit = () => {
        if (done) return;
        finish(false);
        reject(new Error('the SQLite reader stopped'));
      };
      const onAbort = () => {
        if (done) return;
        finish(false);
        reject(new Error('the query was cancelled'));
      };
      const timer = setTimeout(() => {
        if (done) return;
        finish(false);
        reject(new Error(`the query took longer than ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      child.on('message', onMessage);
      child.on('exit', onExit);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      child.send(message);
    });
  }

  return {
    databases: () => ['main'],
    tables: (databases) => (databases.includes('main') ? ask({ op: 'tables' }, settings.timeoutMs) : []),
    columns: (_database, table) => ask({ op: 'columns', table }, settings.timeoutMs),
    query: (sql, values, options) => ask({ op: 'query', sql, values: values.map(bindable), maxRows: options.maxRows }, options.timeoutMs, options.signal),
    /** Ends every reader, and waits until they are gone: the file is free afterwards. */
    async close() {
      const all = [...idle, ...busy];
      idle.length = 0;
      busy.clear();
      await Promise.all(
        all.map(
          (child) =>
            new Promise((done) => {
              if (child.exitCode !== null || child.signalCode !== null) return done();
              child.once('exit', done);
              child.kill('SIGKILL');
            }),
        ),
      );
    },
  };
}

export const connectors = { sqlite: { connect } };
