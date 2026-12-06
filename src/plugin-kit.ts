import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { staticRoutes } from './http/static.js';
import { componentGuide } from './plugin-contract.js';
import { parseManifest, PLATFORM_CONTRACT, pluginFrom, PluginRegistry, type Plugin } from './plugins.js';
import { createPageRenderer } from './render.js';
import { ServerPlugins } from './server-plugins.js';
import { SampleSchema, type Sample } from './team-components.js';

/**
 * The plugin kit: what a developer needs to write a plugin outside the
 * platform's code. `plugin new` makes a working plugin to start from,
 * `plugin check` reads it as the server will and draws every component's
 * example with its sample data in the server's browser, and `plugin preview`
 * shows them in the real frame, light and dark, drawn again on every save.
 */

const NAME = /^[a-z][a-z0-9-]{1,40}$/;
export const SAMPLE_FILE = 'sample-data.json';

/** Writes a new plugin folder with one working component; refuses to overwrite one. */
export function newPlugin(o: { name: string; dir: string }): string[] {
  if (!NAME.test(o.name)) throw new Error('A plugin name is lowercase letters, digits and hyphens, starting with a letter: my-charts.');
  const folder = resolve(o.dir, o.name);
  if (existsSync(folder)) throw new Error(`${folder} already exists.`);
  mkdirSync(folder, { recursive: true });
  const tag = `pt-${o.name}-meter`;
  const manifest = {
    name: o.name,
    version: '0.1.0',
    title: `${o.name} components`,
    description: 'Components of this plugin. Say what they show and when a page should use them: the assistant reads it to choose.',
    entry: 'index.js',
    platform: PLATFORM_CONTRACT,
    components: [
      {
        tag,
        title: 'Meter',
        description: 'A figure as a share of a maximum, as a bar that fills: progress toward a goal, a quota used.',
        attributes: {
          data: { type: 'data', description: 'Data source.', required: true },
          value: { type: 'column', of: 'data', description: 'Column with the value, added up over the rows.', required: true },
          max: { type: 'number', description: 'The value that fills the bar.', required: true, min: 0 },
          label: { type: 'string', description: 'What the figure is.' },
          format: { type: 'format', description: 'Format of the value.', default: 'num' },
        },
        example: `<${tag} data="progress" value="done" max="100" label="Tasks done"></${tag}>`,
      },
    ],
  };
  const code = `/* ${o.name}: components for dashboards (platform contract ${PLATFORM_CONTRACT}). Read README.md. */
platform.defineComponent('${tag}', {
  render(ctx) {
    const table = ctx.data();
    const column = ctx.attr('value');
    if (!table.columns.some((c) => c.name === column)) return ctx.showError(\`value: "\${column}" is not a column of the data.\`);
    if (!table.rows.length) {
      const empty = document.createElement('p');
      empty.className = 'muted small';
      empty.textContent = ctx.t('data.empty');
      ctx.el.appendChild(empty);
      return;
    }
    const value = ctx.toNumber(ctx.aggregate(table.rows.map((r) => r[column]), 'sum')) ?? 0;
    const max = ctx.number('max', 100);
    const share = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;

    const box = document.createElement('div');
    box.className = 'kpi';
    const label = document.createElement('span');
    label.className = 'kpi-label';
    label.textContent = ctx.attr('label') || column;
    const figure = document.createElement('strong');
    figure.className = 'kpi-value';
    figure.textContent = \`\${ctx.format(value, ctx.attr('format') || 'num', table.rows)} / \${ctx.format(max, ctx.attr('format') || 'num')}\`;
    // The bar in the theme's colors: the page may be dark, or in another design system.
    const track = document.createElement('div');
    track.style.cssText = \`height: 8px; border-radius: 4px; background: \${ctx.theme.color.sunken}; overflow: hidden; margin-top: 6px\`;
    const fill = document.createElement('div');
    fill.style.cssText = \`height: 100%; width: \${(share * 100).toFixed(1)}%; background: \${ctx.theme.single}\`;
    track.appendChild(fill);
    box.append(label, figure, track);
    ctx.el.appendChild(box);
    // A person can select the figure and ask about it.
    ctx.mark(figure, { label: label.textContent, column });
  },
});
`;
  const sample = {
    progress: {
      columns: [
        { name: 'team', type: 'String' },
        { name: 'done', type: 'UInt32' },
      ],
      rows: [
        ['North', 31],
        ['South', 26],
      ],
    },
  };
  const readme = `# ${o.name}

A plugin of components for the dashboard platform: \`plugin.json\` says what each component is (the server reads it, and the assistant chooses from it); \`${manifest.entry}\` draws them inside the dashboard's isolated frame; \`${SAMPLE_FILE}\` is data to try them with.

From the platform's folder (built: \`pnpm build\`):

- \`npm run cli -- plugin preview ${o.dir}/${o.name}\`: opens a page that draws each component's example with the sample data, light and dark, and draws it again each time you save.
- \`npm run cli -- plugin check ${o.dir}/${o.name}\`: reads the plugin as the server will, and draws every example in the server's browser; it says what is wrong, and exits with an error when something is. \`--pictures <folder>\` keeps the drawings.

To install it, put the folder in the platform's plugins folder (PLUGINS_DIR) and restart: team leads enable it in their team's settings.

${componentGuide()}`;
  const files: [string, string][] = [
    ['plugin.json', `${JSON.stringify(manifest, null, 2)}\n`],
    [manifest.entry, code],
    [SAMPLE_FILE, `${JSON.stringify(sample, null, 2)}\n`],
    ['README.md', readme],
  ];
  for (const [file, text] of files) writeFileSync(join(folder, file), text);
  return files.map(([file]) => join(folder, file));
}

