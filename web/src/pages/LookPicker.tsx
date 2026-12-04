import type { CSSProperties } from 'react';
import { ACCENT_NAMES, ACCENTS, DENSITIES, PAGE_FORMATS, type Look } from '../../../src/shared/template';
import { t, type MessageKey } from '../i18n';

/** Format, accent and density of a dashboard, with a small preview drawn in the chosen look. */
export function LookPicker(props: { look: Look; onChange: (look: Look) => void; theme: 'light' | 'dark'; preview?: boolean; disabled?: boolean }) {
  const { look, onChange, theme } = props;
  const format = look.format ?? 'panel';
  const accent = look.accent ?? 'emerald';
  const density = look.density ?? 'comfortable';
  const [accentColor, accentSoft] = ACCENTS[accent][theme];

  return (
    <div className="look-picker">
      <fieldset className="look-group" disabled={props.disabled}>
        <legend>{t('look.format')}</legend>
        <div className="choice-grid two" role="radiogroup" aria-label={t('look.format')}>
          {PAGE_FORMATS.map((f) => (
            <button key={f} type="button" role="radio" aria-checked={format === f} className="choice" onClick={() => onChange({ ...look, format: f })}>
              <span className="look-glyph" data-format={f} aria-hidden="true">
                {Array.from({ length: f === 'panel' ? 4 : 3 }, (_, i) => (
                  <i key={i} />
                ))}
              </span>
              <strong>{t(`look.format.${f}` as MessageKey)}</strong>
              <span className="muted small">{t(`look.format.${f}.hint` as MessageKey)}</span>
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset className="look-group" disabled={props.disabled}>
        <legend>{t('look.accent')}</legend>
        <div className="swatches" role="radiogroup" aria-label={t('look.accent')}>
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
        <figure className="look-preview" data-format={format} data-density={density} style={{ '--pv-accent': accentColor, '--pv-soft': accentSoft } as CSSProperties}>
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
            ) : (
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
            )}
          </div>
          <figcaption className="muted small">{t('look.preview')}</figcaption>
        </figure>
      )}
    </div>
  );
}
