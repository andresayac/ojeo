import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { account, api, errorText, isApiError, type InvitationView } from '../api';
import { t, type MessageKey } from '../i18n';
import { Link, navigate } from '../router';
import { ErrorText, formatDate, Notice, useAction } from '../ui';
import { AuthFrame } from './AuthFrame';
import { SecondStepCard } from './TwoFactor';

/** Pages reached from links: forgotten password, new password, invitations. They work signed in or out. */

const MIN_PASSWORD = 10;

/** A link read from the server: only a 404 means the link itself does not work; anything else can be tried again. */
type Read<T> = T | 'invalid' | { error: string } | null;
const readFailure = (err: unknown): 'invalid' | { error: string } => (isApiError(err, 404) ? 'invalid' : { error: errorText(err, t('app.error')) });

/** The link could not be read for a reason other than the link: what happened, and a way to try again. */
function ReadFailed({ title, error, onRetry }: { title: string; error: string; onRetry: () => void }) {
  return (
    <Card title={title}>
      <ErrorText
        action={
          <button type="button" className="btn btn-small" onClick={onRetry}>
            {t('common.retry')}
          </button>
        }
      >
        {error}
      </ErrorText>
    </Card>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <AuthFrame>
      <div className="auth-card">
        <h1 className="auth-title">{title}</h1>
        {children}
      </div>
    </AuthFrame>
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
  const [state, setState] = useState<Read<{ email: string }>>(null);
  const [done, setDone] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const action = useAction();
  useEffect(() => {
    let live = true;
    account.reset(token).then(
      (r) => live && setState(r),
      (err: unknown) => live && setState(readFailure(err)),
    );
    return () => {
      live = false;
    };
  }, [token, attempt]);

  const save = (password: string) =>
    void action.run(async () => {
      await account.setPassword(token, password);
      setDone(true);
      await onDone();
    });

  if (state === null) return <div className="center muted">{t('app.loading')}</div>;
  if (typeof state === 'object' && 'error' in state) {
    return (
      <ReadFailed
        title={t('reset.title')}
        error={state.error}
        onRetry={() => {
          setState(null);
          setAttempt((n) => n + 1);
        }}
      />
    );
  }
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
  const [inv, setInv] = useState<Read<InvitationView>>(null);
  const [name, setName] = useState('');
  const action = useAction();
  /** Signing in (or joining an organization that requires it) asks for two-step sign-in next; then this. */
  const [second, setSecond] = useState<{ step: 'code' | 'enroll'; ticket: string; then: () => Promise<void> } | null>(null);

  const load = useCallback(() => account.invitation(token).then(setInv, (err: unknown) => setInv(readFailure(err))), [token]);
  useEffect(() => {
    void load();
  }, [load]);

  const joined = async () => {
    await onJoined();
    navigate('/', { replace: true });
  };

  if (second) {
    return (
      <AuthFrame>
        <SecondStepCard
          step={second.step}
          ticket={second.ticket}
          onSignedIn={async () => {
            setSecond(null);
            await second.then();
          }}
          onRestart={() => setSecond(null)}
        />
      </AuthFrame>
    );
  }
  if (inv === null) return <div className="center muted">{t('app.loading')}</div>;
  if (typeof inv === 'object' && 'error' in inv) {
    return (
      <ReadFailed
        title={t('invite.invalid.title')}
        error={inv.error}
        onRetry={() => {
          setInv(null);
          void load();
        }}
      />
    );
  }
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
        <Notice tone="warn">
          <p>{t('invite.wrongAccount', { current: inv.signed_in_as, email: inv.email })}</p>
        </Notice>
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
    content = <SignInToAccept email={inv.email} onSignedIn={load} onSecondStep={(step, ticket) => setSecond({ step, ticket, then: load })} />;
  } else {
    content = (
      <NewPassword
        busy={action.busy}
        submit={t('invite.create')}
        onSubmit={(pw) => {
          void action.run(async () => {
            const r = await account.accept(token, { name, password: pw });
            if ('two_factor' in r) setSecond({ step: r.two_factor, ticket: r.ticket, then: joined });
            else await joined();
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

function SignInToAccept({
  email,
  onSignedIn,
  onSecondStep,
}: {
  email: string;
  onSignedIn: () => Promise<unknown>;
  onSecondStep: (step: 'code' | 'enroll', ticket: string) => void;
}) {
  const [password, setPassword] = useState('');
  const action = useAction();
  const send = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      let r;
      try {
        r = await api.login(email, password);
      } catch (err) {
        // Only a 401 is a wrong password; anything else says what happened.
        throw isApiError(err, 401) ? new Error(t('login.failed')) : err;
      }
      if ('two_factor' in r) onSecondStep(r.two_factor, r.ticket);
      else await onSignedIn();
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
