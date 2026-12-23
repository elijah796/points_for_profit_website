'use strict';

// Builds data/organizations.snapshot.json from the published Google Sheets.
// Run with: npm run make-snapshot
const fs = require('node:fs');
const path = require('node:path');
const { parseCsv } = require('./csv');
const { rowToOrg, getSheetUrls, SNAPSHOT_PATH } = require('./sheets');

async function fetchCsv(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Request failed: ${res.status} ${res.statusText}`);
  return parseCsv(await res.text());
}

(async () => {
  const urls = getSheetUrls();
  const [businessRows, nonprofitRows] = await Promise.all([fetchCsv(urls.businesses), fetchCsv(urls.nonprofits)]);
  const organizations = [
    ...businessRows.map((row) => rowToOrg(row, 'business')).filter((o) => o.name),
    ...nonprofitRows.map((row) => rowToOrg(row, 'nonprofit')).filter((o) => o.name),
  ];
  const data = {
    synced_at: new Date().toISOString(),
    sources: urls,
    organizations,
  };
  fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
  fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(data, null, 2) + '\n');
  console.log(
    `Wrote ${organizations.length} organizations (${organizations.filter((o) => o.kind === 'business').length} businesses, ${
      organizations.filter((o) => o.kind === 'nonprofit').length
    } nonprofits) to ${SNAPSHOT_PATH}`
  );
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
