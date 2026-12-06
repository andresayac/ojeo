import { appendFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import type { BetaContentBlock, BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createApp } from '../src/app.js';
import { ensureInstallationAdmin } from '../src/bootstrap.js';
import { loadConfig } from '../src/config.js';
import { openRuntime } from '../src/runtime.js';
import { SAMPLE_DASHBOARD } from '../src/sample.js';
import type { ModelCall } from '../src/ai/agent.js';
import { SCRIPTED } from './scripted.js';
import type { Mailer, MailMessage } from '../src/mail.js';
import { createPageRenderer } from '../src/render.js';
import { startInvestigations } from '../src/investigations/service.js';
import type { McpServices } from '../src/mcp.js';

/**
 * The platform as the end-to-end suite runs it: the same start as src/main.ts
 * (configuration from the environment, the embedded database, the first admin
 * and its one-time link), with one difference: the assistant answers from a
 * script instead of the API, so a turn costs nothing and always goes the same
 * way. Any key is accepted. Email (scheduled deliveries) is not sent: each
 * message is added as a line of JSON to the file E2E_OUTBOX names, for the
 * tests to read, with files in base64. Dashboards are drawn on the server as
 * in production (PDF files, pictures the assistant looks at), with
 * Playwright's Chromium.
 *
 * It stops cleanly when its standard input closes, so the suite can end it the
 * same way on every system.
 */

/**
 * Reads the sample dashboard with a tool, then answers; asked how it looks, it
 * looks at it (view_dashboard) instead. As the analysis assistant, it answers
 * at once, and says the condition holds when a scheduled question has one.
 * Anything else in the conversation is ignored.
 */
const scriptedModel: ModelCall = async (params, on) => {
  if (params.tools?.some((t) => 'name' in t && t.name === 'submit_analysis')) {
    const scheduled = JSON.stringify(params.messages).includes('wants an email only when');
    const answer = {
      conclusion: SCRIPTED.conclusion,
      findings: [],
      ruled_out: [],
      unverified: [],
      next_step: '',
      visuals: [],
      ...(scheduled ? { alert: { holds: true, why: SCRIPTED.holds } } : {}),
    };
    const done = params.messages.at(-1);
    if (Array.isArray(done?.content) && done.content.some((b) => b.type === 'tool_result')) {
      on.onBlock('text', {});
      on.onText('Done.');
      return {
        id: `msg_e2e_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: params.model,
        content: [{ type: 'text', text: 'Done.', citations: null }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      } as unknown as BetaMessage;
    }
    const id = `toolu_e2e_${Date.now()}`;
    on.onBlock('tool', { id, name: 'submit_analysis' });
    return {
      id: `msg_e2e_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model: params.model,
      content: [{ type: 'tool_use', id, name: 'submit_analysis', input: answer }],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } as unknown as BetaMessage;
  }
  const last = params.messages.at(-1);
  const answered = Array.isArray(last?.content) && last.content.some((b) => b.type === 'tool_result');
  const asked = params.messages.filter((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'text')).at(-1);
  const words = Array.isArray(asked?.content) ? asked.content.map((b) => (b.type === 'text' ? b.text : '')).join(' ').toLowerCase() : '';
  const looking = words.includes(SCRIPTED.lookWords);
  // An action of the team's CRM, when a lead enabled it: proposed to the person, who confirms it.
  const action = words.includes(SCRIPTED.actionWords) ? params.tools?.find((t) => 'name' in t && t.name.endsWith('__delete_customer')) : undefined;
  const content: BetaContentBlock[] = answered
    ? [{ type: 'text', text: SCRIPTED.answer, citations: null }]
    : action && 'name' in action
      ? [
          { type: 'text', text: SCRIPTED.propose, citations: null },
          { type: 'tool_use', id: `toolu_e2e_${Date.now()}`, name: action.name, input: { id: 'C-3' } },
        ]
      : [
        { type: 'text', text: looking ? SCRIPTED.look : SCRIPTED.first, citations: null },
        looking
          ? { type: 'tool_use', id: `toolu_e2e_${Date.now()}`, name: 'view_dashboard', input: { name: SAMPLE_DASHBOARD } }
          : { type: 'tool_use', id: `toolu_e2e_${Date.now()}`, name: 'get_dashboard', input: { name: SAMPLE_DASHBOARD, version: 'draft' } },
        ];
  for (const block of content) {
    if (block.type === 'text') {
      on.onBlock('text', {});
      on.onText(block.text);
    } else if (block.type === 'tool_use') on.onBlock('tool', { id: block.id, name: block.name });
  }
  return {
    id: `msg_e2e_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: params.model,
    content,
    stop_reason: answered ? 'end_turn' : 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
};

/** Keeps each email in the outbox file instead of sending it; files as base64. */
const outbox = process.env['E2E_OUTBOX'];
const kept = (m: MailMessage) => ({
  ...m,
  attachments: (m.attachments ?? []).map((a) => ({ ...a, content: typeof a.content === 'string' ? a.content : a.content.toString('base64'), base64: typeof a.content !== 'string' })),
});
const mailer: Mailer | undefined = outbox ? { send: async (m) => appendFileSync(outbox, `${JSON.stringify(kept(m))}\n`) } : undefined;

const config = loadConfig();
const runtime = await openRuntime(config);
const renderer = config.pdfBrowser ? createPageRenderer(runtime.plugins, config.pdfBrowser) : undefined;
const pdf = mailer ? renderer : undefined;
const startup = await ensureInstallationAdmin(runtime.db, { admin: config.admin, publicUrl: config.publicUrl, mail: { locale: config.locale, timeZone: config.timeZone } });
const services: McpServices = {
  db: runtime.db,
  pool: runtime.pool,
  files: runtime.files,
  plugins: runtime.plugins,
  serverPlugins: runtime.serverPlugins,
  pluginSetup: { shippedDir: config.pluginsDir, installedDir: config.installedPluginsDir, gallery: config.pluginGallery, serverPlugins: config.serverPlugins },
  timeZone: config.timeZone,
  publicUrl: config.publicUrl,
  currency: config.currency,
  locale: config.locale,
  ...(renderer ? { renderer } : {}),
};
const { app, close } = createApp(services, { host: config.host, locale: config.locale, mailer, pdf, ai: { model: () => scriptedModel, checkKey: async () => ({ ok: true }) } });
// Scheduled investigations, answered by the scripted model: checked every second, so "Run now" answers at once.
const investigations = mailer ? startInvestigations(services, mailer, { model: () => scriptedModel }, 1_000) : undefined;

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  for (const line of startup) console.log(line);
  console.log(`E2E server ready on http://${config.host}:${info.port}`);
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // A stream left open by the browser must not hold the stop for long.
  setTimeout(() => process.exit(1), 10_000).unref();
  if (investigations) clearInterval(investigations);
  server.close();
  try {
    await close();
    await renderer?.close();
    await runtime.close();
  } catch (err) {
    console.error('Error while stopping:', err);
  }
  process.exit(0);
}
process.stdin.on('end', () => void stop());
process.stdin.on('close', () => void stop());
process.stdin.resume();
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
