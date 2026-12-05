import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { t } from '../../web/src/i18n';
import { Link, navigate, safeDecode, ScopeContext, useAddress, type Navigate } from '../../web/src/router';
import { applyStoredTheme, useTheme } from '../../web/src/theme';
import { ConfirmHost, confirmAction, copyText, initials, Popover, useLoad } from '../../web/src/ui';

/** Small pieces every page uses: loading, confirming, copying, menus, links and the theme. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A promise the test settles when it wants. */
function later<T>() {
  let settle!: { resolve: (v: T) => void; reject: (e: unknown) => void };
  const promise = new Promise<T>((resolve, reject) => (settle = { resolve, reject }));
  return { promise, ...settle };
}

describe('useLoad', () => {
  it('never lets an older answer replace a newer one', async () => {
    const answers = new Map<string, ReturnType<typeof later<string>>>();
    const load = (key: string) => {
      const p = later<string>();
      answers.set(key, p);
      return p.promise;
    };
    const { result, rerender } = renderHook(({ key }: { key: string }) => useLoad(() => load(key), [key]), { initialProps: { key: 'a' } });
    rerender({ key: 'b' });
    await act(async () => answers.get('b')!.resolve('B'));
    await act(async () => answers.get('a')!.resolve('A'));
    expect(result.current.data).toBe('B');
  });

  it('keeps the last good value while a reload fails, and says why', async () => {
    let fail = false;
    const { result } = renderHook(() => useLoad(() => (fail ? Promise.reject(new Error('Offline')) : Promise.resolve(42)), []));
    await waitFor(() => expect(result.current.data).toBe(42));
    fail = true;
    await act(() => result.current.reload());
    expect(result.current).toMatchObject({ data: 42, error: 'Offline' });
    fail = false;
    await act(() => result.current.reload());
    expect(result.current.error).toBe('');
  });
});

describe('confirmAction', () => {
  it('asks in the app dialog, starting on Cancel, and answers once', async () => {
    render(<ConfirmHost />);
    let answer: Promise<boolean>;
    act(() => {
      answer = confirmAction('Delete “Sales” for good?', { danger: true, confirm: 'Delete' });
    });
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain('Delete “Sales” for good?');
    expect(document.activeElement!.textContent).toBe(t('common.cancel'));
    expect(screen.getByRole('button', { name: 'Delete' }).className).toContain('btn-danger');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await expect(answer!).resolves.toBe(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('takes Escape, a click outside, or a second question as no', async () => {
    render(<ConfirmHost />);
    let first: Promise<boolean>;
    let second: Promise<boolean>;
    act(() => {
      first = confirmAction('One?');
    });
    act(() => {
      second = confirmAction('Two?');
    });
    await expect(first!).resolves.toBe(false);
    expect(screen.getByRole('button', { name: t('common.confirm') })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await expect(second!).resolves.toBe(false);
    let third: Promise<boolean>;
    act(() => {
      third = confirmAction('Three?');
    });
    fireEvent.mouseDown(document.querySelector('.confirm-backdrop')!);
    await expect(third!).resolves.toBe(false);
  });

  it('asks the browser when the app dialog is not on the page', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await expect(confirmAction('Sure?')).resolves.toBe(true);
    expect(confirm).toHaveBeenCalledWith('Sure?');
  });
});

describe('copyText', () => {
  it('uses the clipboard where the browser offers it, and the older copy command elsewhere', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator) as Navigator, { clipboard: { writeText } }));
    await expect(copyText('pt_secret')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('pt_secret');

    // Refused, or on plain http: the text is selected in a hidden field and copied from there.
    writeText.mockRejectedValueOnce(new Error('Not allowed'));
    const copied: string[] = [];
    const original = document.execCommand;
    try {
      document.execCommand = vi.fn(() => {
        copied.push(document.querySelector('textarea')!.value);
        return true;
      });
      await expect(copyText('pt_other')).resolves.toBe(true);
      expect(copied).toEqual(['pt_other']);
      expect(document.querySelector('textarea')).toBeNull();
      // On plain http there is no clipboard API; a browser without the copy command copies nothing.
      vi.stubGlobal('isSecureContext', false);
      document.execCommand = () => {
        throw new Error('Not supported');
      };
      await expect(copyText('pt_last')).resolves.toBe(false);
      expect(writeText).toHaveBeenCalledTimes(2);
    } finally {
      document.execCommand = original;
    }
  });
});

