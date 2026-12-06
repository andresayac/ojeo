import { Download, FileImage, FileSpreadsheet, FileText, LoaderCircle } from 'lucide-react';
import { t } from '../i18n';
import { Icon, Popover } from '../ui';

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
  /** The page as an image; left out where the page cannot picture itself (a page made outside the platform). */
  onImage?: (() => void) | undefined;
  imageBusy: boolean;
  disabled?: boolean;
}) {
  return (
    <Popover
      className="btn btn-icon btn-ghost"
      title={t('dash.download')}
      label={<Icon icon={props.imageBusy ? LoaderCircle : Download} className={props.imageBusy ? 'spin' : undefined} />}
      panelClass="menu export-menu"
      role="menu"
      align="end"
      disabled={props.disabled}
    >
      {(close) => (
        <>
          <p className="menu-label">{t('dash.export.page')}</p>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              close();
              // After the menu closes, so it is not in the PDF.
              setTimeout(printPage, 50);
            }}
          >
            <Icon icon={FileText} />
            <span>{t('dash.export.pdf')}</span>
          </button>
          {props.onImage && (
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              disabled={props.imageBusy}
              onClick={() => {
                close();
                props.onImage?.();
              }}
            >
              <Icon icon={FileImage} />
              <span>{props.imageBusy ? t('dash.export.imageBusy') : t('dash.export.image')}</span>
            </button>
          )}
          <p className="menu-note">{t('dash.export.hint')}</p>
          {props.sources.length > 0 && (
            <>
              <hr className="menu-sep" />
              <p className="menu-label">{t('dash.download.title')}</p>
              {props.sources.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    close();
                    props.onCsv(s.id);
                  }}
                >
                  <Icon icon={FileSpreadsheet} />
                  <span className="ellipsis">{s.label}</span>
                </button>
              ))}
            </>
          )}
        </>
      )}
    </Popover>
  );
}
