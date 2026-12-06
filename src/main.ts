import { serve } from '@hono/node-server';
import { loadConfig, loadDotEnv } from './config.js';
import { createApp } from './app.js';
import { openRuntime } from './runtime.js';
import { countedMailer, createSmtpMailer } from './mail.js';
import { createPageRenderer } from './render.js';
import { ensureInstallationAdmin } from './bootstrap.js';
import { startHousekeeping } from './housekeeping.js';
import { startSchedules } from './schedules/service.js';
import { startInvestigations } from './investigations/service.js';
import { startExtracts } from './extracts.js';
import { releaseProcessTurns } from './turns.js';

loadDotEnv();
const config = loadConfig();
const runtime = await openRuntime(config);
const mailer = config.mail ? countedMailer(createSmtpMailer(config.mail)) : undefined;
// A headless browser draws dashboards on the server: PDFs for scheduled deliveries (so only with
// email), and pictures the assistant looks at. It starts with the first page asked for.
const renderer = config.pdfBrowser ? createPageRenderer(runtime.plugins, config.pdfBrowser) : undefined;
const pdf = mailer ? renderer : undefined;
const startup = await ensureInstallationAdmin(runtime.db, {
  admin: config.admin,
  publicUrl: config.publicUrl,
  mailer,
  mail: { locale: config.locale, timeZone: config.timeZone },
});
const services = {
  db: runtime.db,
  pool: runtime.pool,
  files: runtime.files,
  results: runtime.results,
  plugins: runtime.plugins,
  serverPlugins: runtime.serverPlugins,
  pluginSetup: { shippedDir: config.pluginsDir, installedDir: config.installedPluginsDir, gallery: config.pluginGallery, serverPlugins: config.serverPlugins },
  timeZone: config.timeZone,
  publicUrl: config.publicUrl,
  currency: config.currency,
  locale: config.locale,
  ...(renderer ? { renderer } : {}),
};
const { app, close } = createApp(
  services,
  {
    host: config.host,
    locale: config.locale,
    trustProxy: config.trustProxy,
    ...(config.metricsToken ? { metricsToken: config.metricsToken } : {}),
    ...(config.allowedHosts ? { allowedHosts: config.allowedHosts } : {}),
    ...(mailer ? { mailer } : {}),
    ...(pdf ? { pdf } : {}),
  },
);

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`Dashboard platform on http://${config.host}:${info.port}  (MCP: /mcp)`);
  if (config.publicUrl !== `http://${config.host}:${info.port}`) console.log(`Public address: ${config.publicUrl}`);
  if (config.allowedHosts) console.log(`Answers to host names: ${config.allowedHosts.join(', ')}`);
  console.log(
    config.trustProxy
      ? `Visitor addresses: from X-Forwarded-For, behind ${config.trustProxy} reverse ${config.trustProxy === 1 ? 'proxy' : 'proxies'} (TRUST_PROXY)`
      : 'Visitor addresses: from the connection (no reverse proxy; set TRUST_PROXY behind one)',
  );
  console.log(`Plugins: ${runtime.plugins.list().map((p) => p.name).join(', ') || 'none'}`);
  const extra = [...runtime.serverPlugins.kinds.map((k) => `${k.title} (${k.plugin})`), ...runtime.serverPlugins.formats.map((f) => `${f.title} files (${f.plugin})`)];
  if (extra.length) console.log(`From plugins' server code: ${extra.join(', ')}`);
  if (!config.databaseUrl) console.log(`Embedded database in ${config.dataDir}`);
  console.log(
    runtime.sharing === 'database'
      ? 'Dashboard results and query limits per connection: shared by every server process on this PostgreSQL'
      : 'Dashboard results and query limits per connection: kept in this process',
  );
  console.log(
    config.mail
      ? `Email: sending through ${new URL(config.mail.smtpUrl).host}, with scheduled deliveries`
      : 'Email: off (invitation and reset links are shown to copy; no scheduled deliveries)',
  );
  for (const line of startup) console.log(line);
  // Whether a browser starts is known after trying once; the try does not hold up the server.
  if (renderer) {
    void renderer.available().then((ok) =>
      console.log(
        ok
          ? `Dashboards drawn on the server (${mailer ? 'PDF in deliveries, ' : ''}pictures for the assistant): on (${config.pdfBrowser?.executablePath ?? "Playwright's Chromium"})`
          : 'Dashboards drawn on the server (PDF in deliveries, pictures for the assistant): off, no browser started. Set PDF_BROWSER to a Chrome or Chromium, or run: npx playwright install chromium',
      ),
    );
  } else console.log('Dashboards drawn on the server (PDF in deliveries, pictures for the assistant): off (PDF_BROWSER=off)');
});

// Old sessions, used links, ended brakes, assistant turns a stopped process left
// behind and old query logs are deleted now and once an hour.
const sweep = startHousekeeping(runtime.db);
// Scheduled deliveries whose time came are sent, checked every minute.
const deliveries = mailer ? startSchedules(services, mailer, pdf) : undefined;
// Scheduled investigations whose time came are asked, checked every minute.
const investigations = mailer ? startInvestigations(services, mailer) : undefined;
// Scheduled extracts whose time came save their dataset's rows, checked every minute.
const extracts = startExtracts(services);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(sweep);
  if (deliveries) clearInterval(deliveries);
  if (investigations) clearInterval(investigations);
  clearInterval(extracts);
  // Whatever happens below, the process ends within 20 seconds.
  setTimeout(() => {
    console.error('Shutdown took too long; stopping now.');
    process.exit(1);
  }, 20_000).unref();
  // New connections are refused; requests already running (an assistant answer
  // streams for minutes) get up to 15 seconds to finish before the database closes.
  await new Promise<void>((resolve) => {
    const drain = setTimeout(resolve, 15_000);
    drain.unref();
    server.close(() => {
      clearTimeout(drain);
      resolve();
    });
  });
  try {
    // Answers still running stop with the process: their conversations are free at once,
    // on every other process too, instead of when their heartbeat expires.
    await releaseProcessTurns(runtime.db).catch((err: unknown) => console.error('Could not free the running answers:', err));
    await close();
    await renderer?.close();
    await runtime.close();
  } catch (err) {
    console.error('Error while shutting down:', err);
  }
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
// A promise nobody awaited that fails is logged; the server keeps serving.
process.on('unhandledRejection', (err) => console.error('[unhandled]', err));
