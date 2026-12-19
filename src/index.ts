import { buildApp } from './app.ts';
import { loadConfig, missingSettings } from './config.ts';

/** Google Cloud Logging reads a `severity`, so that errors can raise an alert. */
const SEVERITY: Record<string, string> = { warn: 'WARNING', error: 'ERROR', fatal: 'CRITICAL' };

const config = loadConfig();
const app = await buildApp(config, {
  messageKey: 'message',
  formatters: { level: (label) => ({ severity: SEVERITY[label] ?? 'INFO' }) },
});

await app.listen({ port: config.port, host: '0.0.0.0' });
const missing = missingSettings(config);
if (missing.length > 0) app.log.warn({ missing }, 'Some parts are off until these are set');

for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void app.close());
