import { randomBytes } from 'node:crypto';
import { auth, type OAuthClientMetadata, type OAuthClientProvider, type StoredOAuthClientInformation, type StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { endpointOf, type AppRow } from './apps.js';
import { AccountNeeded, AppError, appFailure, type AppEndpoint } from './client.js';

/**
 * Each person's own account in an application (MCP-10). A team lead chooses
 * who the application sees asking: the team's key, each person's account,
 * or each person's account and the team's key for whoever has not connected
 * one. A person connects theirs once with the application's own sign-in
 * (OAuth 2.1 with PKCE, as MCP servers with accounts have it): the platform
 * registers itself with the application the first time, sends the person
 * there, and keeps the tokens it gets back, encrypted. From then on every
 * call made for that person (their questions, the actions they confirm, the
 * dashboards they look at, the deliveries they schedule) goes with their
 * token, which is refreshed when it expires. The application decides what
 * each one sees.
 */

export const SIGN_INS = ['team', 'person', 'person_or_team'] as const;
export type SignIn = (typeof SIGN_INS)[number];

/** Where the application sends the person back, on the platform's address. */
export const SIGN_IN_CALLBACK = '/api/apps/sign-in/callback';
/** A sign-in not finished within this time is forgotten. */
const SIGN_IN_TTL_MS = 15 * 60_000;

type AppSignInRow = Pick<AppRow, 'id' | 'name' | 'url'>;

/** The platform as the application's OAuth client, for one person: what it keeps, and where. */
class AccountProvider implements OAuthClientProvider {
  /** Where to send the person, once a sign-in started. */
  authorizationUrl: URL | null = null;
  readonly #state = randomBytes(24).toString('base64url');

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly app: AppSignInRow,
    private readonly userId: string,
    private readonly publicUrl: string,
    /** start: a sign-in begins; finish: the person came back with a code; use: calls with their token. */
    private readonly mode: 'start' | 'finish' | 'use',
    private readonly verifier?: string,
  ) {}

  get redirectUrl(): string {
    return `${this.publicUrl.replace(/\/+$/, '')}${SIGN_IN_CALLBACK}`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Dashboard platform',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  state(): string {
    return this.#state;
  }

  async clientInformation(): Promise<StoredOAuthClientInformation | undefined> {
    const rows = await this.db.query<{ oauth_client: string | null }>('SELECT oauth_client FROM apps WHERE id = $1', [this.app.id]);
    const sealed = rows[0]?.oauth_client;
    return sealed ? (JSON.parse(this.box.open(sealed)) as StoredOAuthClientInformation) : undefined;
  }

  async saveClientInformation(info: StoredOAuthClientInformation): Promise<void> {
    await this.db.query('UPDATE apps SET oauth_client = $2 WHERE id = $1', [this.app.id, this.box.seal(JSON.stringify(info))]);
  }

  async tokens(): Promise<StoredOAuthTokens | undefined> {
    const rows = await this.db.query<{ tokens: string }>('SELECT tokens FROM app_accounts WHERE app_id = $1 AND user_id = $2', [this.app.id, this.userId]);
    return rows[0] ? (JSON.parse(this.box.open(rows[0].tokens)) as StoredOAuthTokens) : undefined;
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    await this.db.query(
      `INSERT INTO app_accounts (app_id, user_id, tokens) VALUES ($1, $2, $3)
       ON CONFLICT (app_id, user_id) DO UPDATE SET tokens = EXCLUDED.tokens, updated_at = now()`,
      [this.app.id, this.userId, this.box.seal(JSON.stringify(tokens))],
    );
  }

  redirectToAuthorization(url: URL): void {
    // Only a sign-in the person started sends them anywhere; a call that finds no valid token stops and says so.
    if (this.mode !== 'start') throw new AccountNeeded(`"${this.app.name}" needs the person to sign in again.`);
    this.authorizationUrl = url;
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    if (this.mode !== 'start') return;
    await this.db.query('INSERT INTO app_sign_ins (state, app_id, user_id, verifier) VALUES ($1, $2, $3, $4)', [
      this.#state,
      this.app.id,
      this.userId,
      this.box.seal(codeVerifier),
    ]);
  }

  codeVerifier(): string {
    if (!this.verifier) throw new AccountNeeded('The sign-in has no code verifier.');
    return this.verifier;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    if (scope === 'all' || scope === 'tokens') await this.db.query('DELETE FROM app_accounts WHERE app_id = $1 AND user_id = $2', [this.app.id, this.userId]);
    if (scope === 'all' || scope === 'client') await this.db.query('UPDATE apps SET oauth_client = NULL WHERE id = $1', [this.app.id]);
  }
}

/** Why a sign-in could not start or finish, in words. */
function signInFailed(app: string, err: unknown): UserError {
  if (err instanceof UserError) return err;
  const reason = (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 300);
  return new UserError(`Signing in to "${app}" did not work: ${reason}`, 'invalid', 'app.sign_in_failed', { p1: app, p2: reason });
}

