import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admin,
  api,
  ApiError,
  chat,
  downloadFile,
  errorText,
  files,
  isApiError,
  onSessionEnded,
  onTeamChanged,
  setActiveTeam,
  sharing,
  StreamInterrupted,
  type ChatEvent,
} from '../../web/src/api';
import { loadLanguage, setLanguage } from '../../web/src/i18n';

/*
 * The API client: what each call sends, how a failure becomes an error in the
 * person's language, what the app is told when the session or the team
 * changed, downloads, and the assistant's event stream.
 */

let fetchMock: ReturnType<typeof vi.fn>;
let reply: (url: string, init: RequestInit) => Response;

beforeEach(() => {
  reply = () => Response.json({ ok: true });
  fetchMock = vi.fn(async (url: string, init: RequestInit) => reply(url, init));
  vi.stubGlobal('fetch', fetchMock);
  setActiveTeam(null);
  setLanguage('en');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const call = (i = -1) => {
  const [url, init] = fetchMock.mock.calls.at(i) as [string, RequestInit & { headers: Record<string, string> }];
  return { url, ...init };
};

describe('calls', () => {
  it('send JSON with the session cookie, and read JSON back', async () => {
    reply = () => Response.json({ version: 4 });
    await expect(api.edit('sales board', { op: 'remove', block: 'a' }, 3, 'copy')).resolves.toEqual({ version: 4 });
    expect(call()).toEqual({
      url: '/api/dashboards/sales%20board/edit',
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ edit: { op: 'remove', block: 'a' }, base_version: 3, copy_label: 'copy' }),
    });
    await api.me();
    expect(call()).toEqual({ url: '/api/me', method: 'GET', credentials: 'same-origin', headers: {} });
  });

  it('take an answer that is not JSON as empty', async () => {
    reply = () => new Response('<html>proxy page</html>');
    await expect(api.areas()).resolves.toEqual({});
  });

  it('name the team the window works in, except where the call says nothing about it', async () => {
    setActiveTeam('acme/sales');
    await api.dashboards('mine', 'q&a');
    expect(call().headers['x-team']).toBe('acme/sales');
    expect(call().url).toBe('/api/dashboards?scope=mine&q=q%26a');
    for (const run of [() => api.me(), () => api.switchTeam('acme/ops'), () => api.login('a@b.c', 'pw'), () => sharing.open('tok')]) {
      await run();
      expect(call().headers['x-team']).toBeUndefined();
    }
  });

  it('send files as they are, and the key of an unlocked share link in a header', async () => {
    const file = new File(['a,b\n1,2'], 'sales 2026.csv', { type: 'text/csv' });
    await files.upload(file, 'sales', true);
    expect(call()).toMatchObject({
      url: '/api/files?name=sales+2026.csv&table=sales&replace=1',
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    });
    await files.upload(file, '', false);
    expect(call().url).toBe('/api/files?name=sales+2026.csv');
    await chat.upload('c1', new File(['x'], 'notes'));
    expect(call()).toMatchObject({ url: '/api/chat/c1/files?name=notes', headers: { 'content-type': 'application/octet-stream' } });

    await sharing.data('t/1', new URLSearchParams({ period: 'last_7_days' }), 'secret-key');
    expect(call()).toMatchObject({ url: '/api/shared/t%2F1/data?period=last_7_days', headers: { 'x-share-key': 'secret-key' } });
  });

  it('build addresses with each part encoded, and the method the change needs', async () => {
    await admin.team('acme/sales team');
    expect(call().url).toBe('/api/admin/teams/acme/sales%20team');
    await admin.setPlugin('acme/sales', 'funnel', true);
    await admin.setPlugin('acme/sales', 'funnel', false);
    await admin.certifyDataset('acme/sales', 'a/b', false);
    expect(fetchMock.mock.calls.slice(-3).map(([url, init]) => `${(init as RequestInit).method} ${url}`)).toEqual([
      'PUT /api/admin/teams/acme/sales/plugins/funnel',
      'DELETE /api/admin/teams/acme/sales/plugins/funnel',
      'DELETE /api/admin/teams/acme/sales/datasets/a%2Fb/certified',
    ]);
    await admin.teamAudit('acme/sales', 120);
    expect(call().url).toBe('/api/admin/teams/acme/sales/audit?before=120');
    await admin.organizationAudit('acme');
    expect(call().url).toBe('/api/admin/orgs/acme/audit');
    await api.dashboard('sales', 'draft');
    expect(call().url).toBe('/api/dashboards/sales?version=draft');
    await chat.list('a b');
    expect(call().url).toBe('/api/chat?dashboard=a%20b');
    await chat.create(undefined, 'analysis');
    expect(call().body).toBe('{"mode":"analysis"}');
  });
});

