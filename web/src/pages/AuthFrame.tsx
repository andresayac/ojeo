import { useEffect, useRef, type ReactNode } from 'react';
import { t } from '../i18n';
import { mountLoginScene } from '../loginScene';
import { SOURCE_URL } from '../project';
import { LanguageSelect } from '../ui';

/** The platform's mark: three rising bars on the accent. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <rect className="brand-mark-bg" width="48" height="48" rx="11" />
      <rect className="brand-mark-bar" x="12" y="25" width="6" height="11" rx="1.5" />
      <rect className="brand-mark-bar" x="21" y="18" width="6" height="18" rx="1.5" />
      <rect className="brand-mark-bar" x="30" y="12" width="6" height="24" rx="1.5" />
    </svg>
  );
}

/** GitHub's mark (Octicons, MIT), in the text's color. */
function GitHubMark() {
  return (
    <svg className="auth-github" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
      />
    </svg>
  );
}

/** Where the source code is: GitHub's mark and a few words, a link once the repository is set. */
function SourceBadge() {
  const content = (
    <>
      <GitHubMark />
      {t('login.badge')}
    </>
  );
  return SOURCE_URL ? (
    <a className="auth-badge" href={SOURCE_URL} rel="noreferrer">
      {content}
    </a>
  ) : (
    <p className="auth-badge">{content}</p>
  );
}

/**
 * The frame of the pages before the app: signing in, a forgotten password, a new
 * password, an invitation. One page on one background: on the left the brand, over
 * a bar chart of small squares that moves like a live series (loginScene.ts) and
 * fades out before the form; on the right the form, with the language at the top.
 * Below 880px it is one column: the brand on a band of the scene, the form under it.
 */
export function AuthFrame({ children }: { children: ReactNode }) {
  const scene = useRef<HTMLCanvasElement>(null);

  // The scene is decorative: if it cannot start, the page is plain.
  useEffect(() => {
    const canvas = scene.current;
    if (!canvas) return;
    try {
      return mountLoginScene(canvas);
    } catch {
      return undefined;
    }
  }, []);

  return (
    <div className="auth">
      <header className="auth-brand">
        <canvas ref={scene} className="auth-scene" aria-hidden="true" />
        <div className="auth-hero">
          <BrandMark className="auth-mark" />
          <p className="auth-name">{t('app.name')}</p>
          <p className="auth-tagline">{t('login.tagline')}</p>
        </div>
        <SourceBadge />
      </header>
      <div className="auth-tools">
        <LanguageSelect className="auth-lang" />
      </div>
      <main className="auth-main">
        <div className="auth-form">{children}</div>
      </main>
    </div>
  );
}
