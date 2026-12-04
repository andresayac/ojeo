import '@fontsource-variable/geist/index.css';
import '@fontsource-variable/geist-mono/index.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { account } from './api';
import { chooseLanguage, setLanguage } from './i18n';

const root = createRoot(document.getElementById('root')!);

/** The installation's language decides the default, so it is read before the first paint. */
function start(installationLocale: string | null) {
  setLanguage(chooseLanguage(installationLocale));
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

account.options().then(
  (o) => start(o.locale),
  () => start(null),
);
