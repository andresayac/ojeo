import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { account, api, type InvitationView } from '../api';
import { t, type MessageKey } from '../i18n';
import { Link, navigate } from '../router';
import { ErrorText, formatDate, LanguageSelect, useAction } from '../ui';

/** Pages reached from links: forgotten password, new password, invitations. They work signed in or out. */

const MIN_PASSWORD = 10;

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="login">
      <div className="login-card">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span>{t('app.name')}</span>
        </div>
        <h1>{title}</h1>
        {children}
        <LanguageSelect className="language-corner" />
      </div>
    </div>
  );
}

function NewPassword({ onSubmit, busy, submit, extra }: { onSubmit: (password: string) => void; busy: boolean; submit: string; extra?: ReactNode }) {
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const send = (e: FormEvent) => {
    e.preventDefault();
    if (password !== repeat) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    onSubmit(password);
  };
  return (
    <form className="stack" onSubmit={send}>
      {extra}
      <label className="field">
        <span>{t('reset.password')}</span>
        <input
          type="password"
          autoComplete="new-password"
          required
          minLength={MIN_PASSWORD}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-describedby="password-hint"
        />
      </label>
      <label className="field">
        <span>{t('reset.repeat')}</span>
        <input type="password" autoComplete="new-password" required minLength={MIN_PASSWORD} value={repeat} onChange={(e) => setRepeat(e.target.value)} />
      </label>
      <p id="password-hint" className="muted small">
        {t('reset.hint', { n: MIN_PASSWORD })}
      </p>
      <ErrorText>{mismatch ? t('reset.mismatch') : ''}</ErrorText>
      <button type="submit" className="btn btn-primary" disabled={busy}>
        {busy ? t('common.saving') : submit}
      </button>
    </form>
  );
}

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [result, setResult] = useState<{ mail: boolean } | null>(null);
  const action = useAction();
  const send = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => setResult(await account.forgot(email)));
  };
  return (
    <Card title={t('forgot.title')}>
      {result ? (
        <p role="status">{result.mail ? t('forgot.sent', { email }) : t('forgot.noMail')}</p>
      ) : (
        <form className="stack" onSubmit={send}>
          <p className="muted">{t('forgot.body')}</p>
          <label className="field">
            <span>{t('login.email')}</span>
            <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <ErrorText>{action.error}</ErrorText>
          <button type="submit" className="btn btn-primary" disabled={action.busy}>
            {action.busy ? t('forgot.sending') : t('forgot.submit')}
          </button>
        </form>
      )}
      <Link href="/login" className="small">
        {t('forgot.back')}
      </Link>
    </Card>
  );
}

export function ResetPassword({ token, onDone }: { token: string; onDone: () => Promise<void> }) {
  const [state, setState] = useState<{ email: string } | 'invalid' | null>(null);
  const [done, setDone] = useState(false);
  const action = useAction();
  useEffect(() => {
    account.reset(token).then(setState, () => setState('invalid'));
  }, [token]);

  const save = (password: string) =>
    void action.run(async () => {
      await account.setPassword(token, password);
      setDone(true);
      await onDone();
    });

  if (state === null) return <div className="center muted">{t('app.loading')}</div>;
  return (
    <Card title={t('reset.title')}>
      {state === 'invalid' ? (
        <>
          <p>{t('reset.invalid')}</p>
          <Link href="/forgot">{t('reset.again')}</Link>
        </>
      ) : done ? (
        <>
          <p role="status">{t('reset.done')}</p>
          <Link href="/login" className="btn btn-primary">
            {t('login.submit')}
          </Link>
        </>
      ) : (
        <>
          <p className="muted">{t('reset.for', { email: state.email })}</p>
          <NewPassword onSubmit={save} busy={action.busy} submit={t('reset.submit')} />
          <ErrorText>{action.error}</ErrorText>
        </>
      )}
    </Card>
  );
}

