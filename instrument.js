// Sentry, loaded before the app: `node --import ./instrument.js server.js` (see "start").
// Does nothing until SENTRY_DSN is set, so the app runs the same without it.
import fs from 'node:fs';
import * as Sentry from '@sentry/node';

const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

if (process.env.SENTRY_DSN?.trim()) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN.trim(),
    release: process.env.SENTRY_RELEASE || `test-shop@${pkg.version}`,
    environment: process.env.SENTRY_ENVIRONMENT || (process.env.RENDER ? 'production' : 'development'),
    tracesSampleRate: 0.1,
    sendDefaultPii: false,
  });
}