/** A plugin folder read as the registry reads one: its manifest, its entry and its sample data. */
function readPlugin(dir: string): { plugin: Plugin | null; sample: Sample; problems: string[]; warnings: string[] } {
  const folder = resolve(dir);
  const problems: string[] = [];
  const warnings: string[] = [];
  let sample: Sample = {};
  const manifestFile = join(folder, 'plugin.json');
  if (!existsSync(manifestFile)) return { plugin: null, sample, problems: [`No plugin.json in ${folder}.`], warnings };
  let parsed: ReturnType<typeof parseManifest>;
  try {
    parsed = parseManifest(JSON.parse(readFileSync(manifestFile, 'utf8')));
  } catch (err) {
    return { plugin: null, sample, problems: [`plugin.json is not JSON: ${err instanceof Error ? err.message : err}`], warnings };
  }
  if ('problems' in parsed) return { plugin: null, sample, problems: parsed.problems.map((p) => `plugin.json: ${p}`), warnings };
  const manifest = parsed.manifest;
  if (folder.split(/[\\/]/).pop() !== manifest.name) problems.push(`The folder must be named "${manifest.name}", as the plugin.`);
  const entry = manifest.entry ? resolve(folder, manifest.entry) : null;
  if (manifest.server) {
    const server = resolve(folder, manifest.server);
    if (!server.startsWith(folder) || !existsSync(server)) problems.push(`The server module ${manifest.server} is not in the folder.`);
  }
  if (!entry || !manifest.entry) {
    // No components: nothing is drawn in the frame.
  } else if (!entry.startsWith(folder) || !existsSync(entry)) problems.push(`The entry file ${manifest.entry} is not in the folder.`);
  else {
    const code = readFileSync(entry, 'utf8');
    try {
      new Function(code);
    } catch (err) {
      problems.push(`${manifest.entry} does not compile: ${err instanceof Error ? err.message : err}`);
    }
    for (const c of manifest.components) if (!code.includes(c.tag)) warnings.push(`${manifest.entry} never names ${c.tag}: does it call platform.defineComponent('${c.tag}', …)?`);
  }
  const sampleFile = join(folder, SAMPLE_FILE);
  if (existsSync(sampleFile)) {
    try {
      const read = SampleSchema.safeParse(JSON.parse(readFileSync(sampleFile, 'utf8')));
      if (read.success) sample = read.data;
      else problems.push(`${SAMPLE_FILE}: ${read.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    } catch (err) {
      problems.push(`${SAMPLE_FILE} is not JSON: ${err instanceof Error ? err.message : err}`);
    }
  } else if (manifest.components.length || manifest.formats.length) warnings.push(`No ${SAMPLE_FILE}: the examples are drawn without data.`);
  return { plugin: pluginFrom(manifest, folder, false), sample, problems, warnings };
}

/** The platform's plugins with the one being written added (it replaces an installed one of the same name). */
function registryWith(plugin: Plugin, pluginsDir: string): { registry: PluginRegistry; clashes: string[] } {
  const installed = PluginRegistry.load(pluginsDir, () => undefined)
    .list()
    .filter((p) => p.name !== plugin.name);
  const taken = new Map(installed.flatMap((p) => p.components.map((c) => [c.tag, p.name] as const)));
  const clashes = plugin.components.filter((c) => taken.has(c.tag)).map((c) => `${c.tag} is already a component of the plugin "${taken.get(c.tag)}".`);
  return { registry: new PluginRegistry([...installed, plugin]), clashes };
}

const dataFor = (sample: Sample) => Object.fromEntries(Object.entries(sample).map(([k, v]) => [k, { ...v, truncated: false }]));

/**
 * Checks a plugin as the server will read it, then draws every component's
 * example with the sample data, light and dark, in the server's browser.
 * Problems make it fail; warnings do not.
 */
export async function checkPlugin(o: { dir: string; pluginsDir: string; pictures?: string | undefined; browser?: string | undefined }): Promise<{ ok: boolean; lines: string[] }> {
  const read = readPlugin(o.dir);
  const lines = [...read.problems.map((p) => `✗ ${p}`), ...read.warnings.map((w) => `! ${w}`)];
  if (!read.plugin) return { ok: false, lines };
  const plugin = read.plugin;
  const { registry, clashes } = registryWith(plugin, o.pluginsDir);
  lines.push(...clashes.map((c) => `✗ ${c}`));
  if (read.problems.length || clashes.length) return { ok: false, lines };
  let ok = true;
  for (const theme of plugin.themes) lines.push(`✓ theme ${theme.id}: its colors read well on the page`);
  if (plugin.server) {
    // Its server code, loaded as the server loads it, and each format tried with the sample data.
    const loaded = await ServerPlugins.load(new PluginRegistry([plugin]), [plugin.name], (m) => {
      ok = false;
      lines.push(`✗ ${m}`);
    });
    for (const k of loaded.kinds) lines.push(`✓ connector ${k.kind}: exported (try it with a connection of a team: ${k.example})`);
    const [name, source] = Object.entries(read.sample)[0] ?? ['data', { columns: [], rows: [] }];
    for (const f of loaded.formats) {
      try {
        const file = await loaded.write(f.id, { title: name, columns: source.columns, rows: source.rows, locale: 'en-US' });
        if (!file.length) throw new Error('it wrote an empty file');
        lines.push(`✓ format ${f.id}: wrote ${file.length} bytes from "${name}"`);
        if (o.pictures) {
          mkdirSync(o.pictures, { recursive: true });
          writeFileSync(join(o.pictures, `${name}.${f.extension}`), file);
        }
      } catch (err) {
        ok = false;
        lines.push(`✗ format ${f.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }
  // Only components are drawn: a plugin without them needs no browser.
  if (!plugin.components.length) return { ok, lines };
  const renderer = createPageRenderer(registry, { executablePath: o.browser });
  try {
    if (!(await renderer.available())) {
      return { ok: false, lines: [...lines, '✗ No browser to draw the examples with: install one with npx playwright install chromium, or name it with --browser.'] };
    }
    if (o.pictures) mkdirSync(o.pictures, { recursive: true });
    for (const c of plugin.components) {
      for (const theme of ['light', 'dark'] as const) {
        try {
          const shot = await renderer.screenshot({
            html: `<section data-block="Example">${c.example}</section>`,
            plugins: ['core', plugin.name],
            data: dataFor(read.sample),
            filters: {},
            locale: 'en-US',
            currency: 'USD',
            theme,
            device: 'desktop',
            block: 'Example',
          });
          const { errors, overflow, empty } = shot.problems;
          for (const e of errors) {
            ok = false;
            lines.push(`✗ ${c.tag} (${theme}): ${e.message}`);
          }
          if (overflow.length) lines.push(`! ${c.tag} (${theme}): wider than its block`);
          if (empty.length && Object.keys(read.sample).length) lines.push(`! ${c.tag} (${theme}): drawn with no data`);
          if (!errors.length) lines.push(`✓ ${c.tag} (${theme}): drawn, ${shot.width}×${shot.height} px`);
          if (o.pictures) writeFileSync(join(o.pictures, `${c.tag}-${theme}.jpg`), shot.images[0]!);
        } catch (err) {
          ok = false;
          lines.push(`✗ ${c.tag} (${theme}): ${err instanceof Error ? err.message.split('\n')[0] : err}`);
        }
      }
    }
  } finally {
    await renderer.close();
  }
  return { ok, lines };
}

/** The page that shows a plugin's components in the real frame; it asks for the files the frame needs and draws again when they change. */
const PREVIEW_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Plugin preview</title>
<style>
  body { margin: 0; font: 14px/1.45 system-ui, sans-serif; background: #f4f5f7; color: #15171b; }
  body.dark { background: #0e1013; color: #edeff2; }
  header { display: flex; gap: 12px; align-items: center; padding: 12px 20px; border-bottom: 1px solid #e2e5e9; }
  body.dark header { border-color: #2a2e35; }
  main { padding: 20px; display: flex; flex-direction: column; gap: 24px; max-width: 1200px; }
  h2 { font-size: 15px; margin: 0 0 4px; } p { margin: 0 0 8px; opacity: 0.7; } code { font-size: 12px; }
  iframe { width: 100%; border: 0; display: block; }
  .widths { display: grid; grid-template-columns: 2fr 1fr; gap: 16px; align-items: start; }
  .problems { color: #b93d0a; white-space: pre-wrap; }
</style>
</head>
<body>
<header><strong id="title">Plugin preview</strong><button id="theme" type="button">Dark</button><span id="note"></span></header>
<main id="list"></main>
<script>
(async function () {
  let theme = 'light';
  let state = await (await fetch('/state.json')).json();
  const frames = [];
  const texts = new Map();
  const get = (url, as) => {
    if (!texts.has(url)) texts.set(url, fetch(url).then((r) => (as === 'bytes' ? r.arrayBuffer() : r.text())));
    return texts.get(url);
  };
  function draw(f) {
    f.frame.contentWindow.postMessage({ type: 'render', html: '<section data-block="Example">' + f.example + '</section>', data: state.data, filters: {}, theme, locale: 'en-US', currency: 'USD' }, '*');
  }
  window.addEventListener('message', async (e) => {
    const f = frames.find((x) => x.frame.contentWindow === e.source);
    if (!f || !e.data) return;
    const d = e.data;
    if (d.type === 'scripts-needed') {
      const all = await Promise.all(d.scripts.map((s) => get(s.src + '?v=' + s.v)));
      const css = d.style ? await get(d.style.src + '?v=' + d.style.v) : null;
      const fonts = await Promise.all((d.fonts || []).map((src) => get(src, 'bytes')));
      e.source.postMessage({ type: 'scripts', texts: all, ...(css ? { css, fonts } : {}) }, '*');
    } else if (d.type === 'ready') draw(f);
    else if (d.type === 'height') f.frame.style.height = Math.min(d.height, 2000) + 'px';
    else if (d.type === 'error') f.problems.textContent = String(d.message || '');
  });
  document.getElementById('title').textContent = state.title + ' · ' + state.name + ' ' + state.version;
  document.getElementById('note').textContent = state.problems.join(' · ');
  for (const c of state.components) {
    const section = document.createElement('section');
    section.innerHTML = '<h2></h2><p></p><code></code><div class="problems"></div><div class="widths"></div>';
    section.querySelector('h2').textContent = c.title + ' <' + c.tag + '>';
    section.querySelector('p').textContent = c.description;
    section.querySelector('code').textContent = c.example;
    // Wide and narrow: a block may take most of the page or a third of it.
    for (const w of ['wide', 'narrow']) {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.src = '/frame?plugins=core,' + encodeURIComponent(state.name);
      frame.title = c.tag + ' ' + w;
      section.querySelector('.widths').appendChild(frame);
      frames.push({ frame, example: c.example, problems: section.querySelector('.problems') });
    }
    document.getElementById('list').appendChild(section);
  }
  document.getElementById('theme').onclick = () => {
    theme = theme === 'light' ? 'dark' : 'light';
    document.body.classList.toggle('dark', theme === 'dark');
    document.getElementById('theme').textContent = theme === 'light' ? 'Dark' : 'Light';
    frames.forEach(draw);
  };
  // Saved files are drawn again.
  setInterval(async () => {
    const now = await (await fetch('/state.json')).json();
    if (now.stamp !== state.stamp) location.reload();
  }, 1500);
})();
</script>
</body>
</html>`;

/** Serves the preview page on this machine; changes to the plugin's files reload it. */
export function previewPlugin(o: { dir: string; pluginsDir: string; port: number }): { url: string; close: () => void } {
  const folder = resolve(o.dir);
  const stamp = () =>
    ['plugin.json', SAMPLE_FILE, ...(readPlugin(folder).plugin?.entry ? [readPlugin(folder).plugin!.entry!] : [])]
      .map((f) => (existsSync(join(folder, f)) ? statSync(join(folder, f)).mtimeMs : 0))
      .join('-');
  const first = readPlugin(folder);
  if (!first.plugin) throw new Error(first.problems.join('\n'));
  const app = new Hono();
  app.get('/', (c) => c.html(PREVIEW_PAGE));
  app.get('/state.json', (c) => {
    const read = readPlugin(folder);
    const plugin = read.plugin ?? first.plugin!;
    return c.json({
      name: plugin.name,
      title: plugin.title,
      version: plugin.version,
      components: plugin.components.map((x) => ({ tag: x.tag, title: x.title, description: x.description, example: x.example })),
      data: dataFor(read.sample),
      problems: [...read.problems, ...read.warnings],
      stamp: stamp(),
    });
  });
  // The frame's files, with the plugin read from its folder on every request.
  staticRoutes(app, registryWith(first.plugin, o.pluginsDir).registry);
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: o.port });
  return { url: `http://127.0.0.1:${o.port}`, close: () => server.close() };
}
