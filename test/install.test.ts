import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { ensureInstallationAdmin } from '../src/bootstrap.js';
import { readPasswordReset } from '../src/access.js';
import { invitationMail, resetMail } from '../src/mail.js';
import { buildWorld, type World } from './helpers.js';

/** What a Docker installation relies on: configuration from the environment and the first admin. */

const KEY = randomBytes(32).toString('base64');

describe('configuration', () => {
  it('only answers to the public address when listening beyond this machine', () => {
    const c = loadConfig({ HOST: '0.0.0.0', PUBLIC_URL: 'https://dashboards.example.com', SECRET_KEY: KEY, NODE_ENV: 'production' });
    expect(c.allowedHosts).toEqual(['dashboards.example.com', 'localhost', '127.0.0.1']);
    expect(c.publicUrl).toBe('https://dashboards.example.com');
  });

  it('adds extra host names to the defaults, and needs no list on localhost', () => {
    // ALLOWED_HOSTS adds names: the public address and localhost (the container's health check) keep answering.
    expect(
      loadConfig({ HOST: '0.0.0.0', PUBLIC_URL: 'https://dash.example.com', ALLOWED_HOSTS: 'A.example.com, b.example.com:8443', SECRET_KEY: KEY }).allowedHosts,
    ).toEqual(['dash.example.com', 'localhost', '127.0.0.1', 'a.example.com', 'b.example.com']);
    expect(loadConfig({ HOST: '127.0.0.1', SECRET_KEY: KEY }).allowedHosts).toBeUndefined();
    expect(loadConfig({ HOST: '0.0.0.0', SECRET_KEY: KEY }).allowedHosts).toEqual(['localhost', '127.0.0.1']);
  });

  it('treats empty variables from Docker Compose as unset', () => {
    const c = loadConfig({ HOST: '0.0.0.0', SECRET_KEY: KEY, ALLOWED_HOSTS: '', SMTP_URL: '', MAIL_FROM: '', ADMIN_EMAIL: '', ADMIN_NAME: '' });
    expect(c.mail).toBeUndefined();
    expect(c.admin).toBeUndefined();
  });

  it('refuses production without an encryption key', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/SECRET_KEY is missing/);
  });
});

describe('first installation admin', () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('only gives advice when nobody is named', async () => {
    const lines = await ensureInstallationAdmin(world.db, { publicUrl: 'http://x' });
    expect(lines.join('\n')).toMatch(/No installation admin yet/);
  });

  it('creates the admin and prints a link to choose the password, again on every start until it is used', async () => {
    const first = await ensureInstallationAdmin(world.db, { admin: { email: 'root@demo.com', name: 'Root' }, publicUrl: 'https://d.example.com' });
    expect(first[0]).toBe('Created root@demo.com as installation admin.');
    const token1 = /\/reset\/([\w-]+)$/.exec(first.find((l) => l.includes('/reset/'))!)![1]!;
    expect(await readPasswordReset(world.db, token1)).toEqual({ email: 'root@demo.com' });

    const second = await ensureInstallationAdmin(world.db, { admin: { email: 'root@demo.com' }, publicUrl: 'https://d.example.com' });
    const token2 = /\/reset\/([\w-]+)$/.exec(second.find((l) => l.includes('/reset/'))!)![1]!;
    expect(token2).not.toBe(token1);
    expect(await readPasswordReset(world.db, token1)).toBeNull();
    const admin = await world.db.query<{ is_admin: boolean; name: string }>('SELECT is_admin, name FROM users WHERE email = $1', ['root@demo.com']);
    expect(admin[0]).toEqual({ is_admin: true, name: 'Root' });
  });

  it('promotes an existing person only while the installation has no admin, then stays quiet', async () => {
    // root@demo.com is an admin already: a revoked or replaced ADMIN_EMAIL is not promoted again.
    const refused = await ensureInstallationAdmin(world.db, { admin: { email: 'ana@demo.com' }, publicUrl: 'http://x' });
    expect(refused[0]).toMatch(/not an installation admin and the installation already has some/);
    expect((await world.db.query<{ is_admin: boolean }>('SELECT is_admin FROM users WHERE email = $1', ['ana@demo.com']))[0]?.is_admin).toBe(false);

    await world.db.query('UPDATE users SET is_admin = false');
    const lines = await ensureInstallationAdmin(world.db, { admin: { email: 'ana@demo.com' }, publicUrl: 'http://x' });
    expect(lines).toEqual(['ana@demo.com is now an installation admin.']);
    expect(await ensureInstallationAdmin(world.db, { admin: { email: 'ana@demo.com' }, publicUrl: 'http://x' })).toEqual([]);
  });
});

describe('emails in the installation language', () => {
  const expiresAt = new Date('2026-12-10T17:43:00Z');
  it('writes invitations and password links in Spanish for a Spanish installation', () => {
    const es = { locale: 'es-ES', timeZone: 'Europe/Madrid' };
    const team = invitationMail({ to: 'a@b.com', url: 'https://x/invite/t', invitedBy: 'Ana', kind: 'team', team: 'España', organization: 'Acme', role: 'viewer', expiresAt }, es);
    expect(team.subject).toBe('Ana te ha invitado a España (Acme)');
    expect(team.text).toContain('al equipo España de Acme como lector.');
    expect(team.text).toContain('hasta el 10 de diciembre de 2026 a las 18:43.');
    const org = invitationMail({ to: 'a@b.com', url: 'https://x/invite/t', invitedBy: 'Ana', kind: 'organization', organization: 'Acme', expiresAt }, es);
    expect(org.subject).toBe('Ana te ha invitado a administrar Acme');
    expect(resetMail({ to: 'a@b.com', url: 'https://x/reset/t', expiresAt }, es).subject).toBe('Elige una contraseña nueva');
  });

  it('keeps English elsewhere', () => {
    const en = { locale: 'en-US', timeZone: 'UTC' };
    const mail = invitationMail({ to: 'a@b.com', url: 'u', invitedBy: 'Ana', kind: 'team', team: 'Sales', organization: 'Acme', role: 'lead', expiresAt }, en);
    expect(mail.subject).toBe('Ana invited you to Sales (Acme)');
    expect(mail.text).toContain('as lead.');
    expect(resetMail({ to: 'a@b.com', url: 'u', expiresAt }, en).subject).toBe('Set a new password');
  });
});