/**
 * Starts a person's sign-in to an application: the address to send them to.
 * A new sign-in replaces the account they had (to change accounts).
 */
export async function startSignIn(s: { db: Db; box: SecretBox; publicUrl: string }, app: AppSignInRow & { sign_in: string }, userId: string): Promise<{ url: string }> {
  if (app.sign_in === 'team') throw new UserError(`"${app.name}" is used with the team's key: there is no account of your own to connect.`, 'invalid', 'app.team_key', { p1: app.name });
  await s.db.query('DELETE FROM app_accounts WHERE app_id = $1 AND user_id = $2', [app.id, userId]);
  await s.db.query(`DELETE FROM app_sign_ins WHERE created_at < now() - interval '1 hour'`);
  const provider = new AccountProvider(s.db, s.box, app, userId, s.publicUrl, 'start');
  try {
    await auth(provider, { serverUrl: app.url });
  } catch (err) {
    throw signInFailed(app.name, err);
  }
  if (!provider.authorizationUrl) throw signInFailed(app.name, new Error('it did not send to a sign-in page'));
  return { url: provider.authorizationUrl.toString() };
}

/** Finishes a sign-in when the person comes back with a code: their account is kept. The application's row, for where to go next. */
export async function finishSignIn(s: { db: Db; box: SecretBox; publicUrl: string }, input: { state: string; code: string; userId: string }): Promise<AppRow> {
  const rows = await s.db.query<{ app_id: string; user_id: string; verifier: string; created_at: Date | string }>('DELETE FROM app_sign_ins WHERE state = $1 RETURNING *', [input.state]);
  const row = rows[0];
  // Only the person who started it finishes it, and soon.
  if (!row || row.user_id !== input.userId || Date.now() - new Date(row.created_at).getTime() > SIGN_IN_TTL_MS) {
    throw new UserError('This sign-in is not valid any more: start it again.', 'invalid', 'app.sign_in_expired');
  }
  const app = (await s.db.query<AppRow>('SELECT * FROM apps WHERE id = $1', [row.app_id]))[0];
  if (!app) throw new UserError('This sign-in is not valid any more: start it again.', 'invalid', 'app.sign_in_expired');
  const provider = new AccountProvider(s.db, s.box, app, input.userId, s.publicUrl, 'finish', s.box.open(row.verifier));
  try {
    await auth(provider, { serverUrl: app.url, authorizationCode: input.code });
  } catch (err) {
    throw signInFailed(app.name, err);
  }
  return app;
}

/** Forgets a person's account in an application. */
export async function disconnect(db: Db, appId: string, userId: string): Promise<void> {
  await db.query('DELETE FROM app_accounts WHERE app_id = $1 AND user_id = $2', [appId, userId]);
}

/** The team's applications that use each person's account, and whether this person connected theirs. */
export async function accountsOf(db: Db, teamId: string, userId: string) {
  const rows = await db.query<{ name: string; description: string; sign_in: SignIn; connected_at: Date | string | null }>(
    `SELECT a.name, a.description, a.sign_in, c.connected_at
       FROM apps a LEFT JOIN app_accounts c ON c.app_id = a.id AND c.user_id = $2
      WHERE a.team_id = $1 AND a.sign_in <> 'team' ORDER BY a.name`,
    [teamId, userId],
  );
  return rows.map((r) => ({ name: r.name, description: r.description, sign_in: r.sign_in, connected_at: r.connected_at ? new Date(r.connected_at).toISOString() : null }));
}

/**
 * How to reach an application for a person: with the team's key, or with
 * their own account (its token sent and refreshed by the client). A person
 * without one gets the team's key only where the lead allows it; otherwise
 * the call stops, saying they connect their account.
 */
export async function endpointFor(
  s: { db: Db; box: SecretBox; publicUrl: string },
  app: Pick<AppRow, 'id' | 'name' | 'url' | 'header_name' | 'secret' | 'timeout_ms' | 'sign_in'>,
  userId: string | null,
): Promise<AppEndpoint> {
  const signIn = app.sign_in ?? 'team';
  if (signIn === 'team') return endpointOf(s.box, app);
  const has = userId ? (await s.db.query('SELECT 1 FROM app_accounts WHERE app_id = $1 AND user_id = $2', [app.id, userId])).length > 0 : false;
  if (!has) {
    if (signIn === 'person_or_team' && app.secret) return endpointOf(s.box, app);
    throw appFailure(new AccountNeeded(`"${app.name}" asks for each person's own account.`), app.timeout_ms);
  }
  return { url: app.url, timeoutMs: app.timeout_ms, account: new AccountProvider(s.db, s.box, app, userId!, s.publicUrl, 'use') };
}

export { AppError };
