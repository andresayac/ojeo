import { serve } from '@hono/node-server';
import { loadConfig, loadDotEnv } from './config.js';
import { createApp } from './app.js';
import { openRuntime } from './runtime.js';
import { createSmtpMailer } from './mail.js';
import { ensureInstallationAdmin } from './bootstrap.js';

loadDotEnv();
const config = loadConfig();
const runtime = await openRuntime(config);
const mailer = config.mail ? createSmtpMailer(config.mail) : undefined;
const startup = await ensureInstallationAdmin(runtime.db, {
  admin: config.admin,
  publicUrl: config.publicUrl,
  mailer,
  mail: { locale: config.locale, timeZone: config.timeZone },
});
const { app, close } = createApp(
  {
    db: runtime.db,
    pool: runtime.pool,
    files: runtime.files,
    plugins: runtime.plugins,
    timeZone: config.timeZone,
    publicUrl: config.publicUrl,
    currency: config.currency,
    locale: config.locale,
  },
  {
    host: config.host,
    locale: config.locale,
    ...(config.allowedHosts ? { allowedHosts: config.allowedHosts } : {}),
    ...(mailer ? { mailer } : {}),
  },
);

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`Dashboard platform on http://${config.host}:${info.port}  (MCP: /mcp)`);
  if (config.publicUrl !== `http://${config.host}:${info.port}`) console.log(`Public address: ${config.publicUrl}`);
  if (config.allowedHosts) console.log(`Answers to host names: ${config.allowedHosts.join(', ')}`);
  console.log(`Plugins: ${runtime.plugins.list().map((p) => p.name).join(', ') || 'none'}`);
  if (!config.databaseUrl) console.log(`Embedded database in ${config.dataDir}`);
  console.log(config.mail ? `Email: sending through ${new URL(config.mail.smtpUrl).host}` : 'Email: off (invitation and reset links are shown to copy)');
  for (const line of startup) console.log(line);
});

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  await close().catch(() => undefined);
  await runtime.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
