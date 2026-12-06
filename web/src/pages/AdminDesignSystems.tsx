import { useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { ImagePlus, Pencil, Plus, Puzzle, Trash2, X } from 'lucide-react';
import {
  accentProblem,
  contrast,
  DESIGN_CARDS,
  DESIGN_DISPLAYS,
  DESIGN_FONTS,
  DESIGN_RADII,
  DESIGN_TABLES,
  designVariables,
  hexColor,
  MAX_PALETTE,
  MIN_PALETTE,
  PLATFORM_DESIGN,
  SURFACES,
} from '../../../src/shared/design';
import { admin, type DesignSuggestion, type DesignSystem, type DesignTokens, type PluginTheme } from '../api';
import { currentLanguage, plural, t, type MessageKey } from '../i18n';
import { confirmAction, ErrorText, Icon, useAction, WarnTag } from '../ui';

/**
 * The organization's design systems: colors, type and component styles its
 * dashboards are drawn with. Each team picks one as its default (in the
 * team's settings) and a dashboard may pick another in its look.
 */
export function DesignSystemsSetting({
  org,
  systems,
  themes = [],
  reload,
}: {
  org: string;
  systems: DesignSystem[];
  /** Themes plugins offer: added as a design system of the organization, a copy it can change. */
  themes?: PluginTheme[];
  reload: () => Promise<void> | void;
}) {
  const action = useAction();
  // The system being edited: a new one (id null) or one of the list.
  const [editing, setEditing] = useState<{ id: string | null; name: string; tokens: DesignTokens } | null>(null);
  // A style read from a picture: what the assistant saw, and the picture, beside the editor to compare.
  const [reference, setReference] = useState<{ suggestion: DesignSuggestion; picture: string } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const fromImage = (file: File) =>
    void action.run(async () => {
      const suggestion = await admin.designFromImage(org, file, currentLanguage());
      // Shown as a data address: the page's policy takes no blob: images.
      const picture = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error('The picture could not be read.'));
        reader.readAsDataURL(file);
      });
      setReference({ suggestion, picture });
      setEditing({ id: null, name: suggestion.name, tokens: suggestion.tokens });
    });
  const stopEditing = () => {
    setReference(null);
    setEditing(null);
  };

  const remove = async (s: DesignSystem) => {
    const message = s.teams.length ? t('ds.confirmDeleteUsed', { name: s.name, teams: s.teams.join(', ') }) : t('ds.confirmDelete', { name: s.name });
    if (!(await confirmAction(message, { danger: true, confirm: t('ds.delete') }))) return;
    void action.run(async () => {
      await admin.deleteDesignSystem(org, s.id);
      await reload();
    });
  };

  return (
    <div className="panel">
      <h2>{t('ds.title')}</h2>
      <p className="muted">{t('ds.intro')}</p>
      {systems.length > 0 && (
        <ul className="ds-list">
          {systems.map((s) => (
            <li key={s.id}>
              <Swatches tokens={s.tokens} />
              <div className="ds-list-text">
                <strong>{s.name}</strong>
                <span className="muted small">
                  <code>{s.id}</code> · {s.teams.length ? t('ds.usedBy', { teams: s.teams.join(', ') }) : t('ds.unused')}
                </span>
              </div>
              <div className="row">
                <button type="button" className="btn btn-small" disabled={action.busy || editing !== null} onClick={() => setEditing({ id: s.id, name: s.name, tokens: s.tokens })}>
                  <Icon icon={Pencil} />
                  {t('ds.edit')}
                </button>
                <button type="button" className="btn btn-small btn-ghost" disabled={action.busy || editing !== null} aria-label={t('ds.deleteNamed', { name: s.name })} onClick={() => void remove(s)}>
                  <Icon icon={Trash2} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {themes.length > 0 && !editing && (
        <div className="stack-tight">
          <h3 className="small">{t('ds.fromPlugins')}</h3>
          <p className="muted small">{t('ds.fromPlugins.hint')}</p>
          <ul className="ds-list">
            {themes.map((theme) => (
              <li key={`${theme.plugin}/${theme.id}`}>
                <Swatches tokens={theme.tokens} />
                <div className="ds-list-text">
                  <strong>{theme.name}</strong>
                  <span className="muted small">
                    {theme.description ? `${theme.description} · ` : ''}
                    {t('ds.fromPlugin', { plugin: theme.plugin_title })}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={action.busy}
                  aria-label={t('ds.addThemeNamed', { name: theme.name })}
                  onClick={() => setEditing({ id: null, name: systems.some((s) => s.name === theme.name) ? `${theme.name} 2` : theme.name, tokens: theme.tokens })}
                >
                  <Icon icon={Puzzle} />
                  {t('ds.addTheme')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {editing && reference && (
        <div className="ds-reference">
          <img src={reference.picture} alt={t('ds.fromImage.picture')} />
          <div className="stack-tight">
            <strong className="small">{t('ds.fromImage.read')}</strong>
            {reference.suggestion.notes && <p className="small">{reference.suggestion.notes}</p>}
            {reference.suggestion.fixed.includes('accent_contrast') && <WarnTag>{t('ds.fromImage.darkened')}</WarnTag>}
            {reference.suggestion.fixed.includes('palette') && <p className="muted small">{t('ds.fromImage.palette')}</p>}
            <p className="muted small">{t('ds.fromImage.review')}</p>
          </div>
        </div>
      )}
      {editing ? (
        <DesignEditor
          key={editing.id ?? (reference ? `image-${reference.picture}` : 'new')}
          initial={editing}
          busy={action.busy}
          onCancel={stopEditing}
          onSave={(input) =>
            void action.run(async () => {
              await admin.saveDesignSystem(org, editing.id, input);
              stopEditing();
              await reload();
            })
          }
        />
      ) : (
        <div className="row">
          <button type="button" className="btn btn-small" disabled={action.busy} onClick={() => setEditing({ id: null, name: '', tokens: { ...PLATFORM_DESIGN, palette: [...PLATFORM_DESIGN.palette] } })}>
            <Icon icon={Plus} />
            {t('ds.new')}
          </button>
          <button type="button" className="btn btn-small" disabled={action.busy} onClick={() => picker.current?.click()} title={t('ds.fromImage.hint')}>
            <Icon icon={ImagePlus} />
            {action.busy ? t('ds.fromImage.reading') : t('ds.fromImage')}
          </button>
          <input
            ref={picker}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) fromImage(file);
            }}
          />
          <span className="muted small">{t('ds.fromImage.hint')}</span>
        </div>
      )}
      <ErrorText>{action.error}</ErrorText>
    </div>
  );
}

/** The accent and the chart colors of a system, as dots. */
function Swatches({ tokens }: { tokens: DesignTokens }) {
  return (
    <span className="ds-swatches" aria-hidden="true">
      <i className="ds-swatch-accent" style={{ background: tokens.accent }} />
      {tokens.palette.map((c) => (
        <i key={c} style={{ background: c }} />
      ))}
    </span>
  );
}

const ratio = (n: number) => `${n.toFixed(1)}:1`;

/** A radio group of buttons, one per choice. */
function Choices<T extends string | number>(props: { label: string; value: T; choices: readonly T[]; text: (c: T) => string; onChange: (c: T) => void }) {
  return (
    <div className="field">
      <span>{props.label}</span>
      <div className="seg" role="radiogroup" aria-label={props.label}>
        {props.choices.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={props.value === c} onClick={() => props.onChange(c)}>
            {props.text(c)}
          </button>
        ))}
      </div>
    </div>
  );
}

function DesignEditor(props: {
  initial: { id: string | null; name: string; tokens: DesignTokens };
  busy: boolean;
  onCancel: () => void;
  onSave: (input: { name: string; tokens: DesignTokens }) => void;
}) {
  const [name, setName] = useState(props.initial.name);
  const [tokens, setTokens] = useState<DesignTokens>(props.initial.tokens);
  // What is typed in the color boxes, valid or not yet.
  const [accentText, setAccentText] = useState(props.initial.tokens.accent);
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const set = (patch: Partial<DesignTokens>) => setTokens((now) => ({ ...now, ...patch }));
  const problem = accentProblem(tokens.accent);
  const accentValid = hexColor(accentText) === tokens.accent;
  const repeated = new Set(tokens.palette).size !== tokens.palette.length;
  const canSave = name.trim() !== '' && !problem && accentValid && !repeated;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (canSave) props.onSave({ name: name.trim(), tokens });
  };
  const setColor = (i: number, value: string) => {
    const color = hexColor(value);
    if (color) set({ palette: tokens.palette.map((c, j) => (j === i ? color : c)) });
  };

  return (
    <form className="ds-editor" onSubmit={submit} aria-label={props.initial.id ? t('ds.editing', { name: props.initial.name }) : t('ds.new')}>
      <div className="ds-editor-fields stack">
        <label className="field">
          <span>{t('ds.name')}</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required placeholder={t('ds.namePlaceholder')} />
        </label>

        <div className="field">
          <span>{t('ds.accent')}</span>
          <div className="row">
            <input
              type="color"
              className="ds-color"
              value={tokens.accent}
              aria-label={t('ds.accent')}
              onChange={(e) => {
                set({ accent: e.target.value });
                setAccentText(e.target.value);
              }}
            />
            <input
              className="ds-hex"
              value={accentText}
              spellCheck={false}
              aria-label={t('ds.accentHex')}
              onChange={(e) => {
                setAccentText(e.target.value);
                const color = hexColor(e.target.value);
                if (color) set({ accent: color });
              }}
            />
          </div>
          {!accentValid ? (
            <ErrorText small>{t('ds.hexInvalid')}</ErrorText>
          ) : problem ? (
            <WarnTag>{t('ds.accentLight', { ratio: ratio(problem.contrast) })}</WarnTag>
          ) : (
            <span className="muted small">{t('ds.accentOk', { ratio: ratio(contrast(tokens.accent, SURFACES.light.surface)) })}</span>
          )}
        </div>

        <fieldset className="ds-palette">
          <legend>{t('ds.palette')}</legend>
          <ol>
            {tokens.palette.map((c, i) => (
              <li key={i}>
                <input type="color" className="ds-color" value={c} aria-label={t('ds.paletteColor', { n: i + 1 })} onChange={(e) => setColor(i, e.target.value)} />
                {tokens.palette.length > MIN_PALETTE && (
                  <button
                    type="button"
                    className="btn btn-icon btn-ghost btn-small"
                    aria-label={t('ds.paletteRemove', { n: i + 1 })}
                    onClick={() => set({ palette: tokens.palette.filter((_, j) => j !== i) })}
                  >
                    <Icon icon={X} />
                  </button>
                )}
              </li>
            ))}
          </ol>
          <div className="row">
            {tokens.palette.length < MAX_PALETTE && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => set({ palette: [...tokens.palette, PLATFORM_DESIGN.palette.find((c) => !tokens.palette.includes(c)) ?? '#808080'] })}
              >
                <Icon icon={Plus} />
                {t('ds.paletteAdd')}
              </button>
            )}
            <button type="button" className="btn btn-small btn-ghost" onClick={() => set({ palette: [...PLATFORM_DESIGN.palette] })}>
              {t('ds.paletteReset')}
            </button>
          </div>
          <span className="muted small">{repeated ? <WarnTag>{t('ds.paletteRepeated')}</WarnTag> : plural(tokens.palette.length, 'ds.paletteCount.one', 'ds.paletteCount.other')}</span>
        </fieldset>

        <label className="field">
          <span>{t('ds.font')}</span>
          <select value={tokens.font} onChange={(e) => set({ font: e.target.value as DesignTokens['font'] })}>
            {DESIGN_FONTS.map((f) => (
              <option key={f} value={f}>
                {t(`ds.font.${f}` as MessageKey)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('ds.display')}</span>
          <select value={tokens.display} onChange={(e) => set({ display: e.target.value as DesignTokens['display'] })}>
            {DESIGN_DISPLAYS.map((f) => (
              <option key={f} value={f}>
                {t(`ds.display.${f}` as MessageKey)}
              </option>
            ))}
          </select>
        </label>
        <Choices label={t('ds.radius')} value={tokens.radius} choices={DESIGN_RADII} text={(r) => `${r} px`} onChange={(radius) => set({ radius })} />
        <Choices label={t('ds.cards')} value={tokens.cards} choices={DESIGN_CARDS} text={(c) => t(`ds.cards.${c}` as MessageKey)} onChange={(cards) => set({ cards })} />
        <Choices label={t('ds.tables')} value={tokens.tables} choices={DESIGN_TABLES} text={(c) => t(`ds.tables.${c}` as MessageKey)} onChange={(tables) => set({ tables })} />
      </div>

      <div className="ds-editor-preview stack">
        <div className="seg" role="radiogroup" aria-label={t('ds.previewTheme')}>
          {(['light', 'dark'] as const).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => setMode(m)}>
              {t(`ds.theme.${m}` as MessageKey)}
            </button>
          ))}
        </div>
        <DesignPreview tokens={tokens} mode={mode} />
      </div>

      <div className="row ds-editor-actions">
        <button type="submit" className="btn btn-primary btn-small" disabled={props.busy || !canSave}>
          {props.initial.id ? t('ds.save') : t('ds.create')}
        </button>
        <button type="button" className="btn btn-small btn-ghost" onClick={props.onCancel}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}

/** A small dashboard drawn with the tokens: title, figures, a chart in the series colors and a table. */
export function DesignPreview({ tokens, mode }: { tokens: DesignTokens; mode: 'light' | 'dark' }) {
  const vars = designVariables(tokens, mode, true) as CSSProperties;
  const bars = [62, 84, 48, 92, 70, 56, 78, 40];
  return (
    <figure className="ds-preview" data-theme={mode} data-cards={tokens.cards} data-tables={tokens.tables} style={vars} aria-label={t('ds.preview')}>
      <div className="ds-pv-title">{t('ds.pv.title')}</div>
      <div className="ds-pv-kpis">
        <div className="ds-pv-card">
          <span className="ds-pv-label">{t('ds.pv.sales')}</span>
          <strong className="ds-pv-value">1.24M</strong>
          <span className="ds-pv-chip">+8.4 %</span>
        </div>
        <div className="ds-pv-card">
          <span className="ds-pv-label">{t('ds.pv.orders')}</span>
          <strong className="ds-pv-value">8,431</strong>
        </div>
        <div className="ds-pv-card">
          <span className="ds-pv-label">{t('ds.pv.margin')}</span>
          <strong className="ds-pv-value">32 %</strong>
        </div>
      </div>
      <div className="ds-pv-card ds-pv-chart" aria-hidden="true">
        {tokens.palette.map((_, i) => (
          <span key={i} style={{ height: `${bars[i]}%`, background: `var(--s${i + 1})` }} />
        ))}
      </div>
      <div className="ds-pv-card">
        <table className="ds-pv-table">
          <thead>
            <tr>
              <th>{t('ds.pv.region')}</th>
              <th className="num">{t('ds.pv.sales')}</th>
            </tr>
          </thead>
          <tbody>
            {(['north', 'south', 'east', 'west'] as const).map((r, i) => (
              <tr key={r}>
                <td>{t(`ds.pv.${r}` as MessageKey)}</td>
                <td className="num">{['412K', '355K', '287K', '186K'][i]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}
