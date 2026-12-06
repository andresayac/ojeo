import { useRef } from 'react';
import { FileUp, FolderUp, Upload } from 'lucide-react';
import { api, type PageSaved } from '../api';
import { t } from '../i18n';
import { ErrorText, Icon, Popover, useAction } from '../ui';

/**
 * Uploading a page made outside the platform: one HTML file, a zip, or a
 * folder. The browser reads the files and sends them; the server checks every
 * one again (its path, its kind, its size) and finds the page's first file.
 */

/** All of a page's files together, as the server takes them at most. */
export const PAGE_MAX_BYTES = 10 * 1024 * 1024;

function base64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let text = '';
  // In pieces: a call with millions of arguments overflows the stack.
  for (let i = 0; i < view.length; i += 0x8000) text += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(text);
}

/** What the server is sent for the picked files: a zip as it is, otherwise each file by its path. */
export async function pageUpload(picked: File[]): Promise<{ files?: { path: string; data: string }[]; zip?: string }> {
  const total = picked.reduce((n, f) => n + f.size, 0);
  if (total > PAGE_MAX_BYTES) throw new Error(t('page.upload.tooLarge', { max: '10 MB' }));
  const only = picked.length === 1 ? picked[0]! : null;
  if (only && /\.zip$/i.test(only.name)) return { zip: base64(await only.arrayBuffer()) };
  const files: { path: string; data: string }[] = [];
  for (const f of picked) files.push({ path: f.webkitRelativePath || f.name, data: base64(await f.arrayBuffer()) });
  return { files };
}

/**
 * A menu to upload a page: a file (.html or .zip) or a folder. With a name,
 * the files replace that page's in a new draft; without, they make a new
 * dashboard.
 */
export function PageUploadMenu(props: {
  name?: string | undefined;
  /** The draft the person sees: a newer one saved since stops the upload instead of being overwritten. */
  baseVersion?: number | undefined;
  label: string;
  className?: string;
  onUploaded: (saved: PageSaved) => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const action = useAction();

  const upload = (picked: File[]) =>
    void action.run(async () => {
      const body = await pageUpload(picked);
      const saved = await api.uploadPage({
        ...body,
        ...(props.name ? { name: props.name } : {}),
        ...(props.baseVersion !== undefined ? { base_version: props.baseVersion } : {}),
      });
      props.onUploaded(saved);
    });

  const picker = (multiple: boolean) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (picked.length && (multiple || picked.length === 1)) upload(picked);
  };

  return (
    <div className="page-upload">
      <input ref={file} type="file" hidden accept=".html,.htm,.zip,text/html,application/zip" onChange={picker(false)} />
      {/* Chromium, Firefox and Safari all pick a folder with this attribute (React has no name for it). */}
      <input ref={folder} type="file" hidden multiple {...{ webkitdirectory: '' }} onChange={picker(true)} />
      <Popover
        className={props.className ?? 'btn'}
        label={
          <>
            <Icon icon={Upload} />
            <span className="btn-label">{action.busy ? t('page.upload.busy') : props.label}</span>
          </>
        }
        ariaLabel={null}
        disabled={action.busy}
      >
        {(close) => (
          <>
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                close();
                file.current?.click();
              }}
            >
              <Icon icon={FileUp} />
              <span>{t('page.upload.file')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                close();
                folder.current?.click();
              }}
            >
              <Icon icon={FolderUp} />
              <span>{t('page.upload.folder')}</span>
            </button>
            <p className="menu-note">{t('page.upload.hint')}</p>
          </>
        )}
      </Popover>
      <ErrorText small>{action.error}</ErrorText>
    </div>
  );
}
