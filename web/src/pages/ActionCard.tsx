import { useState } from 'react';
import { Check, TriangleAlert, X } from 'lucide-react';
import { chat, errorText, type AppAction } from '../api';
import { currentLanguage, relativeTime, t, type MessageKey } from '../i18n';
import { ErrorText, Icon } from '../ui';

/** An argument's value as the person reads it. */
const shown = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

/**
 * An action in one of the team's applications that the assistant proposed:
 * it has not run. The person sees exactly what would be sent and confirms it
 * (it runs, once) or rejects it; then the card says how it went.
 */
export function ActionCard(props: { conversation: string | null; action: AppAction; readOnly?: boolean | undefined; onDecided?: (action: AppAction) => void }) {
  const [action, setAction] = useState(props.action);
  const [busy, setBusy] = useState<'confirm' | 'reject' | null>(null);
  const [error, setError] = useState('');
  const pending = action.status === 'pending';
  const decide = (decision: 'confirm' | 'reject') => {
    if (!props.conversation) return;
    setBusy(decision);
    setError('');
    chat.decideAction(props.conversation, action.id, decision).then(
      (r) => {
        setBusy(null);
        setAction(r.action);
        props.onDecided?.(r.action);
      },
      (err: unknown) => {
        setBusy(null);
        setError(errorText(err, t('app.error')));
      },
    );
  };
  const args = Object.entries(action.args);
  return (
    <section className={`chat-action status-${action.status}`} aria-label={t('action.title', { app: action.app, tool: action.tool })}>
      <div className="row chat-action-head">
        {pending && <Icon icon={TriangleAlert} />}
        <strong>{t(pending ? 'action.asks' : 'action.title', { app: action.app, tool: action.title ?? action.tool })}</strong>
      </div>
      {pending && <p className="small">{t('action.notRun')}</p>}
      {args.length > 0 ? (
        <dl className="chat-action-args small">
          {args.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{shown(v)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="muted small">{t('action.noArgs')}</p>
      )}
      {pending && !props.readOnly && (
        <div className="row">
          <button type="button" className="btn btn-small btn-primary" disabled={busy !== null} onClick={() => decide('confirm')}>
            <Icon icon={Check} />
            {busy === 'confirm' ? t('action.running') : t('action.confirm')}
          </button>
          <button type="button" className="btn btn-small btn-ghost" disabled={busy !== null} onClick={() => decide('reject')}>
            <Icon icon={X} />
            {t('action.reject')}
          </button>
          <span className="muted small">{t('action.expires', { when: new Date(action.expires_at).toLocaleTimeString(currentLanguage(), { hour: '2-digit', minute: '2-digit' }) })}</span>
        </div>
      )}
      {!pending && (
        <p className="small" role="status">
          {action.status === 'failed' || action.status === 'expired' ? (
            <span className="warn-text">
              <Icon icon={TriangleAlert} /> {t(`action.status.${action.status}` as MessageKey)}
            </span>
          ) : (
            <span className={action.status === 'done' ? 'chat-action-done' : 'muted'}>{t(`action.status.${action.status}` as MessageKey)}</span>
          )}
          {action.decided_at && <span className="muted"> · {relativeTime(action.decided_at)}</span>}
        </p>
      )}
      {action.result && (
        <details className="small" open={action.status === 'failed'}>
          <summary>{t('action.answer')}</summary>
          <pre className="chat-action-result">{action.result}</pre>
        </details>
      )}
      <ErrorText small>{error}</ErrorText>
    </section>
  );
}
