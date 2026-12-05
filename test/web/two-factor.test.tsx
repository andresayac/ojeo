import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TwoFactorStatus } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { Login } from '../../web/src/pages/Login';
import { SecurityPage } from '../../web/src/pages/TwoFactor';
import { Fail, fakeServer } from './fake-server';

/** Two-step sign-in in the web app: the code after the password, setting it up, and the person's Security page. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><path d="M4 4h1v1h-1z"/></svg>';
const setup = { secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', uri: 'otpauth://totp/x', qr_svg: SVG };
const codes = Array.from({ length: 10 }, (_, i) => `abcd-ef${String(i).padStart(2, '2')}`);

describe('signing in', () => {
  it('asks for a code after a right password, and signs in with it', async () => {
    const server = fakeServer({
      'GET /api/auth/options': () => ({ mail: true, locale: 'en-US', sso: null }),
      'POST /api/auth/login': () => ({ two_factor: 'code', ticket: 'ticket-0123456789abcdefghij' }),
      'POST /api/auth/two-factor': (req) =>
        (req.body as { code: string }).code === '123456' ? { ok: true } : new Fail(400, 'That code does not match.', 'two_factor.wrong_code'),
    });
    const signedIn = vi.fn(async () => undefined);
    render(<Login onSignedIn={signedIn} />);
    const user = userEvent.setup({ delay: null });
    await user.type(await screen.findByLabelText(t('login.email')), 'ana@demo.com');
    await user.type(screen.getByLabelText(t('login.password')), 'a password');
    await user.click(screen.getByRole('button', { name: t('login.submit') }));
    await screen.findByRole('heading', { name: t('tf.code.title') });
    expect(signedIn).not.toHaveBeenCalled();
    expect(screen.getByText(t('tf.code.recoveryHint'))).toBeTruthy();
    await user.type(screen.getByLabelText(t('tf.code')), '000000');
    await user.click(screen.getByRole('button', { name: t('tf.code.submit') }));
    await screen.findByText('That code does not match.');
    await user.clear(screen.getByLabelText(t('tf.code')));
    await user.type(screen.getByLabelText(t('tf.code')), '123456');
    await user.click(screen.getByRole('button', { name: t('tf.code.submit') }));
    await waitFor(() => expect(signedIn).toHaveBeenCalledTimes(1));
    expect(server.to('POST /api/auth/two-factor').at(-1)!.body).toEqual({ ticket: 'ticket-0123456789abcdefghij', code: '123456' });
  });

  it('sets it up first where the organization requires it, then shows the recovery codes once', async () => {
    fakeServer({
      'GET /api/auth/options': () => ({ mail: false, locale: 'en-US', sso: null }),
      'POST /api/auth/login': () => ({ two_factor: 'enroll', ticket: 'ticket-0123456789abcdefghij' }),
      'POST /api/auth/two-factor/setup': () => setup,
      'POST /api/auth/two-factor/setup/confirm': () => ({ recovery_codes: codes }),
    });
    const signedIn = vi.fn(async () => undefined);
    render(<Login onSignedIn={signedIn} />);
    const user = userEvent.setup({ delay: null });
    await user.type(await screen.findByLabelText(t('login.email')), 'luis@demo.com');
    await user.type(screen.getByLabelText(t('login.password')), 'a password');
    await user.click(screen.getByRole('button', { name: t('login.submit') }));
    await screen.findByText(t('tf.enroll.required'));
    const qr = (await screen.findByRole('img', { name: t('tf.enroll.qrAlt') })) as HTMLImageElement;
    expect(qr.src).toBe(`data:image/svg+xml;base64,${btoa(SVG)}`);
    // The key in groups of four, to type in an app on this computer.
    expect(screen.getByText('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP')).toBeTruthy();
    await user.type(screen.getByLabelText(t('tf.codeApp')), '654321');
    await user.click(screen.getByRole('button', { name: t('tf.enroll.confirm') }));
    await screen.findByText(t('tf.recovery.intro'));
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(codes);
    expect(signedIn).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: t('tf.recovery.done') }));
    await waitFor(() => expect(signedIn).toHaveBeenCalledTimes(1));
  });
});

describe('SecurityPage', () => {
  it('turns it on, shows the recovery codes, and then says it is on', async () => {
    let status: TwoFactorStatus = { enabled: false, enabled_at: null, required: false, recovery_left: 0 };
    const server = fakeServer({
      'GET /api/me/two-factor': () => status,
      'POST /api/me/two-factor/setup': () => setup,
      'POST /api/me/two-factor/confirm': () => {
        status = { enabled: true, enabled_at: new Date().toISOString(), required: false, recovery_left: 10 };
        return { recovery_codes: codes };
      },
      'POST /api/me/two-factor/off': () => {
        status = { enabled: false, enabled_at: null, required: false, recovery_left: 0 };
        return { ok: true };
      },
    });
    render(<SecurityPage />);
    const user = userEvent.setup({ delay: null });
    await screen.findByText(t('tf.page.off'));
    await user.click(screen.getByRole('button', { name: t('tf.page.turnOn') }));
    await user.type(await screen.findByLabelText(t('tf.codeApp')), '654321');
    await user.click(screen.getByRole('button', { name: t('tf.enroll.confirm') }));
    await user.click(await screen.findByRole('button', { name: t('tf.recovery.done') }));
    await screen.findByText(t('tf.page.on'));
    expect(screen.getByText(t('tf.page.turnedOn'))).toBeTruthy();
    expect(screen.getByText(t('tf.page.recoveryLeft', { n: 10 }))).toBeTruthy();
    // Turning it off asks for a code.
    await user.click(screen.getByRole('button', { name: t('tf.page.turnOff') }));
    await user.type(screen.getByLabelText(t('tf.code')), '111111');
    await user.click(screen.getByRole('button', { name: t('tf.page.turnOff') }));
    await screen.findByText(t('tf.page.off'));
    expect(server.to('POST /api/me/two-factor/off')[0]!.body).toEqual({ code: '111111' });
  });

  it('offers no way to turn it off where the organization requires it', async () => {
    fakeServer({ 'GET /api/me/two-factor': () => ({ enabled: true, enabled_at: new Date().toISOString(), required: true, recovery_left: 1 }) });
    render(<SecurityPage />);
    await screen.findByText(t('tf.page.required'));
    expect(screen.queryByRole('button', { name: t('tf.page.turnOff') })).toBeNull();
    // Few recovery codes left: said in the warning colour.
    expect(screen.getByText(t('tf.page.recoveryLeft', { n: 1 })).className).toContain('schedule-error');
  });
});
