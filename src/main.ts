import Stripe from 'stripe';
import { reportUsage } from './billing.js';
import { loadConfig, staleAfterMs } from './config.js';
import { openDb } from './db.js';
import { createGateway } from './gateway.js';
import { releaseStale } from './metering.js';

const config = loadConfig();
const db = openDb(process.env.DATABASE_PATH ?? 'meterline.db');
const port = Number(process.env.PORT ?? 8080);
const server = createGateway(db, config);
server.listen(port, () => console.log(JSON.stringify({ event: 'listening', port })));

// Give back tokens held by requests that died with an earlier process, now and once a minute.
const sweep = () => {
  try {
    const released = releaseStale(db, Date.now(), staleAfterMs(config));
    if (released) console.log(JSON.stringify({ event: 'stale_released', requests: released }));
  } catch (err) {
    console.error(JSON.stringify({ event: 'stale_sweep_failed', error: String(err) }));
  }
};
sweep();
setInterval(sweep, 60_000).unref();

// Report metered usage to Stripe once a minute, only when a test-mode key is configured.
if (config.stripe.secretKey) {
  if (!config.stripe.secretKey.startsWith('sk_test_') && !config.stripe.secretKey.startsWith('rk_test_')) {
    console.warn(JSON.stringify({ event: 'warning', message: 'STRIPE_SECRET_KEY is not a test-mode key' }));
  }
  const stripe = new Stripe(config.stripe.secretKey);
  setInterval(() => {
    reportUsage(db, stripe, config.stripe.meterEventName).catch((err) =>
      console.error(JSON.stringify({ event: 'meter_report_failed', error: String(err) })),
    );
  }, 60_000).unref();
}

const shutdown = () => server.close(() => { db.close(); process.exit(0); });
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
