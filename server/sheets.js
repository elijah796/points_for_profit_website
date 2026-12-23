'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseCsv, isPinnacleTags } = require('./csv');
const { nowIso } = require('./db');

const DEFAULT_BUSINESSES_URL =
  'https://docs.google.com/spreadsheets/d/e/2PACX-1vQ-XPz-V45c65V0dgl4wOkxBxtmQxvEkxyAr0PRVTJXy6UgXhXwvyhmiahvO_pupp8aLfF1-q1dlbLX/pub?gid=0&single=true&output=csv';
const DEFAULT_NONPROFITS_URL =
  'https://docs.google.com/spreadsheets/d/e/2PACX-1vTAHDBExdx8UOIb-6x_Y4VBY0kVXGeP3xetxg1O63uw6SmW0lRmv3yJBm8HQ77L8pNBNdyQXkn5nk6I/pub?gid=0&single=true&output=csv';

const SNAPSHOT_PATH = path.join(__dirname, '..', 'data', 'organizations.snapshot.json');

function getSheetUrls() {
  return {
    businesses: process.env.BUSINESSES_SHEET_CSV_URL || DEFAULT_BUSINESSES_URL,
    nonprofits: process.env.NONPROFITS_SHEET_CSV_URL || DEFAULT_NONPROFITS_URL,
  };
}

function sheetKey(kind, name) {
  return `${kind}:${String(name || '').trim().toLowerCase().replace(/\s+/g, ' ')}`;
}

function rowToOrg(row, kind) {
  const name = String(row.Title || row.title || '').trim();
  const tags = String(row.Tags || row.tags || '').trim();
  return {
    kind,
    name,
    category: String(row.Type || row.type || '').trim(),
    description: String(row.Description || row.description || '').trim(),
    tags,
    site_url: String(row['Site URL'] || row['site url'] || row.URL || row.Url || '').trim(),
    is_pinnacle: kind === 'business' && isPinnacleTags(tags) ? 1 : 0,
  };
}

function upsertOrganizations(db, orgs, source) {
  const now = nowIso();
  const find = db.prepare('SELECT * FROM organizations WHERE external_key = ?');
  const insert = db.prepare(
    `INSERT INTO organizations
      (kind, name, category, description, tags, site_url, is_pinnacle, source, external_key, manager_edited, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  );
  const update = db.prepare(
    `UPDATE organizations
     SET category = ?, description = ?, tags = ?, site_url = ?, is_pinnacle = ?, source = ?, updated_at = ?
     WHERE id = ?`
  );

  const result = { added: 0, updated: 0, skippedEdited: 0 };
  const seen = new Set();

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const org of orgs) {
      if (!org.name) continue;
      const key = sheetKey(org.kind, org.name);
      if (seen.has(key)) continue;
      seen.add(key);

      const existing = find.get(key);
      if (!existing) {
        insert.run(
          org.kind,
          org.name,
          org.category,
          org.description,
          org.tags,
          org.site_url,
          org.is_pinnacle,
          source,
          key,
          now,
          now
        );
        result.added += 1;
      } else if (Number(existing.manager_edited) === 1) {
        // Keep manager edits; never overwrite them from the sheet.
        result.skippedEdited += 1;
      } else {
        update.run(
          org.category,
          org.description,
          org.tags,
          org.site_url,
          org.is_pinnacle,
          source,
          now,
          existing.id
        );
        result.updated += 1;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
  return result;
}

function loadSnapshot(db) {
  if (!fs.existsSync(SNAPSHOT_PATH)) return { loaded: false, added: 0 };
  const count = db.prepare('SELECT COUNT(*) AS c FROM organizations').get().c;
  if (count > 0) return { loaded: false, added: 0 };
  try {
    const data = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
    const orgs = Array.isArray(data.organizations) ? data.organizations : [];
    const res = upsertOrganizations(db, orgs, 'snapshot');
    return { loaded: true, added: res.added, snapshotSyncedAt: data.synced_at || null };
  } catch (err) {
    console.warn('Could not load organization snapshot:', err.message);
    return { loaded: false, added: 0 };
  }
}

async function fetchCsvRows(url) {
  const response = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
    headers: { 'user-agent': 'PointsForProfit/1.0' },
  });
  if (!response.ok) {
    throw new Error(`Sheet request failed (${response.status} ${response.statusText})`);
  }
  const text = await response.text();
  if (/<html/i.test(text.slice(0, 200))) {
    throw new Error('Sheet is not published as CSV.');
  }
  return parseCsv(text);
}

async function syncFromSheets(db, options = {}) {
  const urls = getSheetUrls();
  const attemptAt = nowIso();
  try {
    const [businessRows, nonprofitRows] = await Promise.all([
      fetchCsvRows(urls.businesses),
      fetchCsvRows(urls.nonprofits),
    ]);

    const businessOrgs = businessRows.map((row) => rowToOrg(row, 'business'));
    const nonprofitOrgs = nonprofitRows.map((row) => rowToOrg(row, 'nonprofit'));

    const b = upsertOrganizations(db, businessOrgs, 'sheet');
    const n = upsertOrganizations(db, nonprofitOrgs, 'sheet');

    const result = {
      ok: true,
      added: b.added + n.added,
      updated: b.updated + n.updated,
      skippedEdited: b.skippedEdited + n.skippedEdited,
      businessCount: businessOrgs.filter((o) => o.name).length,
      nonprofitCount: nonprofitOrgs.filter((o) => o.name).length,
      message: `Synced ${businessOrgs.filter((o) => o.name).length} businesses and ${
        nonprofitOrgs.filter((o) => o.name).length
      } nonprofits from the Google Sheet.`,
    };

    db.prepare(
      `INSERT INTO sheet_sync (id, last_attempt_at, last_success_at, last_result, business_count, nonprofit_count)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         last_attempt_at = excluded.last_attempt_at,
         last_success_at = excluded.last_success_at,
         last_result = excluded.last_result,
         business_count = excluded.business_count,
         nonprofit_count = excluded.nonprofit_count`
    ).run(attemptAt, attemptAt, result.message, result.businessCount, result.nonprofitCount);

    if (options.log !== false) console.log(`[sheets] ${result.message}`);
    return result;
  } catch (err) {
    const message = `Google Sheet sync failed: ${err.message}`;
    try {
      db.prepare(
        `INSERT INTO sheet_sync (id, last_attempt_at, last_success_at, last_result, business_count, nonprofit_count)
         VALUES (1, ?, NULL, ?, 0, 0)
         ON CONFLICT(id) DO UPDATE SET
           last_attempt_at = excluded.last_attempt_at,
           last_result = excluded.last_result`
      ).run(attemptAt, message);
    } catch {
      // ignore logging failure
    }
    if (options.log !== false) console.warn(`[sheets] ${message}`);
    return { ok: false, message };
  }
}

module.exports = {
  getSheetUrls,
  DEFAULT_BUSINESSES_URL,
  DEFAULT_NONPROFITS_URL,
  SNAPSHOT_PATH,
  sheetKey,
  rowToOrg,
  upsertOrganizations,
  loadSnapshot,
  syncFromSheets,
};
