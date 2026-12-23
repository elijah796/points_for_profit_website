'use strict';

const os = require('node:os');
const path = require('node:path');
const express = require('express');

// Load .env when present (local development only; hosts set real environment variables).
try {
  process.loadEnvFile(path.join(__dirname, '..', '.env'));
} catch (err) {
  if (err.code !== 'ENOENT') console.warn('Could not load .env:', err.message);
}

const { openDb, nowIso } = require('./db');
const { hashPassword, normalizeEmail } = require('./auth');
const { createUploader } = require('./uploads');
const { loadSnapshot, syncFromSheets } = require('./sheets');
const { createNonprofitRouter } = require('./routes-nonprofit');
const { createManagerRouter } = require('./routes-manager');

const ROOT = path.join(__dirname, '..');

// Folder for points.db and uploads/.
// - DATA_DIR can be an absolute path, a relative path, or start with "~" for
//   the user's home folder (for example DATA_DIR=~/pfp-data).
// - Hostinger Web/Cloud apps run from a .../hbuilds/... folder that is replaced
//   on every deploy, so when DATA_DIR is not set there, use ~/pfp-data so
//   accounts and receipts survive deploys.
function resolveDataDir(value) {
  const raw = String(value || '').trim();
  if (raw) {
    if (raw === '~') return os.homedir();
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
    return path.resolve(raw);
  }
  if (/(^|[\\/])hbuilds([\\/]|$)/.test(ROOT)) return path.join(os.homedir(), 'pfp-data');
  return path.join(ROOT, 'data');
}

const DATA_DIR = resolveDataDir(process.env.DATA_DIR);
const PORT = Number(process.env.PORT || 3000);

const db = openDb(DATA_DIR);
const upload = createUploader();

// If the database is empty, seed it from the committed sheet snapshot so the
// directory works immediately and offline. The live Google Sheet sync then
// updates the rows from the sheet.
const snapshotResult = loadSnapshot(db);
if (snapshotResult.loaded) {
  console.log(`[setup] Loaded ${snapshotResult.added} organizations from the sheet snapshot.`);
}

function ensureManagerAccount() {
  const email = normalizeEmail(process.env.MANAGER_EMAIL);
  const password = String(process.env.MANAGER_PASSWORD || '');
  const name = String(process.env.MANAGER_NAME || 'Points For Profit Manager').trim() || 'Points For Profit Manager';
  const activeManagers = db
    .prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'manager' AND is_active = 1")
    .get().c;

  if (email && password) {
    if (password.length < 8) {
      console.warn('[setup] MANAGER_PASSWORD must be at least 8 characters. Manager account was not created.');
      return;
    }
    const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (existing) {
      if (existing.role !== 'manager') {
        console.warn(
          `[setup] MANAGER_EMAIL (${email}) belongs to a nonprofit account. Use a different email for the manager.`
        );
      }
      return;
    }
    const now = nowIso();
    db.prepare(
      `INSERT INTO users (role, org_id, name, email, password_hash, is_active, created_at, updated_at)
       VALUES ('manager', NULL, ?, ?, ?, 1, ?, ?)`
    ).run(name, email, hashPassword(password), now, now);
    console.log(`[setup] Created manager account ${email}.`);
    return;
  }

  if (!activeManagers) {
    console.warn(
      '[setup] No manager account exists yet. Set MANAGER_EMAIL and MANAGER_PASSWORD, then restart the server.'
    );
  }
}

ensureManagerAccount();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// ----- Public site: only the existing public files (allowlist) -----
const PUBLIC_FILES = ['index.html', 'businesses.html', 'Non-Profits.html', 'login.html', 'index.css', 'index.js'];
app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
for (const file of PUBLIC_FILES) {
  app.get(`/${file}`, (req, res) => res.sendFile(path.join(ROOT, file)));
}
app.use('/styles', express.static(path.join(ROOT, 'styles'), { index: false }));
app.use('/images', express.static(path.join(ROOT, 'images'), { index: false }));
app.use('/Scripts', express.static(path.join(ROOT, 'Scripts'), { index: false }));

// ----- Points system: two separate sites with separate logins -----
app.use('/nonprofit', createNonprofitRouter({ db, dataDir: DATA_DIR, upload }));
app.use('/manager', createManagerRouter({ db, dataDir: DATA_DIR, upload }));

// ----- 404 and error handling -----
app.use((req, res) => {
  res
    .status(404)
    .type('html')
    .send(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Page not found · Points For Profit</title><link rel="stylesheet" href="/index.css"><link rel="stylesheet" href="/styles/points.css"></head><body class="pfp-body"><main class="pfp-main"><section class="pfp-card pfp-center-card"><h1>Page not found</h1><p class="pfp-muted">That page does not exist.</p><p><a class="pfp-btn pfp-btn-primary" href="/">Go to the Points For Profit home page</a></p></section></main></body></html>`
    );
});

app.use((err, req, res, next) => {
  console.error('[error]', err);
  if (res.headersSent) return next(err);
  if (req.path.endsWith('.csv')) {
    return res.status(500).type('text/plain').send('Could not build the CSV export.');
  }
  res
    .status(500)
    .type('html')
    .send(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Server error · Points For Profit</title><link rel="stylesheet" href="/index.css"><link rel="stylesheet" href="/styles/points.css"></head><body class="pfp-body"><main class="pfp-main"><section class="pfp-card pfp-center-card"><h1>Something went wrong</h1><p class="pfp-muted">Please try again. If the problem continues, contact the Points For Profit manager.</p></section></main></body></html>`
    );
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Points For Profit server listening on http://localhost:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);

  // Sync the live Google Sheet in the background after startup.
  if (process.env.SHEET_SYNC_ON_START !== 'false') {
    syncFromSheets(db).catch((err) => console.warn('[sheets] startup sync failed:', err.message));
  }
  const intervalMinutes = Number(process.env.SHEET_SYNC_INTERVAL_MINUTES || 360);
  if (intervalMinutes > 0) {
    const timer = setInterval(() => {
      syncFromSheets(db).catch((err) => console.warn('[sheets] scheduled sync failed:', err.message));
    }, intervalMinutes * 60 * 1000);
    timer.unref();
  }
});

server.on('error', (err) => {
  console.error('Server error:', err.message);
  process.exit(1);
});

function shutdown() {
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
