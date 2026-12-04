import { useEffect, useState, type FormEvent } from 'react';
import { account, api, errorText, isApiError } from '../api';
import { t } from '../i18n';
import { Link } from '../router';
import { ErrorText } from '../ui';
import { AuthFrame } from './AuthFrame';

export function Login({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [mail, setMail] = useState<boolean | null>(null);

  useEffect(() => {
    account.options().then((o) => setMail(o.mail), () => setMail(false));
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.login(email, password);
      await onSignedIn();
    } catch (err) {
      // Only a 401 means the email or the password is wrong; anything else (offline, the server, a wrong
      // PUBLIC_URL that refuses the request) says what happened, so nobody types their password again for nothing.
      setError(isApiError(err, 401) ? t('login.failed') : errorText(err, t('app.error')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthFrame>
      <form className="auth-card" onSubmit={(e) => void submit(e)}>
        <h1 className="auth-title">{t('login.title')}</h1>
        <p className="auth-lead">{t('login.subtitle')}</p>
        <label className="field">
          <span>{t('login.email')}</span>
          <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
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
