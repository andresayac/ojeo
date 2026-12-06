import { useState } from 'react';
import { Download, Trash2 } from 'lucide-react';
import { admin, type PluginAdds, type PluginsAdmin } from '../api';
import { t, type MessageKey } from '../i18n';
import { confirmAction, ErrorText, Icon, Notice, useAction, useLoad, WarnTag } from '../ui';

const ADDS: Record<PluginAdds, MessageKey> = {
  components: 'plugins.adds.components',
  themes: 'plugins.adds.themes',
  connectors: 'plugins.adds.connectors',
  formats: 'plugins.adds.formats',
};
const adds = (list: PluginAdds[]) => list.map((a) => t(ADDS[a])).join(', ');

/**
 * The installation's plugins, for its admins: those that come with the
 * platform, those installed from the gallery, and what the gallery offers. A
 * plugin installed or removed here loads (or goes) when the server starts
 * again; its server code runs only if SERVER_PLUGINS names it.
 */
export function PluginsSetting() {
  const { data, error, reload } = useLoad(() => admin.plugins(), []);
  const action = useAction();
  const [done, setDone] = useState<string | null>(null);

  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data) return <div className="panel muted">{t('app.loading')}</div>;

  const restart = [
    ...data.pending.map((p) => t('plugins.restart.installed', { name: p.name, version: p.version })),
    ...data.installed.filter((p) => p.removed).map((p) => t('plugins.restart.removed', { name: p.name })),
    ...data.installed.filter((p) => p.next_version && !p.removed).map((p) => t('plugins.restart.updated', { name: p.name, version: p.next_version! })),
  ];

  const install = async (p: NonNullable<PluginsAdmin['gallery']>['plugins'][number]) => {
    if (p.server && !(await confirmAction(t('plugins.confirmServer', { name: p.title }), { confirm: t(p.status === 'update' ? 'plugins.update' : 'plugins.install') }))) return;
    void action.run(async () => {
      const r = await admin.installPlugin(p.name, p.status === 'update');
      setDone(r.server && !r.server_runs ? t('plugins.installedServerOff', { name: p.title }) : t('plugins.installed', { name: p.title }));
      await reload();
    });
  };

  const remove = async (p: PluginsAdmin['installed'][number]) => {
    if (!(await confirmAction(t('plugins.confirmRemove', { name: p.title }), { danger: true, confirm: t('plugins.remove') }))) return;
    void action.run(async () => {
      await admin.removePlugin(p.name);
      setDone(t('plugins.removed', { name: p.title }));
      await reload();
    });
  };

  return (
    <div className="panel">
      <h2>{t('plugins.title')}</h2>
      <p className="muted">{t('plugins.intro')}</p>
      {done && (
        <Notice tone="good">
          <p>{done}</p>
        </Notice>
      )}
      {restart.length > 0 && (
        <Notice tone="info">
          <p>{t('plugins.restart')}</p>
          <ul className="small">
            {restart.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </Notice>
      )}
      <ErrorText>{action.error}</ErrorText>

      <h3 className="small">{t('plugins.here')}</h3>
      <ul className="link-list">
        {data.installed.map((p) => (
          <li key={p.name}>
            <div className="stack-tight grow">
              <strong>
                {p.title} <span className="muted small">{p.name} {p.version}</span>
              </strong>
              <span className="muted small">{t('plugins.adds', { list: adds(p.adds) })}</span>
              {p.server && !p.server_runs && (
                <span>
                  <WarnTag>{t('plugins.serverOff')}</WarnTag>
                </span>
              )}
            </div>
            <span className="tag">{t(p.source === 'installed' ? 'plugins.fromGallery' : 'plugins.shipped')}</span>
            {p.source === 'installed' && !p.removed && (
              <button type="button" className="btn btn-small btn-ghost" disabled={action.busy} aria-label={t('plugins.removeNamed', { name: p.title })} onClick={() => void remove(p)}>
                <Icon icon={Trash2} />
              </button>
            )}
          </li>
        ))}
      </ul>

      <h3 className="small">{t('plugins.gallery')}</h3>
      {!data.gallery ? (
        <p className="muted small">{t('plugins.noGallery')}</p>
      ) : (
        <>
          <p className="muted small">{t('plugins.galleryFrom', { url: data.gallery.url })}</p>
          {data.gallery.error && <ErrorText>{data.gallery.error}</ErrorText>}
          {data.gallery.problems.length > 0 && <p className="muted small">{t('plugins.galleryProblems', { n: data.gallery.problems.length })}</p>}
          {!data.gallery.error && data.gallery.plugins.length === 0 && <p className="muted small">{t('plugins.galleryEmpty')}</p>}
          <ul className="link-list">
            {data.gallery.plugins.map((p) => (
              <li key={p.name}>
                <div className="stack-tight grow">
                  <strong>
                    {p.title} <span className="muted small">{p.name} {p.version}</span>
                  </strong>
                  <span className="muted small">{p.description}</span>
                  <span className="muted small">
                    {t('plugins.adds', { list: adds(p.adds) })}
                    {p.author ? ` · ${p.author}` : ''}
                    {p.license ? ` · ${p.license}` : ''}
                  </span>
                  {p.server && (
                    <span>
                      <WarnTag>{t('plugins.hasServer')}</WarnTag>
                    </span>
                  )}
                </div>
                {p.status === 'available' || p.status === 'update' ? (
                  <button type="button" className="btn btn-small" disabled={action.busy} onClick={() => void install(p)}>
                    <Icon icon={Download} />
                    {p.status === 'update' ? t('plugins.updateTo', { version: p.version }) : t('plugins.install')}
                  </button>
                ) : (
                  <span className="tag">{t(p.status === 'shipped' ? 'plugins.shipped' : 'plugins.isInstalled')}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
