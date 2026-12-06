import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import {
  createGroup,
  createUser,
  deleteGroup,
  deleteUser,
  ERROR_SCHEMA,
  getGroup,
  getUser,
  listGroups,
  listUsers,
  patchGroup,
  patchUser,
  replaceGroup,
  replaceUser,
  resourceTypes,
  schemas,
  ScimError,
  scimOrganization,
  serviceProviderConfig,
} from '../scim.js';

/** Where an organization's directory reaches the platform. */
export const SCIM_PATH = '/scim/v2';
const BODY_LIMIT = 1024 * 1024;
const SCIM_JSON = 'application/scim+json';

/**
 * SCIM 2.0 endpoints for organizations' directories (RFC 7644): Users and
 * Groups, and what the server supports. Each request carries its
 * organization's token as a Bearer token; it reaches only that organization.
 */
export function scimRoutes(app: Hono, db: Db, publicUrl: string) {
  const base = `${publicUrl.replace(/\/+$/, '')}${SCIM_PATH}`;
  const answer = (c: Context, body: unknown, status: 200 | 201 = 200, headers: Record<string, string> = {}) =>
    c.body(JSON.stringify(body), status, { 'content-type': SCIM_JSON, 'cache-control': 'no-store', ...headers });
  const failure = (c: Context, status: number, detail: string, scimType?: string) =>
    c.body(JSON.stringify({ schemas: [ERROR_SCHEMA], status: String(status), ...(scimType ? { scimType } : {}), detail }), status as 400, {
      'content-type': SCIM_JSON,
      'cache-control': 'no-store',
      ...(status === 401 ? { 'WWW-Authenticate': 'Bearer realm="scim"' } : {}),
    });

  app.use(
    `${SCIM_PATH}/*`,
    bodyLimit({ maxSize: BODY_LIMIT, onError: (c) => failure(c, 413, 'The request is too large (at most 1 MB).') }),
  );

  /** A handler that runs for the token's organization, with SCIM's errors. */
  const scim =
    (handler: (c: Context, org: string) => Promise<Response>) =>
    async (c: Context): Promise<Response> => {
      const bearer = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('authorization') ?? '')?.[1];
      const org = await scimOrganization(db, bearer);
      if (!org) return failure(c, 401, 'Missing or unknown SCIM token: an organization admin creates one in the organization’s settings.');
      try {
        return await handler(c, org);
      } catch (err) {
        if (err instanceof ScimError) return failure(c, err.status, err.message, err.scimType);
        if (err instanceof UserError) return failure(c, err.kind === 'not_found' ? 404 : err.kind === 'forbidden' ? 403 : 400, err.message);
        console.error('[scim]', err instanceof Error ? err.message : err);
        return failure(c, 500, 'The request could not be completed.');
      }
    };

  const json = async (c: Context): Promise<Record<string, unknown>> => {
    try {
      const b = (await c.req.json()) as unknown;
      if (b && typeof b === 'object' && !Array.isArray(b)) return b as Record<string, unknown>;
    } catch {
      // Answered below.
    }
    throw new ScimError(400, 'The body is not a JSON object.', 'invalidSyntax');
  };
  const query = (c: Context) => ({
    filter: c.req.query('filter'),
    startIndex: c.req.query('startIndex'),
    count: c.req.query('count'),
    excludedAttributes: c.req.query('excludedAttributes'),
  });
  const id = (c: Context) => c.req.param('id') ?? '';

  app.get(`${SCIM_PATH}/ServiceProviderConfig`, scim(async (c) => answer(c, serviceProviderConfig(base))));
  app.get(`${SCIM_PATH}/ResourceTypes`, scim(async (c) => answer(c, resourceTypes(base))));
  app.get(
    `${SCIM_PATH}/ResourceTypes/:id`,
    scim(async (c) => {
      const found = resourceTypes(base).Resources.find((r) => r.id === id(c));
      if (!found) throw new ScimError(404, `There is no resource type ${id(c)}.`);
      return answer(c, found);
    }),
  );
  app.get(`${SCIM_PATH}/Schemas`, scim(async (c) => answer(c, schemas(base))));
  app.get(
    `${SCIM_PATH}/Schemas/:id`,
    scim(async (c) => {
      const found = schemas(base).Resources.find((r) => r.id === id(c));
      if (!found) throw new ScimError(404, `There is no schema ${id(c)}.`);
      return answer(c, found);
    }),
  );

  app.post(
    `${SCIM_PATH}/Users`,
    scim(async (c, org) => {
      const user = await createUser(db, org, await json(c), base);
      return answer(c, user, 201, { location: user.meta.location });
    }),
  );
  app.get(`${SCIM_PATH}/Users`, scim(async (c, org) => answer(c, await listUsers(db, org, query(c), base))));
  app.get(`${SCIM_PATH}/Users/:id`, scim(async (c, org) => answer(c, await getUser(db, org, id(c), base))));
  app.put(`${SCIM_PATH}/Users/:id`, scim(async (c, org) => answer(c, await replaceUser(db, org, id(c), await json(c), base))));
  app.patch(`${SCIM_PATH}/Users/:id`, scim(async (c, org) => answer(c, await patchUser(db, org, id(c), await json(c), base))));
  app.delete(
    `${SCIM_PATH}/Users/:id`,
    scim(async (c, org) => {
      await deleteUser(db, org, id(c));
      return c.body(null, 204);
    }),
  );

  app.post(
    `${SCIM_PATH}/Groups`,
    scim(async (c, org) => {
      const group = await createGroup(db, org, await json(c), base);
      return answer(c, group, 201, { location: group.meta.location });
    }),
  );
  app.get(`${SCIM_PATH}/Groups`, scim(async (c, org) => answer(c, await listGroups(db, org, query(c), base))));
  app.get(
    `${SCIM_PATH}/Groups/:id`,
    scim(async (c, org) => answer(c, await getGroup(db, org, id(c), base, !/\bmembers\b/i.test(c.req.query('excludedAttributes') ?? '')))),
  );
  app.put(`${SCIM_PATH}/Groups/:id`, scim(async (c, org) => answer(c, await replaceGroup(db, org, id(c), await json(c), base))));
  app.patch(`${SCIM_PATH}/Groups/:id`, scim(async (c, org) => answer(c, await patchGroup(db, org, id(c), await json(c), base))));
  app.delete(
    `${SCIM_PATH}/Groups/:id`,
    scim(async (c, org) => {
      await deleteGroup(db, org, id(c));
      return c.body(null, 204);
    }),
  );

  // Anything else under the path is not something the server has.
  app.all(`${SCIM_PATH}/*`, scim(async (c) => failure(c, 404, `There is nothing at ${c.req.path}.`)));
}