export function AcceptInvitation({ token, onJoined }: { token: string; onJoined: () => Promise<void> }) {
  const [inv, setInv] = useState<InvitationView | 'invalid' | null>(null);
  const [name, setName] = useState('');
  const action = useAction();

  const load = () => account.invitation(token).then(setInv, () => setInv('invalid'));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const joined = async () => {
    await onJoined();
    navigate('/', { replace: true });
  };

  if (inv === null) return <div className="center muted">{t('app.loading')}</div>;
  if (inv === 'invalid') {
    return (
      <Card title={t('invite.invalid.title')}>
        <p>{t('invite.invalid')}</p>
        <Link href="/">{t('invite.home')}</Link>
      </Card>
    );
  }

  const inviter = inv.invited_by ?? t('invite.someone');
  const role = inv.role ? t(`role.${inv.role}` as MessageKey).toLowerCase() : '';
  const title = inv.kind === 'team' ? t('invite.title.team', { team: inv.team ?? '' }) : t('invite.title.org', { organization: inv.organization });
  const intro =
    inv.kind === 'team'
      ? t('invite.body.team', { inviter, email: inv.email, team: inv.team ?? '', organization: inv.organization, role })
      : t('invite.body.org', { inviter, email: inv.email, organization: inv.organization });

  let content: ReactNode;
  if (inv.status === 'used') {
    content = (
      <>
        <p>{t('invite.used')}</p>
        <Link href="/">{t('invite.home')}</Link>
      </>
    );
  } else if (inv.status === 'expired') {
    content = <p>{t('invite.expired', { inviter })}</p>;
  } else if (inv.signed_in_as && inv.signed_in_as !== inv.email) {
    content = (
      <>
        <p className="notice">{t('invite.wrongAccount', { current: inv.signed_in_as, email: inv.email })}</p>
        <button
          type="button"
          className="btn"
          onClick={() => void api.logout().then(load, load)}
        >
          {t('nav.signOut')}
        </button>
      </>
    );
  } else if (inv.signed_in_as) {
    content = (
      <button type="button" className="btn btn-primary" disabled={action.busy} onClick={() => void action.run(async () => {
        await account.accept(token);
        await joined();
      })}>
        {action.busy ? t('invite.accepting') : t('invite.accept')}
      </button>
    );
  } else if (inv.account_exists) {
    content = <SignInToAccept email={inv.email} onSignedIn={load} />;
  } else {
    content = (
      <NewPassword
        busy={action.busy}
        submit={t('invite.create')}
        onSubmit={(pw) => {
          void action.run(async () => {
            await account.accept(token, { name, password: pw });
            await joined();
          });
        }}
        extra={
          <>
            <p className="muted">{t('invite.newAccount', { email: inv.email })}</p>
            <label className="field">
              <span>{t('invite.name')}</span>
              <input autoComplete="name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
            </label>
          </>
        }
      />
    );
  }
  return (
    <Card title={title}>
      <p>{intro}</p>
      {inv.status === 'open' && <p className="muted small">{t('invite.expires', { date: formatDate(inv.expires_at) })}</p>}
      {content}
      <ErrorText>{action.error}</ErrorText>
    </Card>
  );
}

function SignInToAccept({ email, onSignedIn }: { email: string; onSignedIn: () => Promise<unknown> }) {
  const [password, setPassword] = useState('');
  const action = useAction();
  const send = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      try {
        await api.login(email, password);
      } catch {
        throw new Error(t('login.failed'));
      }
      await onSignedIn();
    });
  };
  return (
    <form className="stack" onSubmit={send}>
      <p className="muted">{t('invite.signInFirst')}</p>
      <label className="field">
        <span>{t('login.email')}</span>
        <input type="email" value={email} readOnly autoComplete="username" />
      </label>
      <label className="field">
        <span>{t('login.password')}</span>
        <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      <ErrorText>{action.error}</ErrorText>
      <button type="submit" className="btn btn-primary" disabled={action.busy}>
        {action.busy ? t('login.submitting') : t('login.submit')}
      </button>
      <Link href="/forgot" className="small">
        {t('login.forgotLink')}
      </Link>
    </form>
  );
}
