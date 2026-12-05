import { useEffect, useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { account, api, errorText, isApiError } from '../api';
import { t, type MessageKey } from '../i18n';
import { en } from '../locales/en';
import { Link } from '../router';
import { ErrorText, Icon } from '../ui';
import { AuthFrame } from './AuthFrame';
import { SecondStepCard } from './TwoFactor';

/** Why a single sign-on came back without a session, by the code the server put in the address. */
export function ssoErrorText(code: string): string {
  const key = `sso.error.${code}`;
  return Object.hasOwn(en, key) ? t(key as MessageKey) : t('sso.error.sso.failed');
}

export function Login({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  // A single sign-on that came back without a session says why, once.
  const [error, setError] = useState(() => {
    const code = new URLSearchParams(window.location.search).get('sso');
    return code ? ssoErrorText(code) : '';
  });
  const [mail, setMail] = useState<boolean | null>(null);
  const [sso, setSso] = useState<{ label: string } | 'discover' | null>(null);
  /** The password was right: a code (or setting up two-step sign-in) comes next, with this ticket. */
  const [second, setSecond] = useState<{ step: 'code' | 'enroll'; ticket: string } | null>(null);

  useEffect(() => {
    account.options().then(
      (o) => {
        setMail(o.mail);
        setSso(o.sso ?? null);
      },
      () => setMail(false),
    );
    // The reason stays on screen; the address forgets it, so a reload does not show it again.
    if (new URLSearchParams(window.location.search).has('sso')) window.history.replaceState(window.history.state, '', window.location.pathname);
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api.login(email, password);
      if ('two_factor' in r) {
        setSecond({ step: r.two_factor, ticket: r.ticket });
        setPassword('');
        return;
      }
      await onSignedIn();
    } catch (err) {
      // Only a 401 means the email or the password is wrong; anything else (offline, the server, a wrong
      // PUBLIC_URL that refuses the request) says what happened, so nobody types their password again for nothing.
      setError(isApiError(err, 401) ? t('login.failed') : errorText(err, t('app.error')));
    } finally {
      setBusy(false);
    }
  };

  /** Goes to the organization's identity provider; with several, the one of the email's domain. */
  const single = async () => {
    setError('');
    if (sso === 'discover' && !email.trim()) {
      setError(t('login.sso.emailFirst'));
      return;
    }
    setBusy(true);
    try {
      const { url } = await account.ssoStart(sso === 'discover' ? email.trim() : undefined);
      window.location.assign(url);
    } catch (err) {
      setError(errorText(err, t('app.error')));
      setBusy(false);
    }
  };

  if (second) {
    return (
      <AuthFrame>
        <SecondStepCard step={second.step} ticket={second.ticket} onSignedIn={onSignedIn} onRestart={() => setSecond(null)} />
      </AuthFrame>
    );
  }

  return (
    <AuthFrame>
      <form className="auth-card" onSubmit={(e) => void submit(e)}>
        <h1 className="auth-title">{t('login.title')}</h1>
        <p className="auth-lead">{t('login.subtitle')}</p>
        {sso && typeof sso === 'object' && (
          <>
            <button type="button" className="btn btn-sso" disabled={busy} onClick={() => void single()}>
              <Icon icon={KeyRound} />
              {t('login.sso', { name: sso.label })}
            </button>
            <p className="auth-or">
              <span>{t('login.or')}</span>
            </p>
          </>
        )}
        <label className="field">
          <span>{t('login.email')}</span>
          <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        {sso === 'discover' && (
          <button type="button" className="btn btn-sso" disabled={busy} onClick={() => void single()}>
            <Icon icon={KeyRound} />
            {t('login.sso.discover')}
          </button>
        )}
        <label className="field">
          <span>{t('login.password')}</span>
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <ErrorText>{error}</ErrorText>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? t('login.submitting') : t('login.submit')}
        </button>
        {mail === true && (
          <Link href="/forgot" className="auth-fine">
            {t('login.forgotLink')}
          </Link>
        )}
        {mail === false && <p className="auth-fine">{t('login.forgot')}</p>}
      </form>
    </AuthFrame>
  );
}
