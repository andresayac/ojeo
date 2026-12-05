import { useState, type FormEvent } from 'react';
import { admin, type AiProvider, type AiUsage } from '../api';
import { t } from '../i18n';
import { confirmAction, ErrorText, formatDate, formatUsd, Notice, useAction, useLoad } from '../ui';

/** Services that speak the OpenAI API: a click fills in the address; the model is the admin's to name. */
const PRESETS: { label: string; url: string; model: string }[] = [
  { label: 'OpenAI', url: 'https://api.openai.com/v1', model: 'gpt-…' },
  { label: 'Google Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-…' },
  { label: 'Mistral', url: 'https://api.mistral.ai/v1', model: 'mistral-large-latest' },
  { label: 'DeepSeek', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenRouter', url: 'https://openrouter.ai/api/v1', model: 'vendor/model' },
  { label: 'Ollama', url: 'http://localhost:11434/v1', model: 'llama3.3' },
];

/**
 * The organization's assistant: Claude through Anthropic's API, or a model
 * behind an OpenAI-compatible API; its key (stored encrypted, never shown
 * again), the model, and how much each team may spend per month.
 */
export function AssistantSettings({ org }: { org: string }) {
  const { data, error, reload } = useLoad(() => admin.organizationAi(org), [org]);
  const action = useAction();
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [provider, setProvider] = useState<AiProvider | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  const [priceIn, setPriceIn] = useState<string | null>(null);
  const [priceOut, setPriceOut] = useState<string | null>(null);
  const [placeholder, setPlaceholder] = useState('');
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

  const providerValue: AiProvider = provider ?? data.provider ?? 'anthropic';
  const other = providerValue === 'openai';
  // Changing provider starts its fields over: a key, a model and an address belong to one provider.
  const switched = provider !== null && provider !== data.provider;
  // A Claude model the platform no longer offers is not among the choices: the admin picks one of them.
  const modelValue = model ?? (switched ? (other ? '' : (data.models[0]?.id ?? '')) : data.model_retired ? '' : data.model);
  const baseUrlValue = baseUrl ?? (switched ? '' : (data.base_url ?? ''));
  const priceInValue = priceIn ?? (switched || data.price_input === null ? '' : String(data.price_input));
  const priceOutValue = priceOut ?? (switched || data.price_output === null ? '' : String(data.price_output));
  const limitValue = limit ?? String(data.team_monthly_limit_usd);
  const askKey = !data.configured || replacing || switched;

  const reset = () => {
    setKey('');
    setReplacing(false);
    setProvider(null);
    setModel(null);
    setBaseUrl(null);
    setPriceIn(null);
    setPriceOut(null);
    setLimit(null);
  };

  const save = (e: FormEvent) => {
    e.preventDefault();
    setNotice('');
    void action.run(async () => {
      await admin.saveOrganizationAi(org, {
        provider: providerValue,
        ...(key.trim() ? { api_key: key.trim() } : {}),
        model: modelValue.trim(),
        team_monthly_limit_usd: Number(limitValue),
        ...(other
          ? {
              base_url: baseUrlValue.trim(),
              price_input: priceInValue.trim() === '' ? null : Number(priceInValue),
              price_output: priceOutValue.trim() === '' ? null : Number(priceOutValue),
            }
          : {}),
      });
      const checked = key.trim() || other;
      reset();
      setNotice(checked ? t('ai.keyChecked') : t('ai.saved'));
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
      {data.configured && data.key_hint && !switched && (
        <p>{t('ai.keySaved', { hint: data.key_hint, when: data.updated_at ? formatDate(data.updated_at) : '' })}</p>
      )}
      <form className="stack" onSubmit={save}>
        <div className="seg" role="radiogroup" aria-label={t('ai.provider')}>
          {(['anthropic', 'openai'] as const).map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={providerValue === p}
              onClick={() => setProvider(p === data.provider ? null : p)}
            >
              {t(p === 'anthropic' ? 'ai.provider.anthropic' : 'ai.provider.openai')}
            </button>
          ))}
        </div>
        {other && (
          <>
            <p className="muted small">{t('ai.provider.openaiIntro')}</p>
            <div className="row wrap" role="group" aria-label={t('ai.presets')}>
              {PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className={`btn btn-small${baseUrlValue === p.url ? ' is-on' : ''}`}
                  aria-pressed={baseUrlValue === p.url}
                  onClick={() => {
                    setBaseUrl(p.url);
                    setPlaceholder(p.model);
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="row">
              <label className="field grow">
                <span>{t('ai.baseUrl')}</span>
                <input required spellCheck={false} placeholder="https://api.openai.com/v1" value={baseUrlValue} onChange={(e) => setBaseUrl(e.target.value)} />
              </label>
              <label className="field">
                <span>{t('ai.modelName')}</span>
                <input required spellCheck={false} placeholder={placeholder || 'gpt-…'} value={modelValue} onChange={(e) => setModel(e.target.value)} />
              </label>
            </div>
          </>
        )}
        {askKey && (
          <label className="field">
            <span>{t(other ? 'ai.keyOther' : 'ai.key')}</span>
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              required={!other && (!data.configured || switched)}
              value={key}
              placeholder={other ? 'sk-…' : 'sk-ant-…'}
              onChange={(e) => setKey(e.target.value)}
            />
            <span className="muted small">{t(other ? 'ai.keyHintOther' : 'ai.keyHint')}</span>
          </label>
        )}
        {!other && data.model_retired && !switched && (
          <Notice tone="warn" live={false}>
            <p>{t('ai.modelRetired', { model: data.model })}</p>
          </Notice>
        )}
        {other && (
          <div className="row">
            <label className="field">
              <span>{t('ai.priceInput')}</span>
              <input type="number" min={0} step="any" value={priceInValue} onChange={(e) => setPriceIn(e.target.value)} />
            </label>
            <label className="field">
              <span>{t('ai.priceOutput')}</span>
              <input type="number" min={0} step="any" value={priceOutValue} onChange={(e) => setPriceOut(e.target.value)} />
            </label>
            <p className="muted small grow">{t('ai.pricesHint')}</p>
          </div>
        )}
        <div className="row">
          {!other && (
            <label className="field">
              <span>{t('ai.model')}</span>
              <select value={modelValue} onChange={(e) => setModel(e.target.value)} required>
                {data.model_retired && !switched && (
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
          )}
          <label className="field">
            <span>{t('ai.defaultLimit')}</span>
            <input type="number" min={0} step={1} required value={limitValue} onChange={(e) => setLimit(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-primary field-button" disabled={action.busy}>
            {data.configured ? t('common.save') : t('ai.turnOn')}
          </button>
          {data.configured && !replacing && !switched && (
            <button type="button" className="btn field-button" onClick={() => setReplacing(true)}>
              {t('ai.replaceKey')}
            </button>
          )}
          {data.configured && (replacing || switched) && (
            <button type="button" className="btn field-button" onClick={reset}>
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
