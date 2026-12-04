import '@fontsource-variable/geist/index.css';
import '@fontsource-variable/geist-mono/index.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, type FirstMe } from './App';
import { account, api } from './api';
import { chooseLanguage, setLanguage } from './i18n';
import { forgetStoredWork } from './shell';
import { applyStoredTheme } from './theme';
import { ConfirmHost, PageErrorBoundary } from './ui';

// The theme goes on the page before anything is drawn: a dark page never flashes white.
applyStoredTheme();
forgetStoredWork(false);

const root = createRoot(document.getElementById('root')!);

// Who is signed in is asked at once, together with the installation's options: neither waits for the other.
const firstMe: Promise<FirstMe> = api.me().then(
  (me) => ({ me }),
  (error: unknown) => ({ error }),
);

/** The installation's language decides the default, so it is read before the first paint. */
function start(installationLocale: string | null) {
  setLanguage(chooseLanguage(installationLocale));
  root.render(
    <StrictMode>
      {/* Anything a page does not catch ends here, with a way out, instead of a blank window. */}
      <PageErrorBoundary resetKey="app">
        <App first={firstMe} />
        <ConfirmHost />
      </PageErrorBoundary>
    </StrictMode>,
  );
}

account.options().then(
  (o) => start(o.locale),
  () => start(null),
);