describe('Popover', () => {
  function Menu() {
    const [picked, setPicked] = useState('');
    return (
      <>
        <Popover label="Actions" role="menu">
          {(close) =>
            ['One', 'Two', 'Three'].map((x) => (
              <button
                key={x}
                type="button"
                role="menuitem"
                onClick={() => {
                  setPicked(x);
                  close();
                }}
              >
                {x}
              </button>
            ))
          }
        </Popover>
        <p>{picked}</p>
        <button type="button">Outside</button>
      </>
    );
  }

  it('opens from its button, goes along with the arrows, and closes with Escape back on its button', async () => {
    render(<Menu />);
    const button = screen.getByRole('button', { name: 'Actions' });
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(document.activeElement!.textContent).toBe('One'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement!.textContent).toBe('Three');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement!.textContent).toBe('One');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('closes when an item is picked, or on a click outside it', () => {
    render(<Menu />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Two' }));
    expect(screen.getByText('Two')).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('router', () => {
  it('decodes parts of an address, leaving a malformed one as it is', () => {
    expect(safeDecode('sales%20board')).toBe('sales board');
    expect(safeDecode('100%')).toBe('100%');
  });

  it('goes somewhere by pushing, replacing or only writing the address', () => {
    history.replaceState(null, '', '/');
    const { result } = renderHook(() => useAddress());
    const before = history.length;
    act(() => navigate('/d/sales?version=draft'));
    expect(result.current.path).toBe('/d/sales');
    expect(result.current.query.get('version')).toBe('draft');
    expect(history.length).toBe(before + 1);
    act(() => navigate('/files', { replace: true }));
    expect(result.current.path).toBe('/files');
    expect(history.length).toBe(before + 1);
    // Silent: the page already shows it; nobody is told.
    act(() => navigate('/files?table=x', { silent: true }));
    expect(location.search).toBe('?table=x');
    expect(result.current.query.get('table')).toBeNull();
  });

  it('keeps links in the app, and opens them in a tab behind with Ctrl or the middle button', () => {
    const go = vi.fn<Navigate>();
    render(
      <ScopeContext.Provider value={{ loc: { path: '/', query: new URLSearchParams() }, go }}>
        <Link href="/d/sales">Sales</Link>
      </ScopeContext.Provider>,
    );
    const link = screen.getByRole('link', { name: 'Sales' });
    // Whether the link left the click to the browser; then the test stops it (jsdom does not load other pages).
    const leftToBrowser: boolean[] = [];
    const record = (e: Event) => {
      leftToBrowser.push(!e.defaultPrevented);
      e.preventDefault();
    };
    document.addEventListener('click', record);
    fireEvent.click(link);
    fireEvent.click(link, { ctrlKey: true });
    fireEvent.click(link, { metaKey: true });
    fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    expect(go.mock.calls).toEqual([['/d/sales'], ['/d/sales', { tab: 'background' }], ['/d/sales', { tab: 'background' }], ['/d/sales', { tab: 'background' }]]);
    // Shift opens a browser window, as the browser does.
    fireEvent.click(link, { shiftKey: true });
    expect(go).toHaveBeenCalledTimes(4);
    expect(leftToBrowser).toEqual([false, false, false, true]);
    document.removeEventListener('click', record);
  });
});

describe('theme', () => {
  function system(dark: boolean) {
    const listeners = new Set<() => void>();
    const mq = { matches: dark, addEventListener: (_: string, l: () => void) => listeners.add(l), removeEventListener: (_: string, l: () => void) => listeners.delete(l) };
    vi.stubGlobal('matchMedia', () => mq);
    return (next: boolean) => {
      mq.matches = next;
      listeners.forEach((l) => l());
    };
  }

  it('starts in the stored theme, or the system one, before anything is drawn', () => {
    system(true);
    applyStoredTheme();
    expect(document.documentElement.dataset['theme']).toBe('dark');
    localStorage.setItem('theme', 'light');
    applyStoredTheme();
    expect(document.documentElement.dataset['theme']).toBe('light');
    localStorage.setItem('theme', 'sepia');
    applyStoredTheme();
    expect(document.documentElement.dataset['theme']).toBe('dark');
  });

  it('follows the system until one is chosen, and remembers the choice', () => {
    const change = system(false);
    const { result } = renderHook(() => useTheme());
    expect(result.current).toMatchObject({ choice: 'system', resolved: 'light' });
    act(() => change(true));
    expect(result.current.resolved).toBe('dark');
    expect(document.documentElement.dataset['theme']).toBe('dark');
    act(() => result.current.set('light'));
    expect(result.current.resolved).toBe('light');
    expect(localStorage.getItem('theme')).toBe('light');
    act(() => result.current.set('system'));
    expect(localStorage.getItem('theme')).toBeNull();
    expect(result.current.resolved).toBe('dark');
  });
});

describe('initials', () => {
  it('takes the first letters of the first two words', () => {
    expect([initials('ana maría lópez'), initials('  Eva '), initials('')]).toEqual(['AM', 'E', '?']);
  });
});
