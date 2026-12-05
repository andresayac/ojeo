import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { t } from '../../web/src/i18n';
import { navigate, useNavigate, type Location, type Navigate } from '../../web/src/router';
import { TopBarContext, userKey } from '../../web/src/shell';
import { TabHost, useTab, type TabApi } from '../../web/src/tabs';

/*
 * The workspace tabs: each part of the app and each dashboard in a tab of its
 * own, kept per person and team in this browser; a tab where the assistant is
 * at work is never moved away; at most twelve tabs, the one seen longest ago
 * closing first.
 */

const TEAM = 'demo/spain';

/** The pages drawn in the tabs, by their address, with what they can ask of their tab. */
const pages = new Map<string, { tab: TabApi; go: Navigate }>();

function Page({ loc }: { loc: Location }) {
  const tab = useTab()!;
  const go = useNavigate();
  const at = loc.path + (loc.query.toString() ? `?${loc.query.toString()}` : '');
  pages.set(at, { tab, go });
  return <p>{at}</p>;
}

let clock = Date.parse('2026-12-04T10:00:00Z');
/** Time moves on between steps, so which tab was seen last is never a tie. */
const later = () => vi.setSystemTime((clock += 1000));

function mount(start = '/') {
  history.replaceState(null, '', start);
  const slot = document.body.appendChild(document.createElement('div'));
  render(
    <TopBarContext.Provider value={{ slot, search: () => undefined }}>
      <TabHost team={TEAM} render={(loc) => <Page loc={loc} />} />
    </TopBarContext.Provider>,
  );
}

const tabButtons = () => screen.getAllByRole('tab');
const nameOf = (b: HTMLElement) => b.getAttribute('aria-label') ?? b.textContent ?? '';
const names = () => tabButtons().map(nameOf);
const tabNamed = (name: string) => tabButtons().find((b) => nameOf(b) === name)!;
const front = () => nameOf(tabButtons().find((b) => b.getAttribute('aria-selected') === 'true')!);
const shown = () => document.querySelector('.tab-page:not([hidden]) p')?.textContent;
const alive = () => Array.from(document.querySelectorAll('.tab-page p')).map((p) => p.textContent);
const address = () => location.pathname + location.search;
const stored = () => JSON.parse(localStorage.getItem(userKey('workspace-tabs', TEAM)) ?? 'null') as { tabs: { url: string; title: string; pinned: boolean }[]; closed: { url: string }[] };
const go = (url: string) =>
  act(() => {
    later();
    navigate(url);
  });
