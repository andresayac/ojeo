import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { componentGuide } from '../src/plugin-contract.js';
import { checkPlugin, newPlugin, previewPlugin } from '../src/plugin-kit.js';
import { parseManifest, PLATFORM_CONTRACT, PluginRegistry } from '../src/plugins.js';
import { createPageRenderer } from '../src/render.js';

/** The plugin kit: a plugin to start from, a check that draws its examples, and a preview of them. */

const PLUGINS = resolve('plugins');
let dir = '';
let browser = false;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'plugin-kit-'));
  const probe = createPageRenderer(PluginRegistry.load(PLUGINS, () => undefined));
  browser = await probe.available();
  await probe.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('a new plugin', () => {
  it('is a working folder: manifest, code, sample data and a README with the contract', () => {
    const files = newPlugin({ name: 'acme-charts', dir });
    expect(files.map((f) => f.split(/[\\/]/).pop())).toEqual(['plugin.json', 'index.js', 'sample-data.json', 'README.md']);
    const manifest = JSON.parse(readFileSync(join(dir, 'acme-charts', 'plugin.json'), 'utf8'));
    expect(manifest).toMatchObject({ name: 'acme-charts', platform: PLATFORM_CONTRACT, components: [{ tag: 'pt-acme-charts-meter' }] });
    expect('manifest' in parseManifest(manifest)).toBe(true);
    expect(readFileSync(join(dir, 'acme-charts', 'README.md'), 'utf8')).toContain('platform.defineComponent');
    expect(() => newPlugin({ name: 'acme-charts', dir })).toThrow(/already exists/);
    expect(() => newPlugin({ name: 'Acme Charts', dir })).toThrow(/lowercase letters/);
  });

  it('says what the server would refuse in a manifest', () => {
    const manifest = JSON.parse(readFileSync(join(dir, 'acme-charts', 'plugin.json'), 'utf8'));
    expect(parseManifest({ ...manifest, platform: PLATFORM_CONTRACT + 1 })).toEqual({ problems: [expect.stringMatching(/written for version 2 of the platform's contract/)] });
    expect(parseManifest({ ...manifest, components: [{ ...manifest.components[0], tag: 'pt-x-meter' }] })).toEqual({
      problems: [expect.stringMatching(/pt-x- are for teams' own components/)],
    });
    expect('problems' in parseManifest({ name: 'x' })).toBe(true);
  });
});

describe('checking a plugin', () => {
  it('refuses a folder that is not one, and a manifest with problems, before drawing anything', async () => {
    expect(await checkPlugin({ dir: join(dir, 'nothing'), pluginsDir: PLUGINS })).toMatchObject({ ok: false, lines: [expect.stringMatching(/No plugin.json/)] });
    newPlugin({ name: 'too-new', dir });
    const file = join(dir, 'too-new', 'plugin.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), platform: 99 }));
    const result = await checkPlugin({ dir: join(dir, 'too-new'), pluginsDir: PLUGINS });
    expect(result.ok).toBe(false);
    expect(result.lines.join('\n')).toMatch(/version 99 of the platform's contract/);
  });

  it('draws every example with the sample data, light and dark, and says what failed', async (ctx) => {
    if (!browser) ctx.skip();
    const good = await checkPlugin({ dir: join(dir, 'acme-charts'), pluginsDir: PLUGINS });
    expect(good).toMatchObject({ ok: true });
    expect(good.lines.filter((l) => l.startsWith('✓'))).toEqual([expect.stringMatching(/pt-acme-charts-meter \(light\): drawn/), expect.stringMatching(/pt-acme-charts-meter \(dark\): drawn/)]);
    // The example names a column the sample data does not have: the component says so, and the check fails.
    newPlugin({ name: 'broken', dir });
    const file = join(dir, 'broken', 'plugin.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    manifest.components[0].example = manifest.components[0].example.replace('value="done"', 'value="nope"');
    writeFileSync(file, JSON.stringify(manifest));
    const bad = await checkPlugin({ dir: join(dir, 'broken'), pluginsDir: PLUGINS });
    expect(bad.ok).toBe(false);
    expect(bad.lines).toContain('✗ pt-broken-meter (light): value: "nope" is not a column of the data.');
  }, 120_000);
});

describe('the contract', () => {
  it('is written out in docs/plugins.md as the assistant and the kit read it', () => {
    const docs = readFileSync(resolve('docs/plugins.md'), 'utf8');
    // Every line of the guide that says what a component gets or how it is written.
    for (const line of componentGuide().split('\n').filter((l) => l.startsWith('- '))) expect(docs, line).toContain(line);
  });
});

describe('previewing a plugin', () => {
  it('serves a page that draws its examples in the real frame, with the plugin’s own script', async () => {
    const preview = previewPlugin({ dir: join(dir, 'acme-charts'), pluginsDir: PLUGINS, port: 41_871 });
    try {
      const page = await (await fetch(`${preview.url}/`)).text();
      expect(page).toContain('Plugin preview');
      const state = await (await fetch(`${preview.url}/state.json`)).json();
      expect(state).toMatchObject({ name: 'acme-charts', components: [{ tag: 'pt-acme-charts-meter' }], data: { progress: { rows: [['North', 31], ['South', 26]] } } });
      const frame = await (await fetch(`${preview.url}/frame?plugins=core,acme-charts`)).text();
      expect(frame).toContain('/plugins/acme-charts/index.js');
      const code = await fetch(`${preview.url}/plugins/acme-charts/index.js`);
      expect(code.status).toBe(200);
    } finally {
      preview.close();
    }
  });
});
