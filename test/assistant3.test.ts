import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessage, BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { authenticate, type Principal } from '../src/auth.js';
import { refusesContextManagement, runTurn, type ChatEvent, type ModelCall } from '../src/ai/agent.js';
import { Conversations } from '../src/ai/conversations.js';
import { buildWorld, type World } from './helpers.js';

/**
 * Clearing old tool results and summarizing long conversations are beta
 * options of the API. If the API ever refuses them, the assistant must keep
 * working without them. (A file of its own: what the process learns here
 * lasts for the rest of the process.)
 */

let world: World;
let ana: Principal;

beforeAll(async () => {
  world = await buildWorld();
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
});

afterAll(async () => {
  await world?.db.close();
});

const refusal = (message: string) =>
  new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message } }, message, new Headers());

describe('when the API refuses the context-management options', () => {
  it('recognises the refusal, and nothing else', () => {
    expect(refusesContextManagement(refusal('context_management.edits.1: Input tag \'compact_20260112\' found using \'type\' does not match'))).toBe(true);
    expect(refusesContextManagement(refusal('Unexpected value(s) `compact-2026-01-12` for the `anthropic-beta` header.'))).toBe(true);
    expect(refusesContextManagement(refusal('prompt is too long: 1048577 tokens > 1000000 maximum'))).toBe(false);
    expect(refusesContextManagement(new Error('context_management'))).toBe(false);
  });

  it('asks again without them, keeps answering, and stops sending them', async () => {
    const seen: BetaMessageStreamParams[] = [];
    let calls = 0;
    const model: ModelCall = async (params) => {
      calls += 1;
      seen.push(JSON.parse(JSON.stringify(params)) as BetaMessageStreamParams);
      if (params.context_management) throw refusal("context_management: Extra inputs are not permitted");
      return {
        id: `msg_${calls}`,
        type: 'message',
        role: 'assistant',
        model: params.model,
        content: [{ type: 'text', text: 'Hello.' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        context_management: null,
        usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      } as unknown as BetaMessage;
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const conversations = new Conversations(world.db, ana);
    const say = async (text: string) => {
      const conv = await conversations.create({ model: 'claude-opus-5-5', dashboardId: null });
      const events: ChatEvent[] = [];
      await runTurn({ services: world.services, who: ana, conversations, model, retryDelay: () => 0 }, { conversation: conv, text }, (e) => events.push(e), new AbortController().signal);
      return events;
    };

    const first = await say('Hi');
    expect(first.some((e) => e.type === 'error')).toBe(false);
    expect(first.some((e) => e.type === 'text' && e.delta === 'Hello.') || first.some((e) => e.type === 'done')).toBe(true);
    expect(seen.map((p) => Boolean(p.context_management))).toEqual([true, false]);
    expect(seen[1]!.betas ?? []).not.toContain('context-management-2025-06-27');
    expect(warn).toHaveBeenCalledTimes(1);

    // Later answers go without them from the start.
    await say('Hi again');
    expect(seen.map((p) => Boolean(p.context_management))).toEqual([true, false, false]);
    warn.mockRestore();
  });
});
