import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

/**
 * Starts the platform for the end-to-end suite: on a data folder of its own
 * (a fresh embedded database), on a free port, with the built web app and a
 * scripted assistant (e2e/server.ts). The tests read where it listens and the
 * admin's one-time password link from the environment, and the file where
 * the server leaves the emails it would send (E2E_OUTBOX). When the suite ends,
 * the server stops and its data folder is deleted.
 */

const ROOT = resolve(import.meta.dirname, '..');
export const ADMIN_EMAIL = 'admin@example.com';
const START_TIMEOUT = 60_000;

/** A port nothing listens on right now. */
function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.unref();
    probe.on('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object' ? done(address.port) : fail(new Error('No port'))));
    });
  });
}

/** The environment of the server: this one, without any of the platform's own settings, plus the suite's. */
function serverEnv(dataDir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ['DATABASE_URL', 'PGPASSWORD', 'SECRET_KEY', 'PUBLIC_URL', 'ALLOWED_HOSTS', 'SMTP_URL', 'MAIL_FROM', 'ADMIN_NAME']) delete env[name];
  return {
    ...env,
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATA_DIR: dataDir,
    PLUGINS_DIR: join(ROOT, 'plugins'),
    // The repository's own gallery, read from disk: the suite reaches no other site.
    PLUGIN_GALLERY: join(ROOT, 'gallery', 'index.json'),
    ADMIN_EMAIL,
    LOCALE: 'en-US',
    TIMEZONE: 'UTC',
    CURRENCY: 'USD',
    E2E_OUTBOX: join(dataDir, 'outbox.jsonl'),
  };
}

/** Ends the server by closing its input (it stops cleanly then), or by force if it does not. */
async function stopServer(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((done) => child.once('exit', () => done()));
  child.stdin?.end();
  const timer = setTimeout(() => child.kill(), 15_000);
  await exited;
  clearTimeout(timer);
}

export default async function globalSetup() {
  for (const built of ['dist/web/index.html', 'dist/web/frame/frame.js']) {
    if (!existsSync(join(ROOT, built))) throw new Error(`The web app is not built (${built} is missing). Run: pnpm run build:web`);
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'platform-e2e-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'e2e/server.ts'], {
    cwd: ROOT,
    env: serverEnv(dataDir, port),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const output: string[] = [];
  child.stderr.on('data', (chunk: Buffer) => output.push(chunk.toString()));

  try {
    const started = await new Promise<{ url: string; reset: string }>((done, fail) => {
      let reset = '';
      const timer = setTimeout(() => fail(new Error(`The server did not start within ${START_TIMEOUT / 1000} s.`)), START_TIMEOUT);
      child.once('exit', (code) => {
        clearTimeout(timer);
        fail(new Error(`The server stopped while starting (exit code ${code}).`));
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        output.push(line);
        const link = /(https?:\/\/\S+\/reset\/\S+)/.exec(line);
        if (link) reset = link[1]!;
        const ready = /E2E server ready on (http:\/\/\S+)/.exec(line);
        if (ready) {
          clearTimeout(timer);
          if (!reset) fail(new Error('The server started without a one-time link for the admin.'));
          else done({ url: ready[1]!, reset });
        }
      });
    });
    // The tests (and the workers that run them, started after this) read these.
    process.env['E2E_BASE_URL'] = started.url;
    process.env['E2E_RESET_URL'] = started.reset;
    process.env['E2E_ADMIN_EMAIL'] = ADMIN_EMAIL;
    process.env['E2E_OUTBOX'] = join(dataDir, 'outbox.jsonl');
  } catch (err) {
    await stopServer(child);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    throw new Error(`${(err as Error).message}\n${output.join('\n')}`, { cause: err });
  }

  return async () => {
    await stopServer(child);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
}
