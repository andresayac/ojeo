import { useState, type FormEvent } from 'react';
import { admin, type AiUsage } from '../api';
import { t } from '../i18n';
import { confirmAction, ErrorText, formatDate, formatUsd, Notice, useAction, useLoad } from '../ui';

/**
 * The organization's assistant: its API key (stored encrypted, never shown
 * again), the model, and how much each team may spend per month.
 */
export function AssistantSettings({ org }: { org: string }) {
  const { data, error, reload } = useLoad(() => admin.organizationAi(org), [org]);
  const action = useAction();
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [model, setModel] = useState<string | null>(null);
  const [limit, setLimit] = useState<string | null>(null);
  const [teamLimits, setTeamLimits] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');

  if (error) {
    return (
      <div className="panel">
        <h2>{t('ai.title')}</h2>
        <ErrorText>{error}</ErrorText>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="panel">
        <h2>{t('ai.title')}</h2>
        <p className="muted">{t('app.loading')}</p>
      </div>
    );
  }

  // A model the platform no longer offers is not among the choices: the admin picks one of them.
  const modelValue = model ?? (data.model_retired ? '' : data.model);
  const limitValue = limit ?? String(data.team_monthly_limit_usd);

  const save = (e: FormEvent) => {
    e.preventDefault();
    setNotice('');
    void action.run(async () => {
      await admin.saveOrganizationAi(org, {
        ...(key.trim() ? { api_key: key.trim() } : {}),
        model: modelValue,
        team_monthly_limit_usd: Number(limitValue),
      });
      setKey('');
      setReplacing(false);
      setModel(null);
      setLimit(null);
      setNotice(key.trim() ? t('ai.keyChecked') : t('ai.saved'));
      await reload();
    });
  };

  const remove = async () => {
    if (!(await confirmAction(t('ai.confirmRemove'), { danger: true, confirm: t('common.remove') }))) return;
    setNotice('');
    void action.run(async () => {
      await admin.removeOrganizationAi(org);
      await reload();
    });
  };

  const saveTeam = (team: string) => {
    const raw = (teamLimits[team] ?? '').trim();
    void action.run(async () => {
      await admin.setTeamAiLimit(org, team, raw === '' ? null : Number(raw));
      setTeamLimits(({ [team]: _gone, ...rest }) => rest);
      await reload();
    });
  };

  return (
    <div className="panel">
      <h2>{t('ai.title')}</h2>
      <p className="muted">{t('ai.intro')}</p>
      {data.configured && data.key_hint && (
        <p>{t('ai.keySaved', { hint: data.key_hint, when: data.updated_at ? formatDate(data.updated_at) : '' })}</p>
      )}
      <form className="stack" onSubmit={save}>
        {(!data.configured || replacing) && (
          <label className="field">
            <span>{t('ai.key')}</span>
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              required={!data.configured}
              value={key}
              placeholder="sk-ant-…"
              onChange={(e) => setKey(e.target.value)}
            />
            <span className="muted small">{t('ai.keyHint')}</span>
          </label>
        )}
        {data.model_retired && (
          <Notice tone="warn" live={false}>
            <p>{t('ai.modelRetired', { model: data.model })}</p>
          </Notice>
        )}
        <div className="row">
          <label className="field">
            <span>{t('ai.model')}</span>
            <select value={modelValue} onChange={(e) => setModel(e.target.value)} required>
              {data.model_retired && (
                <option value="" disabled>
                  {t('ai.modelRetired.choose')}
                </option>
              )}
              {data.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{t('ai.defaultLimit')}</span>
            <input type="number" min={0} step={1} required value={limitValue} onChange={(e) => setLimit(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-primary field-button" disabled={action.busy}>
            {data.configured ? t('common.save') : t('ai.turnOn')}
          </button>
          {data.configured && !replacing && (
            <button type="button" className="btn field-button" onClick={() => setReplacing(true)}>
              {t('ai.replaceKey')}
            </button>
          )}
          {data.configured && replacing && (
            <button
              type="button"
              className="btn field-button"
              onClick={() => {
                setReplacing(false);
                setKey('');
              }}
            >
              {t('common.cancel')}
            </button>
          )}
          {data.configured && (
            <button type="button" className="btn btn-ghost field-button" onClick={remove} disabled={action.busy}>
              {t('ai.removeKey')}
            </button>
          )}
        </div>
      </form>
      {notice && (
        <Notice tone="good">
          <p>{notice}</p>
        </Notice>
      )}
      <ErrorText>{action.error}</ErrorText>
      <p className="muted small">{t('ai.fallbackNote')}</p>

      {data.configured && (
        <>
          <h3 className="subhead">{t('ai.usageTitle')}</h3>
          <div className="table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>{t('ai.team')}</th>
                  <th>{t('ai.used')}</th>
                  <th>{t('ai.limit')}</th>
                  <th>
                    <span className="sr-only">{t('common.save')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.teams.map((team) => (
                  <tr key={team.team}>
                    <td>{team.name}</td>
                    <td>{formatUsd(team.used_usd)}</td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        aria-label={t('ai.limitFor', { team: team.name })}
                        placeholder={t('ai.limitDefault', { limit: formatUsd(data.team_monthly_limit_usd) })}
                        value={teamLimits[team.team] ?? (team.limit_usd === null ? '' : String(team.limit_usd))}
                        onChange={(e) => setTeamLimits({ ...teamLimits, [team.team]: e.target.value })}
                      />
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-small"
                        disabled={action.busy || teamLimits[team.team] === undefined}
                        onClick={() => saveTeam(team.team)}
                      >
                        {t('common.save')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">{t('ai.limitHint')}</p>
        </>
      )}
    </div>
  );
}

/** What a team spent on the assistant this month, for its leads. */
export function AssistantUsage({ usage }: { usage: AiUsage }) {
  return (
    <p className="muted small">
      {usage.enabled
        ? t('ai.teamUsage', { used: formatUsd(usage.used_usd), limit: formatUsd(usage.limit_usd) })
        : t('ai.teamOff')}
    </p>
  );
}
