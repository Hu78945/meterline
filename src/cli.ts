// Admin: node dist/src/cli.js create-account <email> [plan]  -> prints the new account id and API key once.
import { createAccount, createApiKey, openDb } from './db.js';

const [cmd, email, plan = 'free'] = process.argv.slice(2);
if (cmd !== 'create-account' || !email) {
  console.error('usage: cli.js create-account <email> [plan]');
  process.exit(1);
}
const db = openDb(process.env.DATABASE_PATH ?? 'meterline.db');
const accountId = createAccount(db, email, plan);
console.log(JSON.stringify({ accountId, apiKey: createApiKey(db, accountId) }));
