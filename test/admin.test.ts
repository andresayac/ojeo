import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findTeam, renameTeam } from '../src/admin.js';
import { authenticate } from '../src/auth.js';
import { buildWorld, type World } from './helpers.js';

let world: World;

beforeAll(async () => {
  world = await buildWorld();
});

afterAll(async () => {
  await world?.db.close();
});

describe('renameTeam', () => {
  it('changes the id and name and keeps members, tokens and connections', async () => {
    const before = await findTeam(world.db, 'demo/colombia');
    const renamed = await renameTeam(world.db, { team: 'demo/colombia', slug: 'colombia-ops', name: 'Colombia Ops' });
    expect(renamed.ref).toBe('demo/colombia-ops');
    await expect(findTeam(world.db, 'demo/colombia')).rejects.toThrow(/does not exist/);
    const after = await findTeam(world.db, 'demo/colombia-ops');
    expect(after.id).toBe(before.id);
    const principal = await authenticate(world.db, world.tokens.evaColombia);
    expect(principal).toMatchObject({ teamId: before.id, teamSlug: 'colombia-ops', teamName: 'Colombia Ops', role: 'editor' });
  });

  it('keeps the name when only the id changes, and refuses taken or invalid ids', async () => {
    const renamed = await renameTeam(world.db, { team: 'demo/colombia-ops', slug: 'colombia' });
    expect(renamed).toMatchObject({ ref: 'demo/colombia', name: 'Colombia Ops' });
    await expect(renameTeam(world.db, { team: 'demo/colombia', slug: 'spain' })).rejects.toThrow(/already exists/);
    await expect(renameTeam(world.db, { team: 'demo/colombia', slug: 'Not Valid' })).rejects.toThrow(/Invalid id/);
    await expect(renameTeam(world.db, { team: 'demo/colombia', name: '  ' })).rejects.toThrow(/needs a name/);
  });
});
