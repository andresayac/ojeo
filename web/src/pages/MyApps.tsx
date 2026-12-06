import { useEffect, useState } from 'react';
import { AppWindow, LogIn, Unplug } from 'lucide-react';
import { api, type MyAppAccount } from '../api';
import { t } from '../i18n';
import { confirmAction, ErrorText, formatDate, Icon, Notice, useAction, useLoad } from '../ui';

/**
 * The person's own accounts in the team's applications (MCP-10): those that
 * a lead set to use each person's account. Connecting one sends the browser
 * to the application's own sign-in, which sends it back here. Nothing shows
 * when the team has none.
 */
export function MyAppsSection() {
  const { data, error, reload } = useLoad(() => api.myApps(), []);
  const action = useAction();
  // What the application's sign-in came back with: the address says it once, then forgets it.
  const [back] = useState(() => {
    const q = new URLSearchParams(location.search);
    return { app: q.get('app'), error: q.get('app_error') };
  });
  const [notice, setNotice] = useState(back.app ? t('myApps.connected', { name: back.app }) : '');
  useEffect(() => {
    if (!back.app && !back.error) return;
    history.replaceState(history.state, '', `${location.pathname}${location.hash}`);
    if (location.hash === '#apps') document.getElementById('apps')?.scrollIntoView();
  }, [back]);

  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data || (!data.apps.length && !back.error)) return null;

  const connect = (a: MyAppAccount) =>
    void action.run(async () => {
      const { url } = await api.connectApp(a.name);
      // The application's own page: the person signs in there, as themselves.
      location.assign(url);
    });
  const disconnect = async (a: MyAppAccount) => {
    if (!(await confirmAction(t('myApps.confirmDisconnect', { name: a.name }), { confirm: t('myApps.disconnect') }))) return;
    void action.run(async () => {
      await api.disconnectApp(a.name);
      setNotice(t('myApps.disconnected', { name: a.name }));
      await reload();
    });
  };

  return (
    <section className="panel stack" id="apps" aria-labelledby="apps-title">
      <h2 className="row" id="apps-title">
        <Icon icon={AppWindow} />
        {t('myApps.title')}
      </h2>
      <p className="muted">{t('myApps.intro')}</p>
      {notice && (
        <Notice tone="good" onClose={() => setNotice('')}>
          <p>{notice}</p>
        </Notice>
      )}
      {back.error && <ErrorText>{t('myApps.failed', { reason: back.error })}</ErrorText>}
      <ErrorText>{action.error}</ErrorText>
      <ul className="link-list">
        {data.apps.map((a) => (
          <li key={a.name}>
            <div className="stack-tight grow">
              <strong>{a.name}</strong>
              {a.description && <span className="muted small">{a.description}</span>}
              <span className="muted small">
                {a.connected_at ? t('myApps.since', { when: formatDate(a.connected_at) }) : t(a.sign_in === 'person' ? 'myApps.needed' : 'myApps.optional')}
              </span>
            </div>
            {a.connected_at && <span className="tag good">{t('myApps.isConnected')}</span>}
            <button type="button" className={`btn btn-small${a.connected_at ? '' : ' btn-primary'}`} disabled={action.busy} onClick={() => connect(a)}>
              <Icon icon={LogIn} />
              {a.connected_at ? t('myApps.reconnect') : t('myApps.connect')}
            </button>
            {a.connected_at && (
              <button type="button" className="btn btn-small btn-ghost" disabled={action.busy} aria-label={t('myApps.disconnectNamed', { name: a.name })} onClick={() => void disconnect(a)}>
                <Icon icon={Unplug} />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
