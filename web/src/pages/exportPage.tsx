import { useState } from 'react';
import { t } from '../i18n';

/** Prints the page: the browser saves it as a PDF. Controls are left out by the print style sheet. */
export function printPage() {
  window.print();
}

export function downloadDataUrl(url: string, filename: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** A file name from a dashboard's name and today's date. */
export function exportName(name: string, extension: string) {
  return `${name.replace(/[^\w.-]+/g, '-')}-${new Date().toISOString().slice(0, 10)}.${extension}`;
}

/**
 * Downloads of a dashboard as it looks with its filters: the page as a PDF or
 * an image, and each data source as CSV.
 */
export function ExportMenu(props: {
  sources: { id: string; label: string }[];
  onCsv: (source: string) => void;
  onImage: () => void;
  imageBusy: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="popover-anchor">
      <button type="button" className="btn btn-small" aria-expanded={open} onClick={() => setOpen((v) => !v)} disabled={props.disabled}>
        {t('dash.download')}
      </button>
      {open && (
        <div className="popover" role="dialog" aria-label={t('dash.download.title')}>
          <strong>{t('dash.export.page')}</strong>
          <div className="row">
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                setOpen(false);
                // After the menu closes, so it is not in the PDF.
                setTimeout(printPage, 50);
              }}
            >
              {t('dash.export.pdf')}
            </button>
            <button type="button" className="btn btn-small" onClick={props.onImage} disabled={props.imageBusy}>
              {props.imageBusy ? t('dash.export.imageBusy') : t('dash.export.image')}
            </button>
          </div>
          <p className="muted small">{t('dash.export.hint')}</p>
          {props.sources.length > 0 && (
            <>
              <strong>{t('dash.download.title')}</strong>
              <ul className="link-list">
                {props.sources.map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      className="btn btn-small btn-ghost"
                      onClick={() => {
                        props.onCsv(s.id);
                        setOpen(false);
                      }}
                    >
                      {s.label}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
