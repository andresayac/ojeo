import { useEffect, useState, type CSSProperties } from 'react';
import { PLATFORM_SYSTEM, themeColors } from '../../../src/shared/design';
import { ACCENT_NAMES, ACCENTS, DENSITIES, PAGE_FORMATS, type Look, type PageFormat } from '../../../src/shared/template';
import { api, type DesignChoices, type DesignSystemInfo } from '../api';
import { t, type MessageKey } from '../i18n';

/** The design systems a team's dashboards can pick, loaded once while active; null until they come (or if they cannot). */
export function useDesignChoices(active: boolean): DesignChoices | null {
  const [choices, setChoices] = useState<DesignChoices | null>(null);
  useEffect(() => {
    if (!active || choices) return;
    let live = true;
    api.designSystems().then(
      (r) => live && setChoices(r),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [active, choices]);
  return choices;
}

/** The design system a look is drawn with: the one it names, else the team's; null for the platform's look. */
export function designOf(look: Look, choices: DesignChoices | null): DesignSystemInfo | null {
  if (!choices || look.design === PLATFORM_SYSTEM) return null;
  const find = (id: string | null | undefined) => (id ? (choices.systems.find((s) => s.id === id) ?? null) : null);
  return find(look.design) ?? find(choices.default);
}

/** Marks in each format's small glyph: cards of a panel, lines of a document, screens of a story, the stage of a summary. */
const GLYPH_MARKS: Record<PageFormat, number> = { panel: 4, report: 3, story: 2, short: 2 };

/** Format, design system, accent and density of a dashboard, with a small preview drawn in the chosen look. */
export function LookPicker(props: {
  look: Look;
  onChange: (look: Look) => void;
  theme: 'light' | 'dark';
  /** The organization's design systems; without any, there is nothing to pick. */
  designs?: DesignChoices | null;
  preview?: boolean;
  disabled?: boolean;
}) {
  const { look, onChange, theme } = props;
  const designs = props.designs ?? null;
  const format = look.format ?? 'panel';
  const density = look.density ?? 'comfortable';
  const system = designOf(look, designs);
  const systemColors = system ? themeColors(system.tokens, theme) : null;
  // Under a design system, its own accent is the default; else emerald.
  const accent = look.accent ?? (system ? null : 'emerald');
  const [accentColor, accentSoft] = look.accent ? ACCENTS[look.accent][theme] : systemColors ? [systemColors.accent, systemColors.accentSoft] : ACCENTS.emerald[theme];
  const teamDefault = designs?.default ? designs.systems.find((s) => s.id === designs.default) : undefined;

  return (
    <div className="look-picker">
      <fieldset className="look-group" disabled={props.disabled}>
        <legend>{t('look.format')}</legend>
        <div className="choice-grid two" role="radiogroup" aria-label={t('look.format')}>
          {PAGE_FORMATS.map((f) => (
            <button key={f} type="button" role="radio" aria-checked={format === f} className="choice" onClick={() => onChange({ ...look, format: f })}>
              <span className="look-glyph" data-format={f} aria-hidden="true">
                {Array.from({ length: GLYPH_MARKS[f] }, (_, i) => (
                  <i key={i} />
                ))}
              </span>
              <strong>{t(`look.format.${f}` as MessageKey)}</strong>
              <span className="muted small">{t(`look.format.${f}.hint` as MessageKey)}</span>
            </button>
          ))}
        </div>
      </fieldset>

      {designs && designs.systems.length > 0 && (
        <fieldset className="look-group" disabled={props.disabled}>
          <legend>{t('look.design')}</legend>
          <label className="field">
            <span className="sr-only">{t('look.design')}</span>
            <select
              value={look.design ?? ''}
              onChange={(e) => {
                const { design: _old, ...rest } = look;
                onChange(e.target.value ? { ...rest, design: e.target.value } : rest);
              }}
            >
              <option value="">{teamDefault ? t('look.design.team', { name: teamDefault.name }) : t('look.design.teamNone')}</option>
              {designs.systems.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
              <option value={PLATFORM_SYSTEM}>{t('look.design.platform')}</option>
            </select>
          </label>
          <p className="muted small">{t('look.design.hint')}</p>
        </fieldset>
      )}

      <fieldset className="look-group" disabled={props.disabled}>
        <legend>{t('look.accent')}</legend>
        <div className="swatches" role="radiogroup" aria-label={t('look.accent')}>
          {system && systemColors && (
            <button
              type="button"
              role="radio"
              aria-checked={accent === null}
              className="swatch-choice"
              title={t('look.accent.system', { name: system.name })}
              onClick={() => {
                const { accent: _old, ...rest } = look;
                onChange(rest);
              }}
            >
              <span className="swatch-dot" style={{ background: systemColors.accent }} aria-hidden="true" />
              <span>{t('look.accent.system', { name: system.name })}</span>
            </button>
          )}
          {ACCENT_NAMES.map((a) => (
            <button
              key={a}
              type="button"
              role="radio"
              aria-checked={accent === a}
              className="swatch-choice"
              title={t(`look.accent.${a}` as MessageKey)}
              onClick={() => onChange({ ...look, accent: a })}
            >
              <span className="swatch-dot" style={{ background: ACCENTS[a][theme][0] }} aria-hidden="true" />
              <span>{t(`look.accent.${a}` as MessageKey)}</span>
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset className="look-group" disabled={props.disabled}>
        <legend>{t('look.density')}</legend>
        <div className="seg" role="radiogroup" aria-label={t('look.density')}>
          {DENSITIES.map((d) => (
            <button key={d} type="button" role="radio" aria-checked={density === d} aria-pressed={density === d} onClick={() => onChange({ ...look, density: d })}>
              {t(`look.density.${d}` as MessageKey)}
            </button>
          ))}
        </div>
      </fieldset>

      {props.preview !== false && (
        <figure
          className="look-preview"
          data-format={format}
          data-density={density}
          data-cards={system?.tokens.cards ?? 'border'}
          style={
            {
              '--pv-accent': accentColor,
              '--pv-soft': accentSoft,
              '--pv-radius': `${system?.tokens.radius ?? 8}px`,
            } as CSSProperties
          }
        >
          <div className="pv-page" aria-hidden="true">
            {format === 'panel' ? (
              <>
                <div className="pv-kpi" />
                <div className="pv-kpi" />
                <div className="pv-kpi" />
                <div className="pv-chart wide">
                  {[46, 70, 58, 88, 64, 76].map((h, i) => (
                    <span key={i} style={{ height: `${h}%` }} />
                  ))}
                </div>
                <div className="pv-table">
                  <i />
                  <i />
                  <i />
                  <i />
                </div>
              </>
            ) : format === 'report' ? (
              <>
                <div className="pv-heading" />
                <div className="pv-text" />
                <div className="pv-text short" />
                <div className="pv-chart">
                  {[52, 74, 60, 90, 68].map((h, i) => (
                    <span key={i} style={{ height: `${h}%` }} />
                  ))}
                </div>
                <div className="pv-text" />
                <div className="pv-text short" />
              </>
            ) : format === 'story' ? (
              <>
                <div className="pv-heading" />
                <div className="pv-text" />
                <div className="pv-chart">
                  {[40, 58, 52, 76, 94].map((h, i) => (
                    <span key={i} style={{ height: `${h}%` }} />
                  ))}
                </div>
                <div className="pv-heading next" />
              </>
            ) : (
              <>
                <div className="pv-steps">
                  <i className="done" />
                  <i className="on" />
                  <i />
                  <i />
                </div>
                <div className="pv-heading" />
                <div className="pv-big" />
                <div className="pv-text short" />
                <div className="pv-controls">
                  <i />
                  <i />
                  <i />
                </div>
              </>
            )}
          </div>
          <figcaption className="muted small">{t('look.preview')}</figcaption>
        </figure>
      )}
    </div>
  );
}
