import { useEffect, useState, type FormEvent } from 'react';
import { account, api } from '../api';
import { t } from '../i18n';
import { Link } from '../router';
import { LanguageSelect } from '../ui';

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
    } catch {
      setError(t('login.failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form className="login-card" onSubmit={(e) => void submit(e)}>
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span>{t('app.name')}</span>
        </div>
        <h1>{t('login.title')}</h1>
        <p className="muted">{t('login.subtitle')}</p>
        <label className="field">
          <span>{t('login.email')}</span>
          <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label className="field">
          <span>{t('login.password')}</span>
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? t('login.submitting') : t('login.submit')}
        </button>
        {mail === true && (
          <Link href="/forgot" className="small">
            {t('login.forgotLink')}
          </Link>
        )}
        {mail === false && <p className="muted small">{t('login.forgot')}</p>}
        <LanguageSelect className="language-corner" />
      </form>
    </div>
  );
}