describe('failures', () => {
  it('become an ApiError with the server message, its code and its values', async () => {
    reply = () => Response.json({ error: 'Not saved: the draft is at version 5.', code: 'dashboard.stale', params: { p2: 5, p3: 4 } }, { status: 409 });
    const err = await api.publish('sales', 'team', 4).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, message: 'Not saved: the draft is at version 5.', code: 'dashboard.stale', params: { p2: 5, p3: 4 } });
    expect(isApiError(err, 409)).toBe(true);
    expect(isApiError(err, 409, 'dashboard.stale')).toBe(true);
    expect(isApiError(err, 409, 'team.changed')).toBe(false);
    expect(isApiError(err, 400)).toBe(false);
    expect(isApiError(new Error('x'), 409)).toBe(false);
  });

  it('are said in the person language when the code has a translation', async () => {
    await loadLanguage('es');
    setLanguage('es');
    reply = () => Response.json({ error: 'Not saved', code: 'dashboard.stale', params: { p2: 5, p3: 4 } }, { status: 409 });
    await expect(api.publish('sales', 'team', 4)).rejects.toThrow('No se ha guardado nada: el borrador ya va por la versión 5, no la 4.');
    reply = () => Response.json({ error: 'Something new', code: 'brand.new' }, { status: 400 });
    await expect(api.areas()).rejects.toThrow('Something new');
  });

  it('without a JSON body (a proxy error page) carry the HTTP status text', async () => {
    reply = () => new Response('<html>Bad gateway</html>', { status: 502, statusText: 'Bad Gateway' });
    const err = await api.areas().catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 502, message: 'Bad Gateway', code: undefined });
    // And a failure without any words gets the general message where it is shown.
    reply = () => new Response('', { status: 502 });
    const silent = await api.areas().catch((e: unknown) => e);
    expect(errorText(silent, 'Something went wrong.')).toBe('Something went wrong.');
    expect(errorText('not an error', 'Fallback')).toBe('Fallback');
    expect(errorText(new Error('Said'), 'Fallback')).toBe('Said');
  });

  it('tell the app when the session ended, except for calls outside the session', async () => {
    const ended = vi.fn();
    const stop = onSessionEnded(ended);
    reply = () => Response.json({ error: 'Sign in' }, { status: 401 });
    await api.areas().catch(() => undefined);
    await api.login('a@b.c', 'wrong').catch(() => undefined);
    await sharing.unlock('tok', 'wrong').catch(() => undefined);
    expect(ended).toHaveBeenCalledTimes(1);
    stop();
    await api.areas().catch(() => undefined);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('tell the app when another window switched the team', async () => {
    const changed = vi.fn();
    const stop = onTeamChanged(changed);
    reply = () => Response.json({ error: 'Another window switched team', code: 'team.changed' }, { status: 409 });
    await api.areas().catch(() => undefined);
    reply = () => Response.json({ error: 'Stale', code: 'dashboard.stale' }, { status: 409 });
    await api.areas().catch(() => undefined);
    expect(changed).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe('downloadFile', () => {
  it('lets the browser download from a link when no key is needed', async () => {
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.getAttribute('href')).toBe('/api/dashboards/s/csv/sales?version=draft');
      expect(this.getAttribute('download')).toBe('');
      expect(this.isConnected).toBe(true);
    });
    await downloadFile('/api/dashboards/s/csv/sales?version=draft', 'sales.csv');
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('a')).toBeNull();
  });

  it('fetches with the share key in a header, and saves under the name the server suggests', async () => {
    vi.useFakeTimers();
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:1', revokeObjectURL: revoke }));
    const disposition = [
      `attachment; filename="plain.csv"; filename*=UTF-8''ventas%20de%20noviembre%20%E2%82%AC.csv`,
      'attachment; filename="plain.csv"',
      `attachment; filename="fallback.csv"; filename*=UTF-8''broken%E2%82.csv`,
      '',
    ];
    for (const header of disposition) {
      reply = () => new Response('a,b', { headers: header ? { 'content-disposition': header } : {} });
      await downloadFile('/api/shared/tok/csv/sales', 'sales.csv', 'key-1');
      expect(call().headers['x-share-key']).toBe('key-1');
    }
    expect(names).toEqual(['ventas de noviembre €.csv', 'plain.csv', 'fallback.csv', 'sales.csv']);
    // The file stays in memory a while for the browser to save it, then goes.
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(revoke).toHaveBeenCalledTimes(4);
  });

  it('says why a download with a key failed', async () => {
    reply = () => Response.json({ error: 'The link expired' }, { status: 410 });
    await expect(downloadFile('/api/shared/tok/csv/sales', 'sales.csv', 'key-1')).rejects.toThrow('The link expired');
  });
});

