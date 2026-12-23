'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function nowIso() {
  return new Date().toISOString();
}

function ensureDataDirs(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
}

function openDb(dataDir) {
  ensureDataDirs(dataDir);
  const dbPath = process.env.DB_PATH || path.join(dataDir, 'points.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA journal_mode = WAL');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS organizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('business', 'nonprofit')),
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',
      site_url TEXT NOT NULL DEFAULT '',
      is_pinnacle INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'manual',
      external_key TEXT UNIQUE,
      manager_edited INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL CHECK (role IN ('nonprofit', 'manager')),
      org_id INTEGER REFERENCES organizations(id),
      name TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      site TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_type TEXT NOT NULL CHECK (owner_type IN ('nonprofit', 'manager')),
      nonprofit_org_id INTEGER REFERENCES organizations(id),
      logged_by_user_id INTEGER NOT NULL REFERENCES users(id),
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      purchased_on TEXT NOT NULL,
      base_rate INTEGER NOT NULL,
      base_points INTEGER NOT NULL,
      bonus_points INTEGER NOT NULL DEFAULT 0,
      bonus_breakdown TEXT NOT NULL DEFAULT '[]',
      manual_adjustment_points INTEGER NOT NULL DEFAULT 0,
      total_points INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      receipt_file TEXT,
      receipt_file_name TEXT,
      receipt_mime TEXT,
      split_group_id TEXT,
      split_total_cents INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_receipts_org ON receipts(organization_id);
    CREATE INDEX IF NOT EXISTS idx_receipts_nonprofit ON receipts(nonprofit_org_id);
    CREATE INDEX IF NOT EXISTS idx_receipts_date ON receipts(purchased_on);
    CREATE INDEX IF NOT EXISTS idx_receipts_split ON receipts(split_group_id);

    CREATE TABLE IF NOT EXISTS bonus_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      start_date TEXT,
      end_date TEXT,
      applies_to TEXT NOT NULL CHECK (applies_to IN ('all', 'businesses', 'nonprofits', 'pinnacle_partners', 'specific_organization')),
      organization_id INTEGER REFERENCES organizations(id),
      min_amount_cents INTEGER,
      max_amount_cents INTEGER,
      bonus_type TEXT NOT NULL CHECK (bonus_type IN ('flat', 'per_dollar')),
      bonus_value INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bonus_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
      points INTEGER NOT NULL,
      reason TEXT NOT NULL,
      adjusted_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_adjustments_receipt ON bonus_adjustments(receipt_id);

    CREATE TABLE IF NOT EXISTS sheet_sync (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_attempt_at TEXT,
      last_success_at TEXT,
      last_result TEXT,
      business_count INTEGER NOT NULL DEFAULT 0,
      nonprofit_count INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function getSyncState(db) {
  return db.prepare('SELECT * FROM sheet_sync WHERE id = 1').get() || null;
}

module.exports = { openDb, ensureDataDirs, nowIso, getSyncState };
