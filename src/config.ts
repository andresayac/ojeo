import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isCurrency } from './shared/template.js';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';

const Env = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  ALLOWED_HOSTS: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  DATA_DIR: z.string().default('./data'),
  SECRET_KEY: z.string().optional(),
  NODE_ENV: z.string().optional(),
  PUBLIC_URL: z.string().url().optional(),
  PLUGINS_DIR: z.string().default('./plugins'),
  TIMEZONE: z.string().default('UTC'),
  LOCALE: z.string().default('en-US'),
  CURRENCY: z.string().default('USD'),
  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().optional(),
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_NAME: z.string().optional(),
});

export interface Config {
  host: string;
  port: number;
  allowedHosts?: string[];
  databaseUrl?: string;
  dataDir: string;
  secretKey: Buffer;
  production: boolean;
  /** Address people use to open the platform, for links. Defaults to http://HOST:PORT. */
  publicUrl: string;
  pluginsDir: string;
  /** Time zone that defines "today" for date filters. */
  timeZone: string;
  /** Number and date formatting in dashboards. */
  locale: string;
  /** Currency of money figures for teams that set none (ISO 4217). */
  currency: string;
  /** Outgoing mail for invitations and password recovery. Without it, people get links to copy. */
  mail?: { smtpUrl: string; from: string };
  /** Installation admin to create on start when there is none (Docker installs). */
  admin?: { email: string; name?: string };
}

/** Loads `.env` if present. Variables already set in the environment win. */
export function loadDotEnv(): void {
  try {
    process.loadEnvFile();
  } catch {
    // No .env file: use the environment as is.
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  const production = e.NODE_ENV === 'production';
  const dataDir = resolve(e.DATA_DIR);
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: e.TIMEZONE });
  } catch {
    throw new Error(`Invalid configuration: TIMEZONE "${e.TIMEZONE}" is not a known time zone (e.g. Europe/Madrid).`);
  }
  if (!isCurrency(e.CURRENCY)) throw new Error(`Invalid configuration: CURRENCY "${e.CURRENCY}" is not an ISO 4217 currency code (e.g. EUR, USD).`);
  const config: Config = {
    host: e.HOST,
    port: e.PORT,
    dataDir,
    secretKey: readSecretKey(e.SECRET_KEY, dataDir, production),
    production,
    publicUrl: (e.PUBLIC_URL ?? `http://${e.HOST === '0.0.0.0' ? 'localhost' : e.HOST}:${e.PORT}`).replace(/\/$/, ''),
    pluginsDir: resolve(e.PLUGINS_DIR),
    timeZone: e.TIMEZONE,
    locale: e.LOCALE,
    currency: e.CURRENCY,
  };
  const hosts = e.ALLOWED_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean);
  if (hosts?.length) config.allowedHosts = hosts;
  else if (!['127.0.0.1', 'localhost', '::1'].includes(e.HOST)) {
    // Listening beyond this machine: only answer to the public address (DNS rebinding protection).
    // localhost stays allowed for health checks from inside the machine or container.
    config.allowedHosts = [...new Set([new URL(config.publicUrl).hostname, 'localhost', '127.0.0.1'])];
  }
  if (e.ADMIN_EMAIL?.trim()) {
    config.admin = { email: e.ADMIN_EMAIL.trim().toLowerCase(), ...(e.ADMIN_NAME?.trim() ? { name: e.ADMIN_NAME.trim() } : {}) };
  }
  if (e.DATABASE_URL) config.databaseUrl = e.DATABASE_URL;
  if (e.SMTP_URL) {
    if (!/^smtps?:\/\//.test(e.SMTP_URL)) {
      throw new Error('Invalid configuration: SMTP_URL must start with smtp:// or smtps://, e.g. smtps://user:password@smtp.example.com:465');
    }
    if (!e.MAIL_FROM) throw new Error('Invalid configuration: MAIL_FROM is required with SMTP_URL, e.g. Dashboards <dashboards@example.com>');
    config.mail = { smtpUrl: e.SMTP_URL, from: e.MAIL_FROM };
  }
  return config;
}

function readSecretKey(value: string | undefined, dataDir: string, production: boolean): Buffer {
  if (value) return decodeKey(value, 'SECRET_KEY');
  if (production) {
    throw new Error('SECRET_KEY is missing. In production the encryption key is never generated automatically.');
  }
  const file = join(dataDir, 'secret.key');
  if (existsSync(file)) return decodeKey(readFileSync(file, 'utf8').trim(), file);
  mkdirSync(dataDir, { recursive: true });
  const key = randomBytes(32);
  writeFileSync(file, key.toString('base64') + '\n', { mode: 0o600 });
  console.warn(`Created a development encryption key in ${file}. In production, set SECRET_KEY.`);
  return key;
}

function decodeKey(value: string, source: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) {
    throw new Error(`${source} must be a 32-byte key in base64 (it has ${key.length} bytes).`);
  }
  return key;
}