describe('the assistant event stream', () => {
  /** A response whose body arrives in these pieces. */
  function stream(pieces: string[]) {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const p of pieces) controller.enqueue(new TextEncoder().encode(p));
        controller.close();
      },
      cancel,
    });
    return { response: new Response(body), cancel };
  }

  async function send(pieces: string[]) {
    const { response, cancel } = stream(pieces);
    reply = () => response;
    const events: ChatEvent[] = [];
    const result = await chat
      .send('conv 1', 'hello', { dashboard: 'sales' }, (e) => events.push(e), new AbortController().signal, ['f1'])
      .then(
        () => 'done',
        (err: unknown) => err,
      );
    return { events, result, cancel };
  }

  it('sends the message with its context and files, and reads events until the turn is done', async () => {
    const { events, result } = await send([
      ': keep-alive\n\n',
      'data: {"type":"turn","turn":2,"conversation":"c"}\n\ndata: {"type":"te',
      'xt","delta":"Hel"}\r\n\r\ndata: {"type":"text","delta":"lo"}\n\nevent: x\n',
      'data: {"type":"done","turn":2}\n\n',
    ]);
    expect(call()).toMatchObject({ url: '/api/chat/conv%201/messages', method: 'POST', body: JSON.stringify({ text: 'hello', context: { dashboard: 'sales' }, files: ['f1'] }) });
    expect(result).toBe('done');
    expect(events).toEqual([
      { type: 'turn', turn: 2, conversation: 'c' },
      { type: 'text', delta: 'Hel' },
      { type: 'text', delta: 'lo' },
      { type: 'done', turn: 2 },
    ]);
  });

  it('joins an event written over several data lines', async () => {
    const { events } = await send(['data: {"type":"text",\ndata: "delta":"a"}\n\n', 'data: {"type":"done","turn":1}\n\n']);
    expect(events[0]).toEqual({ type: 'text', delta: 'a' });
  });

  it('takes an error event as the end of the turn', async () => {
    const { events, result } = await send(['data: {"type":"error","code":"ai.limit","message":"Budget used"}\n\n']);
    expect(result).toBe('done');
    expect(events).toEqual([{ type: 'error', code: 'ai.limit', message: 'Budget used' }]);
  });

  it('says the answer was cut off when the stream ends before the turn does', async () => {
    const { events, result } = await send(['data: {"type":"text","delta":"Half an ans"}\n\n', 'data: {"type":"done"']);
    expect(events).toEqual([{ type: 'text', delta: 'Half an ans' }]);
    expect(result).toBeInstanceOf(StreamInterrupted);
    expect((result as Error).message).toBe('The answer was cut off before it ended. What arrived is shown; ask again to finish it.');
  });

  it('stops reading at a malformed event and lets the server know', async () => {
    const { result, cancel } = await send(['data: {"type":"text"\n\n', 'data: {"type":"done","turn":1}\n\n']);
    expect(result).toBeInstanceOf(SyntaxError);
    expect(cancel).toHaveBeenCalled();
  });

  it('fails clearly when the answer has no body, or the message was refused', async () => {
    reply = () => new Response(null);
    await expect(chat.send('c', 'hi', {}, () => undefined, new AbortController().signal)).rejects.toBeInstanceOf(StreamInterrupted);
    reply = () => Response.json({ error: 'Busy' }, { status: 429 });
    await expect(chat.send('c', 'hi', {}, () => undefined, new AbortController().signal)).rejects.toMatchObject({ status: 429, message: 'Busy' });
  });
});
