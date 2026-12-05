import { vi } from 'vitest';

/*
 * A stand-in for the platform's API behind fetch: each route answers with
 * what the test says, and every request is kept to look at afterwards.
 */

export interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
  signal: AbortSignal | undefined;
}

/** What a route answers: JSON, a Response as it is, or an error by status. */
type Answer = unknown;
type Route = (req: Request) => Answer | Promise<Answer>;

/** An answer with an error status and the server's error body. */
export class Fail {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly code?: string,
    readonly params?: Record<string, unknown>,
  ) {}
}

/** Routes by "METHOD /path"; a request no route names fails, so a test notices what it did not expect. */
export function fakeServer(routes: Record<string, Route>) {
  const requests: Request[] = [];
  const fetchMock = vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://localhost');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : init.body;
    const req: Request = { method, path: url.pathname, query: url.searchParams, body, headers: (init.headers ?? {}) as Record<string, string>, signal: init.signal ?? undefined };
    requests.push(req);
    const route = routes[`${method} ${url.pathname}`];
    if (!route) return Response.json({ error: `No route for ${method} ${url.pathname}` }, { status: 599 });
    const answer = await route(req);
    if (answer instanceof Response) return answer;
    if (answer instanceof Fail) return Response.json({ error: answer.error, code: answer.code, params: answer.params }, { status: answer.status });
    return Response.json(answer ?? {});
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    requests,
    routes,
    /** The requests made to one route. */
    to: (key: string) => requests.filter((r) => `${r.method} ${r.path}` === key),
  };
}

/** A server-sent event stream of these events, as the assistant's answers come. */
export function eventStream(events: object[]): Response {
  const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
}
