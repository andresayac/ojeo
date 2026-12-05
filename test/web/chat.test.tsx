import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import agentSource from '../../src/ai/agent.ts?raw';
import type { AiUsage, ChatChange } from '../../web/src/api';
import { loadLanguage, setLanguage, t } from '../../web/src/i18n';
import { en } from '../../web/src/locales/en';
import { es, errorsEs } from '../../web/src/locales/es';
import { noticeText } from '../../web/src/notices';
import { ChatPanel } from '../../web/src/pages/ChatPanel';
import { eventStream, Fail, fakeServer, type Request } from './fake-server';

/**
 * The assistant's chat: what it makes of the events the server streams while
 * it answers (text, steps, notices, errors, usage, changes), in the person's language.
 */

afterEach(() => {
  setLanguage('en');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('noticeText', () => {
  /** The notice codes the server sends, as its NoticeCode type lists them. */
  const serverCodes = [.../export type NoticeCode =([^;]*);/.exec(agentSource)![1]!.matchAll(/'(\w+)'/g)].map((m) => m[1]!);

  it('has a text of its own, in every language, for each notice the server sends', async () => {
    expect(serverCodes).toContain('model_changed');
    for (const code of serverCodes) expect(noticeText(code, 'SERVER')).toBe(en[`chat.notice.${code}` as keyof typeof en]);
    await loadLanguage('es');
    setLanguage('es');
    for (const code of serverCodes) expect(noticeText(code, 'SERVER')).toBe(es[`chat.notice.${code}` as keyof typeof es]);
  });

  it('shows a notice it does not know yet as the server wrote it', () => {
    expect(noticeText('brand_new', 'A newer server says this.')).toBe('A newer server says this.');
    expect(noticeText('constructor', 'Odd code')).toBe('Odd code');
  });
});

describe('ChatPanel', () => {
  const usage: AiUsage = { enabled: true, used_usd: 1, limit_usd: 10, default_limit: true };

  function setup(answer: (r: Request) => unknown, more: Partial<Parameters<typeof ChatPanel>[0]> = {}) {
    const server = fakeServer({
      'GET /api/chat': () => ({ conversations: [] }),
      'POST /api/chat': () => ({ id: 'c1' }),
      'POST /api/chat/c1/messages': answer,
    });
    const onChange = vi.fn<(change: ChatChange & { undone?: boolean }) => void>();
    render(<ChatPanel dashboard="sales" usage={usage} context={() => ({ dashboard: 'sales', version: 'draft' })} onChange={onChange} {...more} />);
    return { server, onChange };
  }

  async function ask(text: string) {
    const user = userEvent.setup({ delay: null });
    await user.type(screen.getByRole('textbox'), text);
    await user.click(screen.getByRole('button', { name: t('chat.send') }));
    return user;
  }

  const log = () => screen.getByRole('log');

  it('draws the answer as it streams: text, steps, notices, errors and the month usage', async () => {
    const { server } = setup(() =>
      eventStream([
        { type: 'turn', turn: 1, conversation: 'c1' },
        { type: 'tool', id: 't1', name: 'run_query' },
        { type: 'tool', id: 't2', name: 'submit_analysis' },
        { type: 'tool_done', id: 't1', ok: true },
        { type: 'block', kind: 'text' },
        { type: 'text', delta: 'Sales fell ' },
        { type: 'text', delta: 'in **March**.' },
        { type: 'notice', code: 'fallback', message: 'Another model answered this request after the first one declined it.' },
        { type: 'notice', code: 'brand_new', message: 'A notice from a newer server.' },
        { type: 'usage', used_usd: 2.5, limit_usd: 10 },
        { type: 'error', code: 'ai.rate_limited', message: 'The API is limiting requests for this key. Try again in a minute.' },
        { type: 'done', turn: 1 },
      ]),
    );
    await ask('Why did sales drop?');
    await waitFor(() => expect(within(log()).getByText('March')).toBeTruthy());
    // The message went with where the person is, and the language of the interface.
    expect(server.to('POST /api/chat')[0]!.body).toEqual({ dashboard: 'sales', mode: 'build' });
    expect(server.to('POST /api/chat/c1/messages')[0]!.body).toEqual({ text: 'Why did sales drop?', context: { dashboard: 'sales', version: 'draft', language: 'en' } });
    expect(within(log()).getByText('Why did sales drop?')).toBeTruthy();
    expect(log().querySelector('p')!.textContent).toBe('Sales fell in March.');
    expect(within(log()).getByText(t('chat.steps.one', { n: 1 }))).toBeTruthy();
    expect(within(log()).getByText(t('chat.tool.run_query'))).toBeTruthy();
    expect(within(log()).queryByText('submit_analysis')).toBeNull();
    const notices = within(log())
      .getAllByRole('status')
      .map((n) => n.textContent);
    expect(notices).toEqual([en['chat.notice.fallback'], 'A notice from a newer server.']);
    expect(within(log()).getByText('The API is limiting requests for this key. Try again in a minute.')).toBeTruthy();
    expect(screen.getByText(t('chat.usage', { used: '$2.50', limit: '$10' }))).toBeTruthy();
    // The box is empty again, for the next message.
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it('shows what the assistant saw when it looked at the dashboard, each picture opening full size', async () => {
    setup(() =>
      eventStream([
        { type: 'turn', turn: 1, conversation: 'c1' },
        { type: 'tool', id: 't1', name: 'view_dashboard' },
        { type: 'tool_done', id: 't1', ok: true, images: ['f1', 'f2'] },
        { type: 'block', kind: 'text' },
        { type: 'text', delta: 'The chart is cut on the right; I widened it.' },
        { type: 'done', turn: 1 },
      ]),
    );
    await ask('Does it look right?');
    await waitFor(() => expect(within(log()).getByText(t('chat.tool.view_dashboard'))).toBeTruthy());
    const pictures = within(log()).getAllByRole('link', { name: /What the assistant saw/ });
    expect(pictures.map((a) => [a.getAttribute('href'), a.getAttribute('aria-label')])).toEqual([
      ['/api/chat/c1/files/f1', t('chat.picture', { n: 1, total: 2 })],
      ['/api/chat/c1/files/f2', t('chat.picture', { n: 2, total: 2 })],
    ]);
    expect(pictures[0]!.getAttribute('target')).toBe('_blank');
    expect(pictures[0]!.querySelector('img')!.getAttribute('src')).toBe('/api/chat/c1/files/f1');
  });

  it('shows notices and errors in Spanish when the interface is in Spanish', async () => {
    await loadLanguage('es');
    setLanguage('es');
    setup(() =>
      eventStream([
        { type: 'turn', turn: 1, conversation: 'c1' },
        { type: 'notice', code: 'long_conversation', message: 'This conversation is getting long.' },
        { type: 'error', code: 'ai.rate_limited', message: 'The API is limiting requests for this key.' },
        { type: 'done', turn: 1 },
      ]),
    );
    await ask('¿Por qué?');
    await waitFor(() => expect(within(log()).getByText(es['chat.notice.long_conversation'])).toBeTruthy());
    expect(within(log()).getByText(errorsEs['ai.rate_limited']!)).toBeTruthy();
  });

  it('tells the page about each change the assistant saved, shows the latest of a turn, and undoes it', async () => {
    const blocks = { added: ['chart'], changed: [], removed: [], settings: false };
    const { onChange, server } = setup(() =>
      eventStream([
        { type: 'turn', turn: 1, conversation: 'c1' },
        { type: 'change', dashboard: 'sales', title: 'Sales', from: 2, to: 3, blocks },
        { type: 'change', dashboard: 'sales', title: 'Sales', from: 2, to: 4, blocks },
        { type: 'done', turn: 1 },
      ]),
    );
    server.routes['POST /api/chat/c1/undo'] = () => ({ dashboard: 'sales', version: 5 });
    const user = await ask('Add a chart');
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    expect(onChange.mock.calls.map((c) => [c[0].from, c[0].to])).toEqual([
      [2, 3],
      [2, 4],
    ]);
    // One card for the turn: its latest draft.
    expect(within(log()).getAllByText(t('chat.change.title', { title: 'Sales' }))).toHaveLength(1);
    expect(within(log()).getByText(t('chat.change.versions', { from: 2, to: 4 }))).toBeTruthy();
    await user.click(within(log()).getByRole('button', { name: t('chat.change.undo') }));
    await waitFor(() => expect(within(log()).getByText(t('chat.change.undoneTitle', { title: 'Sales' }))).toBeTruthy());
    expect(server.to('POST /api/chat/c1/undo')[0]!.body).toEqual({ turn: 1, dashboard: 'sales' });
    expect(onChange).toHaveBeenLastCalledWith({ dashboard: 'sales', title: 'Sales', from: 2, to: 5, blocks, undone: true });
    expect(within(log()).queryByRole('button', { name: t('chat.change.undo') })).toBeNull();
  });

  it('puts a message the server did not take back in the box, and says why', async () => {
    setup(() => new Fail(429, 'Too many answers at once. Wait for one to end.'));
    await ask('Hello there');
    await waitFor(() => expect(screen.getByText('Too many answers at once. Wait for one to end.')).toBeTruthy());
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Hello there');
    expect(within(log()).queryByText('Hello there')).toBeNull();
  });

  it('keeps what arrived of an answer cut off, and says it was cut off', async () => {
    setup(() => new Response('data: {"type":"turn","turn":1,"conversation":"c1"}\n\ndata: {"type":"text","delta":"Half an answer"}\n\n'));
    await ask('Explain');
    await waitFor(() => expect(screen.getByText(en['chat.interrupted'])).toBeTruthy());
    expect(within(log()).getByText('Half an answer')).toBeTruthy();
    expect(within(log()).getByText('Explain')).toBeTruthy();
  });

  it('stops an answer on request, and says so', async () => {
    setup(
      (r) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"type":"turn","turn":1,"conversation":"c1"}\n\n'));
              r.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
            },
          }),
        ),
    );
    const user = await ask('Build a big dashboard');
    const stop = await screen.findByRole('button', { name: t('chat.stop') });
    await user.click(stop);
    await waitFor(() => expect(within(log()).getByText(en['chat.notice.stopped'])).toBeTruthy());
    expect(screen.getByRole('button', { name: t('chat.send') })).toBeTruthy();
  });

  it('says the month budget is used up, and takes no message then', () => {
    setup(() => eventStream([]), { usage: { ...usage, used_usd: 10 } });
    expect(screen.getByText(en['chat.notice.limit'])).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
  });
});
