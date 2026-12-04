import { useRef, useState, type FormEvent } from 'react';
import { admin, type TeamAdmin } from '../api';
import { currentLanguage, relativeTime, t } from '../i18n';
import { confirmAction, ErrorText, Notice, useAction } from '../ui';
import { GUIDE_LIMITS, parseSkillFile, skillFile, type GuideText } from '../../../src/shared/skill';

/**
 * The team's guides for the assistant (Agent Skills format): the leads write
 * how to investigate a kind of question, which datasets to use, how the team
 * names things. The assistant sees each name and description and reads the
 * whole guide when a request fits it.
 */
export function Guides({ team, data, reload }: { team: string; data: TeamAdmin; reload: () => Promise<void> }) {
  // null: the list; '': a new guide; a name: that guide.
  const [editing, setEditing] = useState<string | null>(null);
  const action = useAction();

  const download = (name: string) =>
    void action.run(async () => {
      const g = await admin.guide(team, name);
      const url = URL.createObjectURL(new Blob([skillFile(g)], { type: 'text/markdown;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${name}.SKILL.md`;
      a.click();
      URL.revokeObjectURL(url);
    });

  if (editing !== null) {
    return (
      <GuideForm
        team={team}
        name={editing}
        onDone={async () => {
          await reload();
          setEditing(null);
        }}
        onCancel={() => setEditing(null)}
      />
    );
  }

  return (
    <div className="panel">
      <div className="row spread">
        <h2>{t('team.tab.guides')}</h2>
        <button type="button" className="btn btn-primary" onClick={() => setEditing('')} disabled={data.guides.length >= GUIDE_LIMITS.perTeam}>
          {t('team.guides.new')}
        </button>
      </div>
      <p className="muted">{t('team.guides.intro')}</p>
      <ErrorText>{action.error}</ErrorText>
      {data.guides.length === 0 && <p className="muted">{t('team.guides.empty')}</p>}
      <ul className="link-list">
        {data.guides.map((g) => (
          <li key={g.name}>
            <div className="stack-tight grow guide-item">
              <strong>
                <code>{g.name}</code>
              </strong>
              <span>{g.description}</span>
              <span className="muted small">
                {t('team.guides.meta', { size: g.size.toLocaleString(currentLanguage()), who: g.updated_by ?? '–', when: relativeTime(g.updated_at) })}
              </span>
            </div>
            <span className="row">
              <button type="button" className="btn btn-small" onClick={() => setEditing(g.name)}>
                {t('team.guides.edit')}
              </button>
              <button type="button" className="btn btn-small btn-ghost" disabled={action.busy} onClick={() => download(g.name)}>
                {t('team.guides.download')}
              </button>
              <button
                type="button"
                className="btn btn-small btn-ghost"
                disabled={action.busy}
                onClick={async () => {
                  if (!(await confirmAction(t('team.guides.confirmDelete', { name: g.name }), { danger: true, confirm: t('common.delete') }))) return;
                  void action.run(async () => {
                    await admin.deleteGuide(team, g.name);
                    await reload();
                  });
                }}
              >
                {t('team.guides.delete')}
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function GuideForm({ team, name, onDone, onCancel }: { team: string; name: string; onDone: () => Promise<void>; onCancel: () => void }) {
  const isNew = name === '';
  const [form, setForm] = useState<GuideText | null>(isNew ? { name: '', description: '', body: '' } : null);
  const [note, setNote] = useState('');
  const load = useAction();
  const save = useAction();
  const file = useRef<HTMLInputElement>(null);
  const started = useRef(false);

  if (!isNew && !form && !started.current) {
    started.current = true;
    void load.run(async () => {
      const g = await admin.guide(team, name);
      setForm({ name: g.name, description: g.description, body: g.body });
    });
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    void save.run(async () => {
      if (isNew) await admin.createGuide(team, form);
      else await admin.updateGuide(team, name, form);
      await onDone();
    });
  };

  const importFile = async (f: File) => {
    const parsed = parseSkillFile(await f.text());
    setForm((cur) => ({
      name: parsed.name || cur?.name || f.name.replace(/(\.skill)?\.md$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
      description: parsed.description || cur?.description || '',
      body: parsed.body,
    }));
    setNote(t('team.guides.imported', { file: f.name }));
  };

  if (!form) {
    return (
      <div className="panel">
        <ErrorText>{load.error}</ErrorText>
        {!load.error && <p className="muted">{t('app.loading')}</p>}
        <div className="row">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            {t('common.cancel')}
          </button>
        </div>
      </div>
    );
  }

  const set = (key: keyof GuideText) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  return (
    <form className="panel" onSubmit={submit}>
      <div className="row spread">
        <h2>{isNew ? t('team.guides.new') : t('team.guides.editTitle', { name })}</h2>
        <span>
          <input
            ref={file}
            type="file"
            accept=".md,text/markdown,text/plain"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void importFile(f);
              e.target.value = '';
            }}
          />
          <button type="button" className="btn btn-small" onClick={() => file.current?.click()}>
            {t('team.guides.import')}
          </button>
        </span>
      </div>
      {note && (
        <Notice>
          <p>{note}</p>
        </Notice>
      )}
      <label className="field">
        <span>{t('team.guides.name')}</span>
        <input
          required
          maxLength={GUIDE_LIMITS.name}
          pattern="[a-z0-9]+(-[a-z0-9]+)*"
          placeholder="sales-drop"
          value={form.name}
          onChange={set('name')}
          aria-describedby="guide-name-hint"
        />
      </label>
      <p id="guide-name-hint" className="muted small">
        {t('team.guides.nameHint')}
      </p>
      <label className="field">
        <span>{t('team.guides.description')}</span>
        <input
          required
          maxLength={GUIDE_LIMITS.description}
          placeholder={t('team.guides.descriptionPlaceholder')}
          value={form.description}
          onChange={set('description')}
          aria-describedby="guide-description-hint"
        />
      </label>
      <p id="guide-description-hint" className="muted small">
        {t('team.guides.descriptionHint')}
      </p>
      <label className="field">
        <span>{t('team.guides.body')}</span>
        <textarea
          className="guide-body"
          required
          rows={16}
          maxLength={GUIDE_LIMITS.body}
          placeholder={t('team.guides.bodyPlaceholder')}
          value={form.body}
          onChange={set('body')}
        />
        <span className="muted small">{t('team.guides.count', { n: form.body.length.toLocaleString(currentLanguage()), max: GUIDE_LIMITS.body.toLocaleString(currentLanguage()) })}</span>
      </label>
      <ErrorText>{save.error}</ErrorText>
      <div className="row end">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          {t('common.cancel')}
        </button>
        <button type="submit" className="btn btn-primary" disabled={save.busy}>
          {save.busy ? t('team.guides.saving') : t('common.save')}
        </button>
      </div>
    </form>
  );
}
