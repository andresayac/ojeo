import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { AnalysisAnswer as Answer, Evidence } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { AnalysisAnswer, shape } from '../../web/src/pages/AnalysisAnswer';
import { Fail, fakeServer } from './fake-server';

/** An analysis answer's tables and charts: the evidence they are made from, shaped, drawn in a frame. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Visual = Answer['visuals'][number];

const evidence: Evidence = {
  id: 'E1',
  tool: 'run_query',
  input: {},
  columns: [
    { name: 'campaign', type: 'String' },
    { name: 'leads', type: 'Int32' },
    { name: 'region', type: 'String' },
    { name: 'target', type: 'Int32' },
  ],
  rows: [
    ['Alpha', 10, 'north', 5],
    ['Beta', 300, 'south', 400],
    ['Gamma', 25, 'north', 20],
    ['Delta', null, 'south', 1],
    ['Epsilon', '7', 'north', 7],
  ],
  truncated: true,
};

const visual = (over: Partial<Visual> = {}): Visual => ({ evidence: 'E1', kind: 'bar', title: 'Leads', x: 'campaign', y: ['leads'], ...over });
const names = (rows: unknown[][]) => rows.map((r) => r[0]);

describe('shape', () => {
  it('keeps the rows its conditions match, against values or other columns', () => {
    expect(names(shape(evidence, visual({ where: ["region == 'north'", 'leads > 8'] })).rows)).toEqual(['Alpha', 'Gamma']);
    expect(names(shape(evidence, visual({ where: ['leads > target'] })).rows)).toEqual(['Alpha', 'Gamma']);
    // A condition it cannot read filters nothing out, rather than everything.
    expect(shape(evidence, visual({ where: ['leads >> 3'] })).rows).toHaveLength(5);
  });

  it('sorts by a column, numbers as numbers, largest first unless asked otherwise, then cuts at the limit', () => {
    expect(names(shape(evidence, visual({ sort_by: 'leads' })).rows)).toEqual(['Beta', 'Gamma', 'Alpha', 'Epsilon', 'Delta']);
    expect(names(shape(evidence, visual({ sort_by: 'leads', order: 'asc', limit: 2 })).rows)).toEqual(['Delta', 'Epsilon']);
    expect(names(shape(evidence, visual({ sort_by: 'campaign', order: 'asc' })).rows)).toEqual(['Alpha', 'Beta', 'Delta', 'Epsilon', 'Gamma']);
    // An unknown column sorts nothing.
    expect(names(shape(evidence, visual({ sort_by: 'nope' })).rows)).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon']);
  });

  it('shows the columns a table names, in its order, and says the evidence was cut off', () => {
    const table = shape(evidence, visual({ kind: 'table', columns: ['leads', 'nope', 'campaign'], limit: 1 }));
    expect(table).toEqual({
      columns: [
        { name: 'leads', type: 'Int32' },
        { name: 'campaign', type: 'String' },
      ],
      rows: [[10, 'Alpha']],
      truncated: true,
    });
    // A chart keeps every column: it reads them by name.
    expect(shape(evidence, visual({ columns: ['leads'] })).columns).toHaveLength(4);
  });
});

describe('AnalysisAnswer', () => {
  const answer = (visuals: Visual[]): Answer => ({
    conclusion: 'Beta brought most leads.',
    findings: [{ text: 'Beta doubled.', confidence: 'confirmed', evidence: ['E1'] }],
    ruled_out: [{ explanation: 'Seasonality', why: 'Same month last year was flat.', evidence: [] }],
    unverified: ['Lead quality'],
    next_step: 'Look at Beta by region.',
    visuals,
  });

  function frames() {
    return Array.from(document.querySelectorAll<HTMLIFrameElement>('iframe.ana-frame')).map((frame) => {
      const win = frame.contentWindow!;
      const post = vi.spyOn(win, 'postMessage').mockImplementation(() => undefined);
      const say = (data: unknown) => act(() => window.dispatchEvent(new MessageEvent('message', { data, source: win })));
      return { frame, post, say };
    });
  }

  it('draws each visual in a sandboxed frame with the shaped evidence, its names escaped', async () => {
    const server = fakeServer({ 'GET /api/chat/c1/evidence/E1': () => evidence });
    const weird = visual({ x: 'campaign" onload="alert(1)', y: ['leads', 'tar<get'], where: ["region == 'north'"] });
    render(<AnalysisAnswer answer={answer([weird, visual({ kind: 'table', title: 'All' })])} conversation="c1" locale="es-CO" onEvidence={() => undefined} />);
    expect(screen.getByText('Beta brought most leads.')).toBeTruthy();
    expect(screen.getByText('Seasonality.')).toBeTruthy();
    const [bar, table] = frames();
    expect(bar!.frame.getAttribute('sandbox')).toBe('allow-scripts');
    bar!.say({ type: 'ready' });
    await waitFor(() => expect(bar!.post).toHaveBeenCalled());
    const [message] = bar!.post.mock.calls[0]!;
    const sent = message as { type: string; html: string; data: { e: { rows: unknown[][] } }; locale: string };
    expect(sent.type).toBe('render');
    expect(sent.locale).toBe('es-CO');
    expect(sent.html).toContain('x="campaign&quot; onload=&quot;alert(1)"');
    expect(sent.html).toContain('y="leads,tar&lt;get"');
    expect(sent.html).toContain('orientation="horizontal"');
    expect(names(sent.data.e.rows)).toEqual(['Alpha', 'Gamma', 'Epsilon']);
    // Both visuals read the same evidence: it is fetched once.
    table!.say({ type: 'ready' });
    await waitFor(() => expect(table!.post).toHaveBeenCalled());
    expect((table!.post.mock.calls[0]![0] as { html: string }).html).toBe('<section data-block="v"><pt-table data="e" dense></pt-table></section>');
    expect(server.to('GET /api/chat/c1/evidence/E1')).toHaveLength(1);
  });

  it('fits each frame to its content, within bounds', () => {
    fakeServer({ 'GET /api/chat/c2/evidence/E1': () => evidence });
    render(<AnalysisAnswer answer={answer([visual({ kind: 'line' })])} conversation="c2" onEvidence={() => undefined} />);
    const [line] = frames();
    line!.say({ type: 'height', height: 10 });
    expect(line!.frame.style.height).toBe('80px');
    line!.say({ type: 'height', height: 5000 });
    expect(line!.frame.style.height).toBe('900px');
    // A message from any other window is not the frame's.
    act(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'height', height: 300 }, source: window })));
    expect(line!.frame.style.height).toBe('900px');
  });

  it('says why a visual could not be drawn, and tries its evidence again next time', async () => {
    let fail = true;
    const server = fakeServer({ 'GET /api/chat/c3/evidence/E1': () => (fail ? new Fail(404, 'This evidence is gone.') : evidence) });
    const first = render(<AnalysisAnswer answer={answer([visual()])} conversation="c3" onEvidence={() => undefined} />);
    await screen.findByText('This evidence is gone.');
    first.unmount();
    fail = false;
    render(<AnalysisAnswer answer={answer([visual()])} conversation="c3" onEvidence={() => undefined} />);
    await waitFor(() => expect(server.to('GET /api/chat/c3/evidence/E1')).toHaveLength(2));
    expect(screen.queryByText('This evidence is gone.')).toBeNull();
  });

  it('says first whether a scheduled question’s condition held, with the warning sign when it did', () => {
    const held = render(<AnalysisAnswer answer={{ ...answer([]), alert: { holds: true, why: 'Returns were 6.1 %.' } }} conversation="c4" onEvidence={() => undefined} />);
    const box = held.container.querySelector('.ana-alert.holds')!;
    expect(box.textContent).toBe(t('ana.alert.holds', { why: 'Returns were 6.1 %.' }));
    expect(box.querySelector('svg')).toBeTruthy();
    held.unmount();
    const quiet = render(<AnalysisAnswer answer={{ ...answer([]), alert: { holds: false, why: 'Returns were 4.2 %.' } }} conversation="c5" onEvidence={() => undefined} />);
    expect(quiet.container.querySelector('.ana-alert:not(.holds)')?.textContent).toBe(t('ana.alert.not', { why: 'Returns were 4.2 %.' }));
    quiet.unmount();
    // Any other answer says nothing of the kind.
    render(<AnalysisAnswer answer={answer([])} conversation="c6" onEvidence={() => undefined} />);
    expect(document.querySelector('.ana-alert')).toBeNull();
  });
});