const menuOf = (name: string) => {
  fireEvent.contextMenu(tabNamed(name));
  return screen.getByRole('menu');
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  later();
  pages.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('workspace tabs', () => {
  it('come back as they were left in this browser, with the address opened at in front', () => {
    localStorage.setItem(
      userKey('workspace-tabs', TEAM),
      JSON.stringify({
        tabs: [
          { id: 'a', url: '/files', title: 'My files', pinned: true },
          { id: 'b', url: '/d/sales', title: 'Sales board', pinned: false },
          { id: 7, url: '/new' },
          { id: 'c', url: 'https://example.com/', title: 'Elsewhere' },
          'junk',
        ],
        active: 'b',
        closed: [{ url: '/new', title: 'Draft', pinned: false }, { url: 'javascript:alert(1)' }],
      }),
    );
    mount('/d/sales?version=draft');
    expect(names()).toEqual(['My files', 'Sales board']);
    expect(front()).toBe('Sales board');
    expect(shown()).toBe('/d/sales?version=draft');
    // A tab not seen in this visit is not drawn until it is.
    expect(alive()).toEqual(['/d/sales?version=draft']);
    expect(stored()).toMatchObject({
      tabs: [
        { url: '/files', title: 'My files', pinned: true },
        { url: '/d/sales?version=draft', title: 'Sales board', pinned: false },
      ],
      closed: [{ url: '/new' }],
    });
  });

  it('open each part of the app in a tab of its own, and bring it back as it was left', () => {
    mount('/');
    expect(names()).toEqual([t('home.title')]);
    go('/d/sales');
    go('/files');
    expect(names()).toEqual([t('home.title'), 'sales', t('nav.files')]);
    expect(front()).toBe(t('nav.files'));
    go('/d/sales');
    expect(names()).toHaveLength(3);
    expect(front()).toBe('sales');
    expect(address()).toBe('/d/sales');
    // Pages behind stay alive, hidden.
    expect(alive()).toEqual(['/', '/d/sales', '/files']);
    // A link with its own filters moves its tab there; a plain one finds the tab as it was left.
    go('/?area=ops');
    expect(shown()).toBe('/?area=ops');
    go('/d/sales');
    go('/');
    expect(shown()).toBe('/?area=ops');
    expect(names()).toHaveLength(3);
    // A click on a tab brings it forward, and the address with it.
    fireEvent.click(tabNamed(t('nav.files')));
    expect(address()).toBe('/files');
    expect(shown()).toBe('/files');
  });

  it('are named by their page, and the window by the tab in front', () => {
    mount('/d/sales');
    act(() => pages.get('/d/sales')!.tab.setTitle('Sales 2026'));
    expect(names()).toEqual(['Sales 2026']);
    expect(document.title).toBe(`Sales 2026 · ${t('app.name')}`);
    expect(stored().tabs[0]!.title).toBe('Sales 2026');
  });

  it('never move a tab where the assistant is at work, and say when its work is done', async () => {
    mount('/assistant?chat=c1');
    act(() => pages.get('/assistant?chat=c1')!.tab.setBusy(true));
    expect(names()).toEqual([`${t('chat.title')}, ${t('tabs.busy')}`]);
    // Another conversation opens beside it instead of replacing it.
    go('/assistant?chat=c2');
    expect(alive()).toEqual(['/assistant?chat=c1', '/assistant?chat=c2']);
    expect(shown()).toBe('/assistant?chat=c2');
    act(() => pages.get('/assistant?chat=c1')!.tab.setBusy(false));
    expect(names()[0]).toBe(`${t('chat.title')}, ${t('tabs.attention')}`);

    // Closing a tab at work asks first.
    act(() => pages.get('/assistant?chat=c2')!.tab.setBusy(true));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(screen.getAllByRole('button', { name: t('tabs.close', { title: t('chat.title') }) })[1]!);
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(t('tabs.closeBusy', { title: t('chat.title') })));
    expect(names()).toHaveLength(2);
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getAllByRole('button', { name: t('tabs.close', { title: t('chat.title') }) })[1]!);
    await waitFor(() => expect(names()).toHaveLength(1));
  });

  it('close to the right neighbour, can be reopened, and leave the library when the last one goes', () => {
    mount('/d/a');
    go('/d/b');
    go('/d/c');
    fireEvent.click(tabNamed('a'));
    fireEvent.click(screen.getByRole('button', { name: t('tabs.close', { title: 'a' }) }));
    expect(front()).toBe('b');
    fireEvent.click(screen.getByRole('button', { name: t('tabs.close', { title: 'c' }) }));
    expect(names()).toEqual(['b']);
    // The last closed comes back first.
    fireEvent.click(within(menuOf('b')).getByRole('menuitem', { name: t('tabs.reopen') }));
    expect(names()).toEqual(['b', 'c']);
    expect(front()).toBe('c');
    fireEvent.click(screen.getByRole('button', { name: t('tabs.close', { title: 'c' }) }));
    fireEvent.click(screen.getByRole('button', { name: t('tabs.close', { title: 'b' }) }));
    expect(names()).toEqual([t('home.title')]);
    expect(address()).toBe('/');
  });

  it('keep at most twelve, closing the one seen longest ago, and refuse when every other is pinned', () => {
    mount('/');
    for (let i = 1; i <= 11; i++) go(`/d/d${i}`);
    expect(names()).toHaveLength(12);
    go('/d/d12');
    expect(names()).toHaveLength(12);
    expect(names()).not.toContain(t('home.title'));
    expect(stored().closed[0]!.url).toBe('/');
    // Pinned tabs never close by themselves; pinned, a tab goes first.
    for (let i = 1; i <= 11; i++) fireEvent.click(within(menuOf(`d${i}`)).getByRole('menuitem', { name: t('tabs.pin') }));
    expect(stored().tabs.filter((x) => x.pinned)).toHaveLength(11);
    expect(nameOf(tabButtons().at(-1)!)).toBe('d12');
    // One place always stays free: the last tab cannot be pinned too.
    expect((within(menuOf('d12')).getByRole('menuitem', { name: t('tabs.pin') }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    go('/files');
    expect(screen.getByRole('alert').textContent).toBe(t('tabs.full', { n: 12 }));
    expect(names()).not.toContain(t('nav.files'));
  });

  it('close the others, or those to the right, leaving pinned tabs and tabs at work', () => {
    mount('/d/a');
    go('/d/b');
    go('/d/c');
    go('/d/d');
    fireEvent.click(within(menuOf('a')).getByRole('menuitem', { name: t('tabs.pin') }));
    act(() => pages.get('/d/c')!.tab.setBusy(true));
    fireEvent.click(within(menuOf('b')).getByRole('menuitem', { name: t('tabs.closeRight') }));
    expect(names()).toEqual(['a', 'b', `c, ${t('tabs.busy')}`]);
    fireEvent.click(within(menuOf('b')).getByRole('menuitem', { name: t('tabs.closeOthers') }));
    expect(names()).toEqual(['a', 'b', `c, ${t('tabs.busy')}`]);
    act(() => pages.get('/d/c')!.tab.setBusy(false));
    fireEvent.click(within(menuOf('b')).getByRole('menuitem', { name: t('tabs.closeOthers') }));
    expect(names()).toEqual(['a', 'b']);
    // Duplicated, a tab opens next to it.
    fireEvent.click(within(menuOf('b')).getByRole('menuitem', { name: t('tabs.duplicate') }));
    expect(names()).toEqual(['a', 'b', 'b']);
  });

  it('move with the keyboard: arrows go along, Alt+Shift+arrows reorder, Delete closes', () => {
    mount('/d/a');
    go('/d/b');
    go('/d/c');
    fireEvent.keyDown(tabNamed('c'), { key: 'Home' });
    expect(front()).toBe('a');
    fireEvent.keyDown(tabNamed('a'), { key: 'ArrowLeft' });
    expect(front()).toBe('c');
    fireEvent.keyDown(tabNamed('c'), { key: 'ArrowLeft', altKey: true, shiftKey: true });
    expect(names()).toEqual(['a', 'c', 'b']);
    fireEvent.keyDown(tabNamed('c'), { key: 'Delete' });
    expect(names()).toEqual(['a', 'b']);
    expect(front()).toBe('b');
  });

  it('follow the browser back and forward buttons to the tab at that address, or a new one', () => {
    mount('/');
    go('/d/a');
    go('/files');
    act(() => {
      history.replaceState(null, '', '/d/a');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(front()).toBe('a');
    act(() => {
      history.replaceState(null, '', '/connect');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(names()).toHaveLength(4);
    expect(shown()).toBe('/connect');
  });
});
