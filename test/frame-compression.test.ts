import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { buildWorld, type World } from './helpers.js';

/** The frame's page is sent compressed, like the app's files, and the same page compresses once. */

let world: World;
let app: Hono;

const frame = async (path: string, acceptEncoding?: string) => {
  const res = await app.request(`http://localhost${path}`, { headers: { host: 'localhost', ...(acceptEncoding ? { 'accept-encoding': acceptEncoding } : {}) } });
  return { res, body: Buffer.from(await res.arrayBuffer()) };
};

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
});

afterAll(async () => {
  await world?.db.close();
});

describe('the frame page', () => {
  it('goes as it is to a browser that accepts no compression', async () => {
    const { res, body } = await frame('/frame?plugins=funnel');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('vary')).toBe('accept-encoding');
    expect(body.toString('utf8')).toMatch(/^<!doctype html>/);
  });

  it('is compressed with brotli or gzip, keeping its headers', async () => {
    const plain = (await frame('/frame?plugins=funnel')).body.toString('utf8');
    const br = await frame('/frame?plugins=funnel', 'gzip, deflate, br, zstd');
    expect(br.res.headers.get('content-encoding')).toBe('br');
    expect(br.res.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(br.res.headers.get('cache-control')).toBe('no-store');
    expect(brotliDecompressSync(br.body).toString('utf8')).toBe(plain);
    expect(br.body.length).toBeLessThan(plain.length / 2);

    const gz = await frame('/frame?plugins=funnel', 'gzip');
    expect(gz.res.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(gz.body).toString('utf8')).toBe(plain);
  });

  it('compresses each distinct page: other plugins make another page', async () => {
    const first = await frame('/frame?plugins=funnel', 'br');
    const again = await frame('/frame?plugins=funnel', 'br');
    expect(again.body.equals(first.body)).toBe(true);
    const core = await frame('/frame', 'br');
    expect(brotliDecompressSync(core.body).toString('utf8')).not.toContain('/plugins/funnel/');
    expect(brotliDecompressSync(first.body).toString('utf8')).toContain('/plugins/funnel/');
  });
});
