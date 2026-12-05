import { useRef, useState, type FormEvent } from 'react';
import { admin, type GuideFile, type GuideImport, type TeamAdmin } from '../api';
import { currentLanguage, plural, relativeTime, t, type MessageKey } from '../i18n';
import { confirmAction, ErrorText, Notice, useAction, useLoad } from '../ui';
import {
  cleanGuidePath,
  findSkillFile,
  GUIDE_LIMITS,
  guideFileProblem,
  guideNameFrom,
  parseSkillFile,
  skillFile,
  type GuideFileProblem,
  type GuideText,
} from '../../../src/shared/skill';

/**
 * The team's guides for the assistant (Agent Skills format): the leads write
 * how to investigate a kind of question, which datasets to use, how the team
 * names things. The assistant sees each name and description and reads the
 * whole guide when a request fits it. A guide imported from a skill folder
 * brings the folder's text files, which the assistant opens one at a time.
 */

/** Saves text as a file in the person's downloads. */
function saveFile(text: string, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

const number = (n: number) => n.toLocaleString(currentLanguage());

/** Why a file was left out, in words. */
function skipReason(reason: GuideFileProblem): string {
  return t(`team.guides.skip.${reason}` as MessageKey, { max: number(GUIDE_LIMITS.fileChars) });
}

/**
 * Reads a folder the person picked as text. Hidden files, other formats and
 * files far too long are left out without reading them; the server checks
 * the rest again. A file whose text holds NUL characters is not text.
 */
async function readFolder(picked: File[]) {
  const paths = picked.map((f) => cleanGuidePath(f.webkitRelativePath || f.name));
  const skill = findSkillFile(paths);
  if (!skill) throw new Error(t('team.guides.folder.noSkill'));
  const files: { path: string; text: string }[] = [];
  const skipped: { path: string; reason: GuideFileProblem }[] = [];
  for (const [i, f] of picked.entries()) {
    const path = paths[i]!;
    if (path === skill.path) {
      files.push({ path, text: await f.text() });
      continue;
    }
    const inside = path.startsWith(skill.prefix) ? path.slice(skill.prefix.length) : '';
    // A character takes at most four bytes: a file of more bytes than that is too long whatever it holds.
    const problem = guideFileProblem(inside) ?? (f.size > GUIDE_LIMITS.fileChars * 4 ? 'too_large' : null);
    if (problem) {
      skipped.push({ path, reason: problem });
      continue;
    }
    const text = await f.text();
    if (guideFileProblem(inside, text) === 'binary') skipped.push({ path, reason: 'binary' });
    else files.push({ path, text });
  }
  const parsed = parseSkillFile(files.find((f) => f.path === skill.path)!.text);
  return { files, skipped, name: parsed.name || guideNameFrom(skill.folder ?? '') };
}

export function Guides({ team, data, reload }: { team: string; data: TeamAdmin; reload: () => Promise<void> }) {
  // null: the list; '': a new guide; a name: that guide.
  const [editing, setEditing] = useState<string | null>(null);
  /** The guide whose files are listed. */
  const [open, setOpen] = useState<string | null>(null);
  const [imported, setImported] = useState<GuideImport | null>(null);
  const action = useAction();
  const importing = useAction();
  const folder = useRef<HTMLInputElement>(null);

  const download = (name: string) =>
    void action.run(async () => {
      const g = await admin.guide(team, name);
      saveFile(skillFile(g), `${name}.SKILL.md`, 'text/markdown;charset=utf-8');
    });

  const importFolder = (picked: File[]) =>
    void importing.run(async () => {
      setImported(null);
      const read = await readFolder(picked);
      const replace = data.guides.some((g) => g.name === read.name);
      if (replace && !(await confirmAction(t('team.guides.folder.confirmReplace', { name: read.name }), { danger: true, confirm: t('team.guides.folder.replace') }))) {
        return;
      }
      const result = await admin.importGuide(team, read.files, replace);
      setImported({ ...result, skipped: [...read.skipped, ...result.skipped] });
      if (open === result.name) setOpen(null);
      await reload();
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

  const full = data.guides.length >= GUIDE_LIMITS.perTeam;
  return (
    <div className="panel">
      <div className="row spread">
        <h2>{t('team.tab.guides')}</h2>
        <span className="row">
          <input
            ref={folder}
            type="file"
            multiple
            hidden
            // Chromium, Firefox and Safari all pick a folder with this attribute (React has no name for it).
            {...{ webkitdirectory: '' }}
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (picked.length) importFolder(picked);
            }}
          />
          <button type="button" className="btn" disabled={importing.busy} onClick={() => folder.current?.click()}>
            {importing.busy ? t('team.guides.importing') : t('team.guides.importFolder')}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => setEditing('')} disabled={full}>
            {t('team.guides.new')}
          </button>
        </span>
      </div>
      <p className="muted">{t('team.guides.intro')}</p>
      <ErrorText>{importing.error}</ErrorText>
      {imported && <ImportSummary result={imported} onClose={() => setImported(null)} />}
      <ErrorText>{action.error}</ErrorText>
      {data.guides.length === 0 && <p className="muted">{t('team.guides.empty')}</p>}
      <ul className="link-list">
        {data.guides.map((g) => (
          <li key={g.name} className="guide-row">
            <div className="stack-tight grow guide-item">
              <strong>
                <code>{g.name}</code>
              </strong>
              <span>{g.description}</span>
              <span className="muted small">
                {t('team.guides.meta', { size: number(g.size), who: g.updated_by ?? '–', when: relativeTime(g.updated_at) })}
                {g.files > 0 && (
                  <>
                    {' · '}
                    {t('team.guides.filesMeta', { files: plural(g.files, 'count.files.one', 'count.files.other'), size: number(g.files_size) })}
                  </>
                )}
              </span>
            </div>
            <span className="row">
              {g.files > 0 && (
                <button type="button" className="btn btn-small btn-ghost" aria-expanded={open === g.name} onClick={() => setOpen(open === g.name ? null : g.name)}>
                  {open === g.name ? t('team.guides.hideFiles') : t('team.guides.showFiles')}
                </button>
              )}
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
            {open === g.name && <GuideFiles team={team} name={g.name} onChanged={reload} />}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What an import did: the files kept, and those left out and why. */
function ImportSummary({ result, onClose }: { result: GuideImport; onClose: () => void }) {
  const SHOWN = 12;
  const files = plural(result.files, 'count.files.one', 'count.files.other');
  return (
    <Notice tone={result.skipped.length ? 'warn' : 'good'} onClose={onClose}>
      <p>{t(result.status === 'created' ? 'team.guides.folder.created' : 'team.guides.folder.replaced', { name: result.name, files, size: number(result.characters) })}</p>
      {result.skipped.length > 0 && (
        <>
          <p>{t('team.guides.folder.skipped')}</p>
          <ul className="guide-skipped small">
            {result.skipped.slice(0, SHOWN).map((s) => (
              <li key={s.path}>
                <code>{s.path}</code>: {skipReason(s.reason)}
              </li>
            ))}
          </ul>
          {result.skipped.length > SHOWN && <p className="small">{t('team.guides.folder.more', { n: result.skipped.length - SHOWN })}</p>}
        </>
      )}
    </Notice>
  );
}

/** A guide's files: each with its size, to view (read-only), download or delete. */
function GuideFiles({ team, name, onChanged }: { team: string; name: string; onChanged: () => Promise<void> }) {
  const list = useLoad(() => admin.guideFiles(team, name), [team, name]);
  const [viewing, setViewing] = useState<(GuideFile & { body: string }) | null>(null);
  const action = useAction();
  const asked = useRef('');

  const view = (path: string) => {
    if (viewing?.path === path) {
      asked.current = '';
      setViewing(null);
      return;
    }
    asked.current = path;
    void action.run(async () => {
      const f = await admin.guideFile(team, name, path);
      // An answer for a file asked before another one is dropped.
      if (asked.current === path) setViewing(f);
    });
  };

  const remove = async (path: string) => {
    if (!(await confirmAction(t('team.guides.file.confirmDelete', { path, name }), { danger: true, confirm: t('common.delete') }))) return;
    void action.run(async () => {
      await admin.deleteGuideFile(team, name, path);
      if (viewing?.path === path) setViewing(null);
      await list.reload();
      await onChanged();
    });
  };

  return (
    <div className="guide-files">
      <p className="muted small">{t('team.guides.filesHint')}</p>
      <ErrorText small>{list.error || action.error}</ErrorText>
      {!list.data && !list.error && <p className="muted small">{t('app.loading')}</p>}
      {list.data && (
        <ul className="guide-file-list">
          {list.data.files.map((f) => (
            <li key={f.path}>
              <div className="stack-tight grow">
                <code>{f.path}</code>
                <span className="muted small">
                  {f.title && `${f.title} · `}
                  {t('team.guides.file.meta', { size: number(f.size), when: relativeTime(f.updated_at) })}
                </span>
              </div>
              <span className="row">
                <button type="button" className="btn btn-small btn-ghost" aria-expanded={viewing?.path === f.path} onClick={() => view(f.path)}>
                  {viewing?.path === f.path ? t('team.guides.file.close') : t('team.guides.file.view')}
                </button>
                <button type="button" className="btn btn-small btn-ghost" disabled={action.busy} onClick={() => void remove(f.path)}>
                  {t('team.guides.file.delete')}
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {/* Below the list, which scrolls on its own: a long file gets the room to read it. */}
      {viewing && (
        <div className="guide-file-view">
          <div className="row spread">
            <code>{viewing.path}</code>
            <span className="row">
              <button type="button" className="btn btn-small" onClick={() => saveFile(viewing.body, viewing.path.split('/').pop()!, 'text/plain;charset=utf-8')}>
                {t('team.guides.file.download')}
              </button>
              <button type="button" className="btn btn-small btn-ghost" onClick={() => view(viewing.path)}>
                {t('team.guides.file.close')}
              </button>
            </span>
          </div>
          <pre className="sel-sql" tabIndex={0} aria-label={viewing.path}>
            {viewing.body}
          </pre>
        </div>
      )}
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
      name: parsed.name || cur?.name || guideNameFrom(f.name.replace(/(\.skill)?\.md$/i, '')),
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
