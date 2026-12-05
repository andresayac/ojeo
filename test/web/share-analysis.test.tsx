import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AiUsage, AnalysisAnswer as Answer, Conversation, RatingSummary } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { AnalysisAnswer } from '../../web/src/pages/AnalysisAnswer';
import { AnalysisPage, ChatPanel } from '../../web/src/pages/ChatPanel';
import { fakeServer } from './fake-server';

/** Investigations shared with the team: read only, rated by their readers, offered as reference questions. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const usage: AiUsage = { enabled: true, used_usd: 1, limit_usd: 10, default_limit: true };
const answer: Answer = { conclusion: 'campaign_6 sold the most.', findings: [], ruled_out: [], unverified: [], next_step: '', visuals: [] };
const none: RatingSummary = { up: 0, down: 0, mine: null, notes: [] };
const QUESTION = 'Which campaign sold the most last week?';

const conversation = (over: Partial<Conversation> = {}): Conversation => ({
  id: 'c1',
  title: QUESTION,
  mode: 'analysis',
  dashboard: null,
  running: false,
  items: [
    { kind: 'user', turn: 1, text: QUESTION },
    { kind: 'analysis', turn: 1, answer, rating: none },
  ],
  mine: true,
  owner: 'Ana',
  shared: false,
  reference: false,
  can_reference: false,
  ...over,
});

describe('rating an answer', () => {
  it('takes a thumb up or down, then a note, and shows what others said', async () => {
    const server = fakeServer({
      'POST /api/chat/c1/rating': (req) => {
        const b = req.body as { rating: 1 | -1 | null; note?: string };
        return b.rating === null ? none : { up: b.rating === 1 ? 2 : 1, down: b.rating === -1 ? 1 : 0, mine: { rating: b.rating, note: b.note ?? null }, notes: [{ name: 'Luis', rating: 1, note: 'Spot on.' }] };
      },
    });
    render(<AnalysisAnswer answer={answer} conversation="c1" onEvidence={() => undefined} turn={1} rating={{ up: 1, down: 0, mine: null, notes: [] }} />);
    const user = userEvent.setup({ delay: null });
    expect(screen.getByText(t('ana.rate.ask'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('ana.rate.up', { n: 1 }) }));
    await screen.findByRole('button', { name: t('ana.rate.up', { n: 2 }), pressed: true });
    expect(screen.getByText('Spot on.')).toBeTruthy();
    // Why, if they want to say.
    await user.type(screen.getByRole('textbox', { name: t('ana.rate.note') }), 'Matches the dashboard.');
    await user.click(screen.getByRole('button', { name: t('ana.rate.save') }));
    await waitFor(() => expect(server.to('POST /api/chat/c1/rating')).toHaveLength(2));
    expect(server.to('POST /api/chat/c1/rating')[1]!.body).toEqual({ turn: 1, rating: 1, note: 'Matches the dashboard.' });
    expect(screen.queryByRole('textbox', { name: t('ana.rate.note') })).toBeNull();
    // Pressed again, taken back.
    await user.click(screen.getByRole('button', { name: t('ana.rate.up', { n: 2 }) }));
    await waitFor(() => expect(server.to('POST /api/chat/c1/rating').at(-1)!.body).toEqual({ turn: 1, rating: null }));
  });
});

describe('a shared investigation, read by another member', () => {
  it('shows who shared it instead of the box to write in, offers to ask it again, and no pinning', async () => {
    fakeServer({
      'GET /api/chat': () => ({ conversations: [] }),
      'GET /api/chat/c1': () =>
        conversation({
          mine: false,
          shared: true,
          items: [
            { kind: 'user', turn: 1, text: QUESTION },
            { kind: 'analysis', turn: 1, answer: { ...answer, visuals: [{ evidence: 'E1', kind: 'table', title: 'Sales', x: '', y: [], columns: ['campaign'] }] }, rating: none },
          ],
        }),
      'GET /api/chat/c1/evidence/E1': () => ({ id: 'E1', tool: 'run_query', input: {}, columns: [{ name: 'campaign', type: 'String' }], rows: [['campaign_6']], truncated: false }),
    });
    render(<ChatPanel mode="analysis" usage={usage} conversation="c1" context={() => ({})} embedded hideHistory />);
    await screen.findByText(t('ana.shared.readOnly', { owner: 'Ana' }));
    expect(screen.queryByRole('textbox', { name: t('chat.placeholder') })).toBeNull();
    expect(screen.queryByRole('button', { name: t('ana.pin.short') })).toBeNull();
    expect(screen.getByRole('button', { name: t('ana.shared.askIt') })).toBeTruthy();
    // Still rated by whoever reads it.
    expect(screen.getByText(t('ana.rate.ask'))).toBeTruthy();
  });
});

describe('AnalysisPage', () => {
  it('shares the investigation on screen with the team, and a lead offers it as a reference question', async () => {
    let current = conversation();
    const server = fakeServer({
      'GET /api/ai/status': () => usage,
      'GET /api/chat': () => ({ conversations: [{ id: 'c1', title: QUESTION, dashboard: null, mode: 'analysis', updated_at: new Date().toISOString() }] }),
      'GET /api/chat/shared': () => ({ investigations: [] }),
      'GET /api/chat/c1': () => current,
      'POST /api/chat/c1/share': () => {
        current = conversation({ shared: true, can_reference: true });
        return { shared: true };
      },
      'POST /api/chat/c1/reference': () => {
        current = conversation({ shared: true, can_reference: true, reference: true });
        return { reference: true };
      },
    });
    render(<AnalysisPage conversation="c1" locale="en-US" me="ana@demo.com" />);
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('ana.share.off') }));
    await screen.findByRole('button', { name: t('ana.share.on'), pressed: true });
    expect(server.to('POST /api/chat/c1/share')[0]!.body).toEqual({ shared: true });
    await user.click(screen.getByRole('button', { name: t('ana.reference') }));
    await screen.findByRole('button', { name: t('ana.reference'), pressed: true });
  });

  it('offers the team’s reference questions before anything is asked, and lists its shared investigations', async () => {
    fakeServer({
      'GET /api/ai/status': () => usage,
      'GET /api/chat': () => ({ conversations: [] }),
      'GET /api/chat/shared': () => ({
        investigations: [
          { id: 'c1', title: QUESTION, owner: 'Ana', mine: false, shared_at: new Date().toISOString(), reference: true, question: QUESTION, up: 3, down: 1 },
          { id: 'c2', title: 'Why did returns rise?', owner: 'Luis', mine: false, shared_at: new Date().toISOString(), reference: false, question: 'Why did returns rise?', up: 0, down: 0 },
        ],
      }),
    });
    render(<AnalysisPage conversation={null} locale="en-US" me="ana@demo.com" />);
    const user = userEvent.setup({ delay: null });
    await screen.findByText(t('ana.references'));
    await user.click(screen.getByRole('button', { name: QUESTION }));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(QUESTION);
    await user.click(screen.getByRole('button', { name: t('ana.team') }));
    const menu = screen.getAllByRole('menuitem');
    expect(menu.map((m) => m.textContent)).toEqual([`${QUESTION}Ana · ${t('ana.team.rated', { up: 3, down: 1 })}`, 'Why did returns rise?Luis']);
    expect(within(menu[0]!).getByText(QUESTION)).toBeTruthy();
  });
});
