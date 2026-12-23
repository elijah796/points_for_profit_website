'use strict';

const express = require('express');
const crypto = require('node:crypto');
const {
  attachUser,
  requireAuth,
  sameOriginOnly,
  verifyPassword,
  normalizeEmail,
  createSession,
  clearSession,
  hashPassword,
} = require('./auth');
const {
  calculateQuote,
  dollarsToCents,
  formatCents,
  centsToPlainDollars,
  formatPoints,
  isValidDateISO,
  todayISO,
  parsePointsInteger,
  appliesToLabel,
  ruleAmountLabel,
  ruleBonusLabel,
  GROUP_LABELS,
} = require('./points');
const { saveUploadedFile, deleteFileIfUnused, sendReceiptFile, uploadSingle } = require('./uploads');
const { recognizeText, parseReceiptText } = require('./ocr');
const { syncFromSheets } = require('./sheets');
const { nowIso, getSyncState } = require('./db');
const {
  esc,
  jsonForScript,
  appLayout,
  flashHtml,
  pageTitle,
  loginPage,
  pointsPreviewHtml,
  bonusBreakdownHtml,
  orgOptions,
  queryString,
} = require('./views');

const RECEIPT_SORTS = {
  newest: { label: 'Date: newest first', sql: 'r.purchased_on DESC, r.id DESC' },
  oldest: { label: 'Date: oldest first', sql: 'r.purchased_on ASC, r.id ASC' },
  org_asc: { label: 'Organization: A–Z', sql: 'LOWER(so.name) ASC, r.purchased_on DESC, r.id DESC' },
  org_desc: { label: 'Organization: Z–A', sql: 'LOWER(so.name) DESC, r.purchased_on DESC, r.id DESC' },
  amount_desc: { label: 'Amount: high to low', sql: 'r.amount_cents DESC, r.id DESC' },
  amount_asc: { label: 'Amount: low to high', sql: 'r.amount_cents ASC, r.id DESC' },
};

function csvEscape(value) {
  let s = value === undefined || value === null ? '' : String(value);
  if (/^[=+\-@]/.test(s)) s = `'${s}`; // keep spreadsheet formulas inert
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function quoteApiResponse(quote) {
  const rateLabel = `${quote.baseRate.toLocaleString('en-US')} pts per $1`;
  return {
    ok: true,
    baseRate: quote.baseRate,
    basePoints: quote.basePoints,
    bonusPoints: quote.bonusPoints,
    bonusLines: quote.bonusLines,
    totalPoints: quote.totalPoints,
    baseRateLabel: rateLabel,
    amountText: formatCents(quote.amountCents),
    baseFormula: `${formatCents(quote.amountCents)} × ${rateLabel} = ${formatPoints(quote.basePoints)}`,
    basePointsText: formatPoints(quote.basePoints),
    bonusPointsText: formatPoints(quote.bonusPoints),
    totalPointsText: formatPoints(quote.totalPoints),
  };
}

function createManagerRouter({ db, dataDir, upload }) {
  const router = express.Router();

  const allOrgs = () =>
    db
      .prepare("SELECT * FROM organizations ORDER BY (kind = 'business') DESC, name COLLATE NOCASE ASC")
      .all();
  const nonprofits = () =>
    db.prepare("SELECT * FROM organizations WHERE kind = 'nonprofit' ORDER BY name COLLATE NOCASE ASC").all();

  function orgJson() {
    return jsonForScript(allOrgs().map((o) => ({ id: o.id, name: o.name, kind: o.kind, is_pinnacle: o.is_pinnacle })));
  }

  router.use(sameOriginOnly);
  router.use(attachUser(db, 'manager'));

  // ---------- Login (the only public page of the manager site) ----------
  router.get('/login', (req, res) => {
    if (req.user && req.user.role === 'manager') return res.redirect('/manager');
    res.send(
      loginPage({
        site: 'manager',
        notice: req.query.notice,
        error: req.query.error,
        email: req.query.email,
      })
    );
  });

  router.post('/login', (req, res) => {
    const email = normalizeEmail(req.body.email);
    const password = String(req.body.password || '');
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);

    const renderError = (error, status = 401) => {
      res.status(status).send(loginPage({ site: 'manager', error, email }));
    };

    if (!user || !Number(user.is_active) || !verifyPassword(password, user.password_hash)) {
      return renderError('Email or password is not correct.');
    }
    if (user.role !== 'manager') {
      return renderError(
        'This is a nonprofit account. Nonprofit accounts cannot log in on the manager site. Use the nonprofit login page.',
        403
      );
    }

    createSession(db, res, req, user, 'manager');
    res.redirect('/manager');
  });

  router.post('/logout', (req, res) => {
    clearSession(db, res, req, 'manager', req.sessionToken);
    res.redirect('/manager/login?notice=logged-out');
  });

  // ---------- Everything below requires a manager login ----------
  router.use(requireAuth('manager'));

  // ================= SUMMARY =================
  router.get('/', (req, res) => {
    const totals = db
      .prepare(
        `SELECT COUNT(*) AS receipt_count, COALESCE(SUM(amount_cents), 0) AS amount_cents,
                COALESCE(SUM(base_points), 0) AS base_points, COALESCE(SUM(bonus_points), 0) AS bonus_points,
                COALESCE(SUM(manual_adjustment_points), 0) AS adjustment_points, COALESCE(SUM(total_points), 0) AS total_points
         FROM receipts`
      )
      .get();

    const perOrgRows = db
      .prepare(
        `SELECT organization_id, COUNT(*) AS receipt_count, COALESCE(SUM(amount_cents), 0) AS amount_cents,
                COALESCE(SUM(total_points), 0) AS total_points
         FROM receipts GROUP BY organization_id`
      )
      .all();
    const perOrg = new Map(perOrgRows.map((r) => [r.organization_id, r]));

    const creditRows = db
      .prepare(
        `SELECT r.organization_id, COALESCE(no.name, 'Manager') AS credit_name,
                COUNT(*) AS receipt_count, COALESCE(SUM(r.amount_cents), 0) AS amount_cents,
                COALESCE(SUM(r.total_points), 0) AS total_points
         FROM receipts r LEFT JOIN organizations no ON no.id = r.nonprofit_org_id
         GROUP BY r.organization_id, credit_name
         ORDER BY credit_name COLLATE NOCASE ASC`
      )
      .all();
    const creditsByOrg = new Map();
    for (const row of creditRows) {
      if (!creditsByOrg.has(row.organization_id)) creditsByOrg.set(row.organization_id, []);
      creditsByOrg.get(row.organization_id).push(row);
    }

    const orgs = allOrgs()
      .slice()
      .sort((a, b) => {
        const amtA = perOrg.get(a.id)?.amount_cents || 0;
        const amtB = perOrg.get(b.id)?.amount_cents || 0;
        if (amtB !== amtA) return amtB - amtA;
        return a.name.localeCompare(b.name);
      });

    const rows = orgs
      .map((org) => {
        const stats = perOrg.get(org.id) || { receipt_count: 0, amount_cents: 0, total_points: 0 };
        const credits = creditsByOrg.get(org.id) || [];
        const creditHtml = credits.length
          ? `<ul class="pfp-credit-list">${credits
              .map(
                (c) =>
                  `<li>${esc(c.credit_name)}: ${esc(formatCents(c.amount_cents))} <span class="pfp-muted">(${c.receipt_count} receipt${c.receipt_count === 1 ? '' : 's'})</span></li>`
              )
              .join('')}</ul>`
          : '<span class="pfp-muted">—</span>';
        return `<tr>
          <td data-label="Organization"><strong>${esc(org.name)}</strong>${org.is_pinnacle ? ' <span class="pfp-pill pfp-pill-pinnacle">Pinnacle</span>' : ''}</td>
          <td data-label="Type"><span class="pfp-pill pfp-pill-${org.kind}">${org.kind === 'nonprofit' ? 'Nonprofit' : 'Business'}</span></td>
          <td data-label="Total spent" class="pfp-num">${esc(formatCents(stats.amount_cents))}</td>
          <td data-label="Receipts" class="pfp-num">${Number(stats.receipt_count).toLocaleString('en-US')}</td>
          <td data-label="Points" class="pfp-num">${esc(formatPoints(stats.total_points))}</td>
          <td data-label="Logged / credited to">${creditHtml}</td>
        </tr>`;
      })
      .join('');

    const body = `${pageTitle('Manager Summary', 'Spending and points for every business and nonprofit in the network.')}
      ${flashHtml(req.query)}
      <section class="pfp-stats">
        <div class="pfp-stat-card">
          <div class="pfp-stat-label">Total dollars logged</div>
          <div class="pfp-stat-value">${esc(formatCents(totals.amount_cents))}</div>
          <div class="pfp-stat-sub">${Number(totals.receipt_count).toLocaleString('en-US')} receipt record${Number(totals.receipt_count) === 1 ? '' : 's'}</div>
        </div>
        <div class="pfp-stat-card">
          <div class="pfp-stat-label">Total points</div>
          <div class="pfp-stat-value">${esc(formatPoints(totals.total_points))}</div>
          <div class="pfp-stat-sub">Base ${esc(formatPoints(totals.base_points))} · Bonus ${esc(formatPoints(Number(totals.bonus_points) + Number(totals.adjustment_points)))}</div>
        </div>
        <div class="pfp-stat-card">
          <div class="pfp-stat-label">Organizations</div>
          <div class="pfp-stat-value">${orgs.length}</div>
          <div class="pfp-stat-sub">${orgs.filter((o) => o.kind === 'business').length} businesses · ${orgs.filter((o) => o.kind === 'nonprofit').length} nonprofits</div>
        </div>
      </section>
      <section class="pfp-card">
        <div class="pfp-card-head">
          <h2>Spending by organization</h2>
          <a class="pfp-btn pfp-btn-secondary" href="/manager/receipts">View all receipts</a>
        </div>
        <div class="pfp-table-wrap">
          <table class="pfp-table">
            <thead>
              <tr><th>Organization</th><th>Type</th><th class="pfp-num">Total spent</th><th class="pfp-num">Receipts</th><th class="pfp-num">Points</th><th>Nonprofits that logged them</th></tr>
            </thead>
            <tbody>${rows || '<tr><td colspan="6" class="pfp-empty">No organizations yet.</td></tr>'}</tbody>
          </table>
        </div>
      </section>`;

    res.send(
      appLayout({
        site: 'manager',
        title: 'Summary',
        user: req.user,
        active: 'summary',
        body,
        scripts: `<script>window.PFP_SITE = 'manager';</script>`,
      })
    );
  });

  // ================= ALL RECEIPTS =================
  function parseReceiptFilters(query) {
    const q = String(query.q || '').trim().slice(0, 100);
    let nonprofit = String(query.nonprofit || 'all');
    if (nonprofit !== 'all' && nonprofit !== 'manager') {
      const id = Number(nonprofit);
      const org = id ? db.prepare("SELECT id FROM organizations WHERE id = ? AND kind = 'nonprofit'").get(id) : null;
      nonprofit = org ? String(org.id) : 'all';
    }
    let org = 'all';
    const orgId = Number(query.org);
    if (orgId) {
      const found = db.prepare('SELECT id FROM organizations WHERE id = ?').get(orgId);
      if (found) org = String(found.id);
    }
    const sort = RECEIPT_SORTS[query.sort] ? query.sort : 'newest';
    return { q, nonprofit, org, sort };
  }

  function queryReceipts(filters) {
    const where = [];
    const params = [];
    if (filters.q) {
      const like = `%${filters.q.toLowerCase()}%`;
      where.push(
        "(LOWER(so.name) LIKE ? OR LOWER(COALESCE(no.name, 'Manager')) LIKE ? OR LOWER(r.note) LIKE ? OR LOWER(r.purchased_on) LIKE ? OR LOWER(u.email) LIKE ? OR LOWER(u.name) LIKE ?)"
      );
      params.push(like, like, like, like, like, like);
    }
    if (filters.nonprofit === 'manager') {
      where.push('r.nonprofit_org_id IS NULL');
    } else if (filters.nonprofit !== 'all') {
      where.push('r.nonprofit_org_id = ?');
      params.push(Number(filters.nonprofit));
    }
    if (filters.org !== 'all') {
      where.push('r.organization_id = ?');
      params.push(Number(filters.org));
    }
    const sql = `SELECT r.*, so.name AS spent_org_name, so.kind AS spent_org_kind,
                        no.name AS nonprofit_name, u.name AS logged_by_name, u.email AS logged_by_email
                 FROM receipts r
                 JOIN organizations so ON so.id = r.organization_id
                 LEFT JOIN organizations no ON no.id = r.nonprofit_org_id
                 JOIN users u ON u.id = r.logged_by_user_id
                 ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY ${RECEIPT_SORTS[filters.sort].sql}`;
    return db.prepare(sql).all(...params);
  }

  router.get('/receipts', (req, res) => {
    const filters = parseReceiptFilters(req.query);
    const receipts = queryReceipts(filters);
    const orgs = allOrgs();
    const npos = nonprofits();

    const sortOptions = Object.entries(RECEIPT_SORTS)
      .map(([key, s]) => `<option value="${key}"${filters.sort === key ? ' selected' : ''}>${esc(s.label)}</option>`)
      .join('');
    const nonprofitOptions = [
      `<option value="all"${filters.nonprofit === 'all' ? ' selected' : ''}>All nonprofits + Manager</option>`,
      `<option value="manager"${filters.nonprofit === 'manager' ? ' selected' : ''}>Manager (no nonprofit)</option>`,
      ...npos.map(
        (o) => `<option value="${o.id}"${filters.nonprofit === String(o.id) ? ' selected' : ''}>${esc(o.name)}</option>`
      ),
    ].join('');
    const orgFilterOptions = [
      `<option value="all"${filters.org === 'all' ? ' selected' : ''}>All organizations spent at</option>`,
      ...orgs.map(
        (o) => `<option value="${o.id}"${filters.org === String(o.id) ? ' selected' : ''}>${esc(o.name)}</option>`
      ),
    ].join('');

    const rows = receipts.length
      ? receipts
          .map((r) => {
            const credit = r.nonprofit_name || 'Manager';
            const splitNote = r.split_group_id
              ? `<div class="pfp-small pfp-muted">Split line of ${esc(formatCents(r.split_total_cents || 0))} receipt</div>`
              : '';
            return `<tr>
              <td data-label="Date">${esc(r.purchased_on)}</td>
              <td data-label="Nonprofit">${esc(credit)}</td>
              <td data-label="Organization spent at"><strong>${esc(r.spent_org_name)}</strong> <span class="pfp-pill pfp-pill-${r.spent_org_kind}">${r.spent_org_kind === 'nonprofit' ? 'Nonprofit' : 'Business'}</span>${splitNote}</td>
              <td data-label="Amount" class="pfp-num">${esc(formatCents(r.amount_cents))}</td>
              <td data-label="Points" class="pfp-num"><strong>${esc(formatPoints(r.total_points))}</strong><details class="pfp-details"><summary>Points math</summary><div class="pfp-small">Base: ${esc(formatPoints(r.base_points))}</div><div class="pfp-small">Bonus: ${esc(formatPoints(r.bonus_points))}</div>${Number(r.manual_adjustment_points) ? `<div class="pfp-small">Manual adjustment: ${esc(formatPoints(r.manual_adjustment_points))}</div>` : ''}${bonusBreakdownHtml(r.bonus_breakdown)}</details></td>
              <td data-label="Receipt">${r.receipt_file ? `<a href="/manager/receipts/${r.id}/image" target="_blank" rel="noopener">View receipt</a>` : '<span class="pfp-muted">None</span>'}</td>
              <td data-label="Actions" class="pfp-actions">
                <a class="pfp-btn pfp-btn-small pfp-btn-secondary" href="/manager/receipts/${r.id}/edit">Edit</a>
                <form method="post" action="/manager/receipts/${r.id}/delete" class="pfp-inline-form" data-confirm="Delete this receipt? This cannot be undone.">
                  <button type="submit" class="pfp-btn pfp-btn-small pfp-btn-danger">Delete</button>
                </form>
              </td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="8" class="pfp-empty">No receipts match these filters.</td></tr>`;

    const exportQuery = queryString({
      q: filters.q,
      nonprofit: filters.nonprofit !== 'all' ? filters.nonprofit : '',
      org: filters.org !== 'all' ? filters.org : '',
      sort: filters.sort,
    });

    const body = `${pageTitle('All Receipts', 'Every receipt from every nonprofit and from the manager.')}
      ${flashHtml(req.query)}
      <section class="pfp-card">
        <form method="get" action="/manager/receipts" class="pfp-filter-form pfp-filter-form-wide">
          <label class="pfp-field">
            <span>Search</span>
            <input type="search" name="q" value="${esc(filters.q)}" placeholder="Store, nonprofit, note, date, email…">
          </label>
          <label class="pfp-field">
            <span>Nonprofit</span>
            <select name="nonprofit">${nonprofitOptions}</select>
          </label>
          <label class="pfp-field">
            <span>Organization spent at</span>
            <select name="org">${orgFilterOptions}</select>
          </label>
          <label class="pfp-field">
            <span>Sort</span>
            <select name="sort">${sortOptions}</select>
          </label>
          <div class="pfp-filter-actions">
            <button type="submit" class="pfp-btn pfp-btn-primary">Apply</button>
            <a class="pfp-btn pfp-btn-light" href="/manager/receipts">Reset</a>
            <a class="pfp-btn pfp-btn-secondary" href="/manager/receipts.csv${exportQuery}">Export CSV</a>
          </div>
        </form>
        <p class="pfp-small pfp-muted">Showing ${receipts.length} receipt record${receipts.length === 1 ? '' : 's'}. CSV export uses the same filters and sort.</p>
        <div class="pfp-table-wrap">
          <table class="pfp-table">
            <thead>
              <tr>
                <th>Date</th><th>Nonprofit</th><th>Organization spent at</th><th class="pfp-num">Amount</th>
                <th class="pfp-num">Points</th><th>Receipt</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </section>`;

    res.send(
      appLayout({
        site: 'manager',
        title: 'All Receipts',
        user: req.user,
        active: 'receipts',
        body,
        scripts: `<script>window.PFP_SITE = 'manager';</script>`,
      })
    );
  });

  router.get('/receipts.csv', (req, res) => {
    const filters = parseReceiptFilters(req.query);
    const receipts = queryReceipts(filters);
    const header = [
      'Receipt ID',
      'Date',
      'Nonprofit',
      'Organization Spent At',
      'Organization Type',
      'Amount (USD)',
      'Base Rate (pts per $1)',
      'Base Points',
      'Bonus Points',
      'Manual Adjustment Points',
      'Total Points',
      'Bonus Breakdown',
      'Split Group',
      'Split Total (USD)',
      'Receipt File',
      'Receipt File Name',
      'Note',
      'Logged By',
      'Logged By Email',
      'Created At',
    ];
    const lines = [header.map(csvEscape).join(',')];
    for (const r of receipts) {
      let breakdown = '';
      try {
        const list = JSON.parse(r.bonus_breakdown || '[]');
        breakdown = (list || []).map((b) => `${b.name}: ${b.points}`).join('; ');
      } catch {
        breakdown = '';
      }
      lines.push(
        [
          r.id,
          r.purchased_on,
          r.nonprofit_name || 'Manager',
          r.spent_org_name,
          r.spent_org_kind,
          centsToPlainDollars(r.amount_cents),
          r.base_rate,
          r.base_points,
          r.bonus_points,
          r.manual_adjustment_points,
          r.total_points,
          breakdown,
          r.split_group_id || '',
          r.split_total_cents ? centsToPlainDollars(r.split_total_cents) : '',
          r.receipt_file || '',
          r.receipt_file_name || '',
          r.note || '',
          r.logged_by_name || '',
          r.logged_by_email || '',
          r.created_at,
        ]
          .map(csvEscape)
          .join(',')
      );
    }
    const filename = `receipts-${todayISO()}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
  });

  function getReceipt(id) {
    return db
      .prepare(
        `SELECT r.*, so.name AS spent_org_name, so.kind AS spent_org_kind,
                no.name AS nonprofit_name, u.name AS logged_by_name, u.email AS logged_by_email
         FROM receipts r
         JOIN organizations so ON so.id = r.organization_id
         LEFT JOIN organizations no ON no.id = r.nonprofit_org_id
         JOIN users u ON u.id = r.logged_by_user_id
         WHERE r.id = ?`
      )
      .get(Number(id));
  }

  function renderManagerEdit(req, res, receipt, error) {
    const orgs = allOrgs();
    const npos = nonprofits();
    const adjustments = db
      .prepare(
        `SELECT a.*, u.name AS user_name, u.email AS user_email
         FROM bonus_adjustments a LEFT JOIN users u ON u.id = a.adjusted_by_user_id
         WHERE a.receipt_id = ? ORDER BY a.id DESC`
      )
      .all(receipt.id);

    const adjustmentRows = adjustments.length
      ? adjustments
          .map(
            (a) => `<tr>
              <td data-label="Points">${esc(formatPoints(a.points))}</td>
              <td data-label="Reason">${esc(a.reason)}</td>
              <td data-label="By">${esc(a.user_name || a.user_email || 'Manager')}</td>
              <td data-label="When">${esc(a.created_at.slice(0, 16).replace('T', ' '))} UTC</td>
            </tr>`
          )
          .join('')
      : '<tr><td colspan="4" class="pfp-empty">No manual adjustments on this receipt.</td></tr>';

    const body = `${pageTitle(`Edit receipt #${receipt.id}`, `Logged by ${esc(receipt.logged_by_name || receipt.logged_by_email)} · ${esc(receipt.purchased_on)}`)}
      ${flashHtml(req.query)}
      ${error ? `<div class="pfp-alert pfp-alert-err" role="alert">${esc(error)}</div>` : ''}
      <section class="pfp-card">
        <form method="post" action="/manager/receipts/${receipt.id}" enctype="multipart/form-data" class="pfp-form" data-purchase-form data-edit-form data-edit-manager-form>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Credited to nonprofit</span>
              <select name="nonprofit_org_id" data-credit-select>
                ${orgOptions(npos, receipt.nonprofit_org_id, { includeManager: true })}
              </select>
              <small class="pfp-hint">“Manager” keeps the points as a manager record with no nonprofit.</small>
            </label>
            <div class="pfp-field">
              <span class="pfp-label">Organization spent at</span>
              <div class="pfp-combo" data-combo>
                <input type="text" class="pfp-combo-input" placeholder="Search businesses and nonprofits…" autocomplete="off" data-combo-input aria-label="Search organizations" value="${esc(receipt.spent_org_name)}">
                <input type="hidden" name="organization_id" data-combo-value value="${receipt.organization_id}">
                <div class="pfp-combo-list" data-combo-list hidden></div>
              </div>
            </div>
          </div>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Amount spent (USD)</span>
              <input type="text" name="amount" inputmode="decimal" autocomplete="off" data-amount-input required value="${esc((receipt.amount_cents / 100).toFixed(2))}">
            </label>
            <label class="pfp-field">
              <span>Date of purchase</span>
              <input type="date" name="purchased_on" max="${esc(todayISO())}" data-date-input required value="${esc(receipt.purchased_on)}">
            </label>
          </div>
          ${
            receipt.split_group_id
              ? `<p class="pfp-note-box">This is one line of a split receipt (split total ${esc(formatCents(receipt.split_total_cents || 0))}). Saving changes updates only this line.</p>`
              : ''
          }
          <div class="pfp-field">
            <span class="pfp-label">Receipt photo or file</span>
            ${
              receipt.receipt_file
                ? `<p class="pfp-small">Current file: <a href="/manager/receipts/${receipt.id}/image" target="_blank" rel="noopener">${esc(receipt.receipt_file_name || 'View receipt')}</a></p>`
                : '<p class="pfp-small pfp-muted">No receipt attached.</p>'
            }
            <div class="pfp-upload-buttons">
              <button type="button" class="pfp-btn pfp-btn-secondary" data-file-trigger>Choose file</button>
              <input type="file" name="receipt" accept="image/*,application/pdf" class="pfp-visually-hidden" data-file-input>
            </div>
            <div class="pfp-file-status pfp-small pfp-muted" data-file-status>${receipt.receipt_file ? 'Choose a new file to replace the current receipt.' : 'No receipt attached.'}</div>
            <div class="pfp-scan-status" data-scan-status role="status"></div>
            <div class="pfp-receipt-preview" data-local-preview hidden></div>
          </div>
          ${pointsPreviewHtml('purchase')}
          <label class="pfp-field">
            <span>Note</span>
            <input type="text" name="note" maxlength="200" value="${esc(receipt.note || '')}">
          </label>
          <div class="pfp-button-row">
            <button type="submit" class="pfp-btn pfp-btn-primary">Save changes</button>
            <a class="pfp-btn pfp-btn-light" href="/manager/receipts">Back to all receipts</a>
          </div>
        </form>
      </section>

      <section class="pfp-card">
        <h2>Bonus breakdown</h2>
        <div class="pfp-breakdown-summary">
          <div class="pfp-preview-row"><span>Base points</span><strong>${esc(formatPoints(receipt.base_points))}</strong></div>
          <div class="pfp-preview-row"><span>Automatic bonus points</span><strong>${esc(formatPoints(receipt.bonus_points))}</strong></div>
          <div>${bonusBreakdownHtml(receipt.bonus_breakdown)}</div>
          <div class="pfp-preview-row"><span>Manual adjustments</span><strong>${esc(formatPoints(receipt.manual_adjustment_points))}</strong></div>
          <div class="pfp-preview-row pfp-preview-total"><span>Total points</span><strong>${esc(formatPoints(receipt.total_points))}</strong></div>
        </div>
        <p class="pfp-small pfp-muted">Base rates: business = 1,000,000 pts per $1; nonprofit = 2,000,000 pts per $1. Automatic bonuses use the rules active when this receipt is saved or edited.</p>
      </section>

      <section class="pfp-card">
        <h2>Adjust bonus points by hand</h2>
        <p class="pfp-muted">Add or remove points on this receipt. A short reason is required. Nonprofits cannot change their own bonus points.</p>
        <form method="post" action="/manager/receipts/${receipt.id}/adjustments" class="pfp-form pfp-form-inline">
          <label class="pfp-field">
            <span>Points (positive or negative)</span>
            <input type="text" name="points" inputmode="numeric" placeholder="e.g. 500000 or -250000" required>
          </label>
          <label class="pfp-field pfp-field-grow">
            <span>Reason</span>
            <input type="text" name="reason" maxlength="200" placeholder="Why is this adjustment needed?" required>
          </label>
          <button type="submit" class="pfp-btn pfp-btn-primary">Add adjustment</button>
        </form>
        <div class="pfp-table-wrap">
          <table class="pfp-table">
            <thead><tr><th>Points</th><th>Reason</th><th>By</th><th>When</th></tr></thead>
            <tbody>${adjustmentRows}</tbody>
          </table>
        </div>
      </section>

      <section class="pfp-card">
        <h2>Delete this receipt</h2>
        <p class="pfp-muted">Deleting removes the receipt, its points, its adjustments, and its receipt file (if no other split line uses the file).</p>
        <form method="post" action="/manager/receipts/${receipt.id}/delete" data-confirm="Delete this receipt? This cannot be undone.">
          <button type="submit" class="pfp-btn pfp-btn-danger">Delete receipt</button>
        </form>
      </section>`;

    res.send(
      appLayout({
        site: 'manager',
        title: `Edit receipt #${receipt.id}`,
        user: req.user,
        active: 'receipts',
        body,
        scripts: `<script>window.PFP_ORGS = ${orgJson()}; window.PFP_SITE = 'manager';</script>`,
      })
    );
  }

  router.get('/receipts/:id/edit', (req, res) => {
    const receipt = getReceipt(req.params.id);
    if (!receipt) return res.status(404).type('text/plain').send('Receipt not found.');
    renderManagerEdit(req, res, receipt, null);
  });

  router.post(
    '/receipts/:id',
    uploadSingle(upload, 'receipt', 'manager', '/manager/receipts'),
    (req, res) => {
      const receipt = getReceipt(req.params.id);
      if (!receipt) return res.status(404).type('text/plain').send('Receipt not found.');
      const editUrl = `/manager/receipts/${receipt.id}/edit`;
      const fail = (msg) => res.redirect(`${editUrl}?err=${encodeURIComponent(msg)}`);

      const orgId = Number(req.body.organization_id);
      const amountCents = dollarsToCents(req.body.amount);
      const date = String(req.body.purchased_on || '');
      const note = String(req.body.note || '').trim().slice(0, 200);

      let creditId = null;
      if (req.body.nonprofit_org_id !== undefined && String(req.body.nonprofit_org_id) !== '') {
        creditId = Number(req.body.nonprofit_org_id);
        const creditOrg = creditId
          ? db.prepare("SELECT id FROM organizations WHERE id = ? AND kind = 'nonprofit'").get(creditId)
          : null;
        if (!creditOrg) return fail('Choose a valid nonprofit to credit, or choose Manager.');
      }

      const org = orgId ? db.prepare('SELECT * FROM organizations WHERE id = ?').get(orgId) : null;
      if (!org) return fail('Choose an organization spent at from the list.');
      if (!amountCents) return fail('Enter an amount greater than $0.00 (for example 12.50).');
      if (!isValidDateISO(date)) return fail('Enter a valid purchase date.');
      if (date > todayISO()) return fail('The purchase date cannot be in the future.');

      let quote;
      try {
        quote = calculateQuote(db, { organizationId: orgId, amountCents, dateISO: date });
      } catch (err) {
        return fail(err.message);
      }

      let fileFields = {
        receipt_file: receipt.receipt_file,
        receipt_file_name: receipt.receipt_file_name,
        receipt_mime: receipt.receipt_mime,
      };
      let oldFile = null;
      if (req.file) {
        try {
          const saved = saveUploadedFile(dataDir, req.file);
          if (saved) {
            oldFile = receipt.receipt_file;
            fileFields = saved;
          }
        } catch (err) {
          console.error('Upload save failed:', err);
          return fail('Could not save the receipt file. Try again.');
        }
      }

      const adjustments = db
        .prepare('SELECT COALESCE(SUM(points), 0) AS s FROM bonus_adjustments WHERE receipt_id = ?')
        .get(receipt.id);
      const manualTotal = Number(adjustments.s) || 0;
      const totalPoints = quote.basePoints + quote.bonusPoints + manualTotal;

      db.prepare(
        `UPDATE receipts SET
           nonprofit_org_id = ?, organization_id = ?, amount_cents = ?, purchased_on = ?,
           base_rate = ?, base_points = ?, bonus_points = ?, bonus_breakdown = ?,
           manual_adjustment_points = ?, total_points = ?, note = ?,
           receipt_file = ?, receipt_file_name = ?, receipt_mime = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        creditId,
        orgId,
        amountCents,
        date,
        quote.baseRate,
        quote.basePoints,
        quote.bonusPoints,
        JSON.stringify(quote.bonusLines),
        manualTotal,
        totalPoints,
        note,
        fileFields.receipt_file,
        fileFields.receipt_file_name,
        fileFields.receipt_mime,
        nowIso(),
        receipt.id
      );

      if (oldFile && oldFile !== fileFields.receipt_file) deleteFileIfUnused(db, dataDir, oldFile);
      res.redirect(`${editUrl}${queryString({ msg: `Receipt updated: ${formatPoints(totalPoints)}.` })}`);
    }
  );

  router.post('/receipts/:id/delete', (req, res) => {
    const receipt = getReceipt(req.params.id);
    if (!receipt) return res.status(404).type('text/plain').send('Receipt not found.');
    db.prepare('DELETE FROM receipts WHERE id = ?').run(receipt.id);
    deleteFileIfUnused(db, dataDir, receipt.receipt_file);
    res.redirect(`/manager/receipts${queryString({ msg: `Receipt #${receipt.id} deleted.` })}`);
  });

  router.post('/receipts/:id/adjustments', (req, res) => {
    const receipt = getReceipt(req.params.id);
    if (!receipt) return res.status(404).type('text/plain').send('Receipt not found.');
    const editUrl = `/manager/receipts/${receipt.id}/edit`;
    const points = parsePointsInteger(req.body.points);
    const reason = String(req.body.reason || '').trim().slice(0, 200);
    if (points === null || points === 0) {
      return res.redirect(`${editUrl}?err=${encodeURIComponent('Enter a whole number of points to add or remove (not zero), for example 500000 or -250000.')}`);
    }
    if (!reason) {
      return res.redirect(`${editUrl}?err=${encodeURIComponent('Enter a short reason for the adjustment.')}`);
    }

    const now = nowIso();
    db.prepare('INSERT INTO bonus_adjustments (receipt_id, points, reason, adjusted_by_user_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
      receipt.id,
      points,
      reason,
      req.user.id,
      now
    );
    const sum = db.prepare('SELECT COALESCE(SUM(points), 0) AS s FROM bonus_adjustments WHERE receipt_id = ?').get(receipt.id).s;
    const total = Number(receipt.base_points) + Number(receipt.bonus_points) + Number(sum);
    db.prepare('UPDATE receipts SET manual_adjustment_points = ?, total_points = ?, updated_at = ? WHERE id = ?').run(
      Number(sum),
      total,
      now,
      receipt.id
    );
    res.redirect(`${editUrl}${queryString({ msg: `Adjustment added: ${formatPoints(points)}. New total: ${formatPoints(total)}.` })}`);
  });

  router.get('/receipts/:id/image', (req, res) => {
    const receipt = getReceipt(req.params.id);
    if (!receipt) return res.status(404).type('text/plain').send('Receipt not found.');
    sendReceiptFile(res, dataDir, receipt);
  });

  // ================= UPLOAD & SPLIT =================
  function splitLineHtml(index) {
    return `<div class="split-line" data-split-line>
      <div class="split-line-head">
        <strong data-split-line-title>Line ${index}</strong>
        <button type="button" class="pfp-btn pfp-btn-small pfp-btn-light" data-remove-line>Remove</button>
      </div>
      <div class="pfp-form-row">
        <div class="pfp-field">
          <span class="pfp-label">Organization spent at</span>
          <div class="pfp-combo" data-combo>
            <input type="text" class="pfp-combo-input" placeholder="Search businesses and nonprofits…" autocomplete="off" data-combo-input aria-label="Search organizations">
            <input type="hidden" name="split_org_id" data-combo-value>
            <div class="pfp-combo-list" data-combo-list hidden></div>
          </div>
        </div>
        <label class="pfp-field">
          <span>Amount (USD)</span>
          <input type="text" name="split_amount" inputmode="decimal" autocomplete="off" placeholder="0.00" data-split-amount>
        </label>
      </div>
      <div class="split-preview" data-split-preview><span class="pfp-muted pfp-small">Choose an organization and amount to see the points for this line.</span></div>
    </div>`;
  }

  router.get('/upload', (req, res) => {
    const npos = nonprofits();
    const body = `${pageTitle('Upload & Split a Receipt', 'Upload a manager receipt, enter the total, and split it across one or more organizations.')}
      ${flashHtml(req.query)}
      <section class="pfp-card">
        <form method="post" action="/manager/upload" enctype="multipart/form-data" class="pfp-form" data-split-form>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Receipt photo or file</span>
              <input type="file" name="receipt" accept="image/*,application/pdf" required data-file-input>
            </label>
            <label class="pfp-field">
              <span>Date of purchase</span>
              <input type="date" name="purchased_on" value="${esc(todayISO())}" max="${esc(todayISO())}" required data-split-date>
            </label>
          </div>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Receipt total (USD)</span>
              <input type="text" name="total" inputmode="decimal" autocomplete="off" placeholder="0.00" required data-split-total>
            </label>
            <label class="pfp-field">
              <span>Credit this receipt to</span>
              <select name="credit_org_id">
                ${orgOptions(npos, null, { includeManager: true })}
              </select>
              <small class="pfp-hint">Leave as “Manager” to keep the points as a manager record, or choose one nonprofit for all split lines.</small>
            </label>
          </div>

          <div class="pfp-subcard">
            <h3>Split lines</h3>
            <p class="pfp-muted">Each split line becomes its own receipt record with its own points. The split lines must add up to the receipt total.</p>
            <div data-split-lines>
              ${splitLineHtml(1)}
              ${splitLineHtml(2)}
            </div>
            <template id="split-line-template">${splitLineHtml(3)}</template>
            <button type="button" class="pfp-btn pfp-btn-secondary" data-add-line>Add split line</button>
          </div>

          <div class="split-summary" data-split-summary>
            <div class="pfp-preview-row"><span>Receipt total</span><strong data-split-total-display>$0.00</strong></div>
            <div class="pfp-preview-row"><span>Split lines total</span><strong data-split-sum-display>$0.00</strong></div>
            <div class="pfp-preview-row pfp-preview-total"><span>Remaining</span><strong data-split-remaining-display>$0.00</strong></div>
            <div class="pfp-alert pfp-alert-err" data-split-warning hidden></div>
          </div>

          <label class="pfp-field">
            <span>Note (optional)</span>
            <input type="text" name="note" maxlength="200" placeholder="For example: November supplies run">
          </label>

          <button type="submit" class="pfp-btn pfp-btn-primary pfp-btn-block" data-split-submit>Save split receipt</button>
          <p class="pfp-hint">The save button stays blocked until the split lines add up to the receipt total.</p>
        </form>
      </section>`;

    res.send(
      appLayout({
        site: 'manager',
        title: 'Upload & Split',
        user: req.user,
        active: 'upload',
        body,
        scripts: `<script>window.PFP_ORGS = ${orgJson()}; window.PFP_SITE = 'manager';</script>`,
      })
    );
  });

  router.post(
    '/upload',
    uploadSingle(upload, 'receipt', 'manager', '/manager/upload'),
    (req, res) => {
      const fail = (msg) => res.redirect(`/manager/upload${queryString({ err: msg })}`);
      const totalCents = dollarsToCents(req.body.total);
      const date = String(req.body.purchased_on || '');
      const note = String(req.body.note || '').trim().slice(0, 200);

      if (!req.file) return fail('Attach the receipt photo or file for this receipt.');
      if (!totalCents) return fail('Enter a receipt total greater than $0.00 (for example 100.00).');
      if (!isValidDateISO(date)) return fail('Enter a valid purchase date.');
      if (date > todayISO()) return fail('The purchase date cannot be in the future.');

      let creditId = null;
      if (req.body.credit_org_id !== undefined && String(req.body.credit_org_id) !== '') {
        creditId = Number(req.body.credit_org_id);
        const creditOrg = creditId
          ? db.prepare("SELECT id FROM organizations WHERE id = ? AND kind = 'nonprofit'").get(creditId)
          : null;
        if (!creditOrg) return fail('Choose a valid nonprofit to credit, or leave it as Manager.');
      }

      let orgIds = req.body.split_org_id;
      let amounts = req.body.split_amount;
      orgIds = Array.isArray(orgIds) ? orgIds : orgIds !== undefined ? [orgIds] : [];
      amounts = Array.isArray(amounts) ? amounts : amounts !== undefined ? [amounts] : [];
      if (orgIds.length !== amounts.length) return fail('Each split line needs an organization and an amount.');

      const lines = [];
      let sumCents = 0;
      for (let i = 0; i < orgIds.length; i += 1) {
        const orgId = Number(orgIds[i]);
        const cents = dollarsToCents(amounts[i]);
        if (!orgId) return fail(`Split line ${i + 1}: choose an organization spent at.`);
        if (!cents) return fail(`Split line ${i + 1}: enter an amount greater than $0.00.`);
        const org = db.prepare('SELECT * FROM organizations WHERE id = ?').get(orgId);
        if (!org) return fail(`Split line ${i + 1}: choose an organization from the list.`);
        sumCents += cents;
        lines.push({ orgId, cents });
      }
      if (!lines.length) return fail('Add at least one split line.');
      if (sumCents !== totalCents) {
        return fail(
          `The split lines must add up to the receipt total (${formatCents(totalCents)}). The split lines add up to ${formatCents(sumCents)}.`
        );
      }

      let saved;
      try {
        saved = saveUploadedFile(dataDir, req.file);
      } catch (err) {
        console.error('Upload save failed:', err);
        return fail('Could not save the receipt file. Try again.');
      }
      if (!saved) return fail('Attach the receipt photo or file for this receipt.');

      const splitGroupId = crypto.randomUUID();
      const now = nowIso();
      const insert = db.prepare(
        `INSERT INTO receipts
          (owner_type, nonprofit_org_id, logged_by_user_id, organization_id, amount_cents, purchased_on,
           base_rate, base_points, bonus_points, bonus_breakdown, manual_adjustment_points, total_points,
           note, receipt_file, receipt_file_name, receipt_mime, split_group_id, split_total_cents, created_at, updated_at)
         VALUES ('manager', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      try {
        db.exec('BEGIN IMMEDIATE');
        for (const line of lines) {
          const quote = calculateQuote(db, { organizationId: line.orgId, amountCents: line.cents, dateISO: date });
          insert.run(
            creditId,
            req.user.id,
            line.orgId,
            line.cents,
            date,
            quote.baseRate,
            quote.basePoints,
            quote.bonusPoints,
            JSON.stringify(quote.bonusLines),
            quote.totalPoints,
            note,
            saved.receipt_file,
            saved.receipt_file_name,
            saved.receipt_mime,
            splitGroupId,
            totalCents,
            now,
            now
          );
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        console.error('Split save failed:', err);
        deleteFileIfUnused(db, dataDir, saved.receipt_file);
        return fail('Could not save the split receipt. Try again.');
      }

      res.redirect(
        `/manager/receipts${queryString({
          msg: `Split receipt saved as ${lines.length} record${lines.length === 1 ? '' : 's'} totaling ${formatCents(totalCents)}.`,
        })}`
      );
    }
  );

  // ================= BONUS RULES =================
  function validateRule(body) {
    const errors = [];
    const name = String(body.name || '').trim().slice(0, 120);
    if (!name) errors.push('Enter a rule name.');

    const appliesTo = String(body.applies_to || '');
    if (!GROUP_LABELS[appliesTo]) errors.push('Choose which organizations the rule applies to.');

    let organizationId = null;
    if (appliesTo === 'specific_organization') {
      organizationId = Number(body.organization_id);
      const org = organizationId ? db.prepare('SELECT id FROM organizations WHERE id = ?').get(organizationId) : null;
      if (!org) errors.push('Choose the specific organization for this rule.');
    }

    let minAmountCents = null;
    let maxAmountCents = null;
    if (String(body.min_amount || '').trim() !== '') {
      minAmountCents = dollarsToCents(body.min_amount);
      if (!minAmountCents) errors.push('Minimum amount must be a dollar amount greater than $0.00 (for example 50 or 50.00).');
    }
    if (String(body.max_amount || '').trim() !== '') {
      maxAmountCents = dollarsToCents(body.max_amount);
      if (!maxAmountCents) errors.push('Maximum amount must be a dollar amount greater than $0.00 (for example 99.99).');
    }
    if (minAmountCents && maxAmountCents && minAmountCents > maxAmountCents) {
      errors.push('Minimum amount cannot be larger than maximum amount.');
    }

    const bonusType = String(body.bonus_type || '');
    if (bonusType !== 'flat' && bonusType !== 'per_dollar') errors.push('Choose a bonus type.');

    let bonusValue = null;
    const rawValue = String(body.bonus_value || '').replace(/[,\s]/g, '');
    if (!/^\d+$/.test(rawValue)) {
      errors.push('Bonus value must be a whole number of points (or points per $1).');
    } else {
      bonusValue = Number(rawValue);
      if (!Number.isSafeInteger(bonusValue) || bonusValue <= 0 || bonusValue > 1_000_000_000_000) {
        errors.push('Bonus value must be a positive whole number of points.');
      }
    }

    const startDate = String(body.start_date || '').trim() || null;
    const endDate = String(body.end_date || '').trim() || null;
    if (startDate && !isValidDateISO(startDate)) errors.push('Start date is not a valid date.');
    if (endDate && !isValidDateISO(endDate)) errors.push('End date is not a valid date.');
    if (startDate && endDate && isValidDateISO(startDate) && isValidDateISO(endDate) && startDate > endDate) {
      errors.push('Start date cannot be after end date.');
    }

    const active = body.active === 'on' || body.active === '1' || body.active === 'true' ? 1 : 0;

    return {
      errors,
      rule: {
        name,
        active,
        start_date: startDate,
        end_date: endDate,
        applies_to: appliesTo,
        organization_id: organizationId,
        min_amount_cents: minAmountCents,
        max_amount_cents: maxAmountCents,
        bonus_type: bonusType,
        bonus_value: bonusValue,
      },
    };
  }

  function renderRuleForm(req, res, rule, { isNew, error }) {
    const orgs = allOrgs();
    const errors = [];
    if (error) errors.push(error);

    const selectedOrgId = rule.organization_id ? Number(rule.organization_id) : null;
    const appliesOptions = Object.entries(GROUP_LABELS)
      .map(([key, label]) => `<option value="${key}"${rule.applies_to === key ? ' selected' : ''}>${esc(label)}</option>`)
      .join('');
    const orgSelectOptions = [
      '<option value="">Select an organization…</option>',
      ...orgs.map(
        (o) =>
          `<option value="${o.id}"${selectedOrgId === o.id ? ' selected' : ''}>${esc(o.name)} (${o.kind === 'nonprofit' ? 'Nonprofit' : 'Business'})</option>`
      ),
    ].join('');

    const minVal = rule.min_amount_cents ? esc(centsToPlainDollars(rule.min_amount_cents)) : '';
    const maxVal = rule.max_amount_cents ? esc(centsToPlainDollars(rule.max_amount_cents)) : '';

    const body = `${pageTitle(isNew ? 'New Bonus Rule' : 'Edit Bonus Rule', 'Bonus rules add bonus points automatically to matching purchases.')}
      ${errors.length ? `<div class="pfp-alert pfp-alert-err" role="alert">${errors.map(esc).join('<br>')}</div>` : ''}
      <section class="pfp-card">
        <form method="post" action="${isNew ? '/manager/rules' : `/manager/rules/${rule.id}`}" class="pfp-form" data-rule-form>
          <label class="pfp-field">
            <span>Rule name</span>
            <input type="text" name="name" maxlength="120" required value="${esc(rule.name || '')}" placeholder="For example: Pinnacle Partner bonus">
          </label>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Applies to</span>
              <select name="applies_to" data-applies-to>
                ${appliesOptions}
              </select>
            </label>
            <label class="pfp-field" data-specific-org-field>
              <span>Specific organization</span>
              <select name="organization_id">${orgSelectOptions}</select>
              <small class="pfp-hint">Used only when “One specific organization” is chosen.</small>
            </label>
          </div>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Minimum amount spent (optional)</span>
              <input type="text" name="min_amount" inputmode="decimal" value="${minVal}" placeholder="For example 50.00">
            </label>
            <label class="pfp-field">
              <span>Maximum amount spent (optional)</span>
              <input type="text" name="max_amount" inputmode="decimal" value="${maxVal}" placeholder="For example 99.99">
            </label>
          </div>
          <p class="pfp-hint">Spending tiers: set a minimum, a maximum, or both. Leave both blank to apply to any amount.</p>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Bonus type</span>
              <select name="bonus_type" data-bonus-type>
                <option value="flat"${rule.bonus_type === 'flat' ? ' selected' : ''}>Flat number of points</option>
                <option value="per_dollar"${rule.bonus_type === 'per_dollar' ? ' selected' : ''}>Extra points per $1</option>
              </select>
            </label>
            <label class="pfp-field">
              <span>Bonus amount (whole number of points)</span>
              <input type="text" name="bonus_value" inputmode="numeric" required value="${rule.bonus_value ? esc(String(rule.bonus_value)) : ''}" placeholder="For example 1000000">
              <small class="pfp-hint" data-bonus-value-hint></small>
            </label>
          </div>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Start date (optional)</span>
              <input type="date" name="start_date" value="${esc(rule.start_date || '')}">
            </label>
            <label class="pfp-field">
              <span>End date (optional)</span>
              <input type="date" name="end_date" value="${esc(rule.end_date || '')}">
            </label>
          </div>
          <label class="pfp-checkbox">
            <input type="checkbox" name="active" ${Number(rule.active) === 1 || rule.active === true ? 'checked' : ''}>
            <span>Rule is on</span>
          </label>
          <div class="pfp-button-row">
            <button type="submit" class="pfp-btn pfp-btn-primary">${isNew ? 'Create rule' : 'Save rule'}</button>
            <a class="pfp-btn pfp-btn-light" href="/manager/rules">Cancel</a>
          </div>
        </form>
      </section>`;

    res.send(
      appLayout({
        site: 'manager',
        title: isNew ? 'New Bonus Rule' : 'Edit Bonus Rule',
        user: req.user,
        active: 'rules',
        body,
        scripts: `<script>window.PFP_SITE = 'manager';</script>`,
      })
    );
  }

  router.get('/rules', (req, res) => {
    const rules = db.prepare('SELECT * FROM bonus_rules ORDER BY id DESC').all();
    const orgs = allOrgs();
    const orgsById = new Map(orgs.map((o) => [o.id, o]));
    const dateLabel = (r) => {
      if (!r.start_date && !r.end_date) return 'Always';
      if (r.start_date && r.end_date) return `${r.start_date} to ${r.end_date}`;
      if (r.start_date) return `From ${r.start_date}`;
      return `Until ${r.end_date}`;
    };

    const rows = rules.length
      ? rules
          .map(
            (rule) => `<tr>
              <td data-label="Rule"><strong>${esc(rule.name)}</strong></td>
              <td data-label="Applies to">${esc(appliesToLabel(rule, orgsById))}</td>
              <td data-label="Amount">${esc(ruleAmountLabel(rule))}</td>
              <td data-label="Bonus">${esc(ruleBonusLabel(rule))}</td>
              <td data-label="Dates">${esc(dateLabel(rule))}</td>
              <td data-label="Status"><span class="pfp-pill ${Number(rule.active) ? 'pfp-pill-on' : 'pfp-pill-off'}">${Number(rule.active) ? 'On' : 'Off'}</span></td>
              <td data-label="Actions" class="pfp-actions">
                <a class="pfp-btn pfp-btn-small pfp-btn-secondary" href="/manager/rules/${rule.id}/edit">Edit</a>
                <form method="post" action="/manager/rules/${rule.id}/toggle" class="pfp-inline-form">
                  <button type="submit" class="pfp-btn pfp-btn-small pfp-btn-light">${Number(rule.active) ? 'Turn off' : 'Turn on'}</button>
                </form>
                <form method="post" action="/manager/rules/${rule.id}/delete" class="pfp-inline-form" data-confirm="Delete this rule? Existing receipts keep the bonus points they already have.">
                  <button type="submit" class="pfp-btn pfp-btn-small pfp-btn-danger">Delete</button>
                </form>
              </td>
            </tr>`
          )
          .join('')
      : '<tr><td colspan="7" class="pfp-empty">No bonus rules yet. Bonus points are 0 until you add rules.</td></tr>';

    const body = `${pageTitle('Bonus Rules', 'Enter and change the bonus rules without code changes.')}
      ${flashHtml(req.query)}
      <section class="pfp-card">
        <div class="pfp-note-box">
          <strong>Placeholder until the owner’s bonus rules document arrives.</strong>
          No rules are pre-filled. Until you add rules, bonus points are 0 and the base rate (1,000,000 pts per $1 at a business, 2,000,000 pts per $1 at a nonprofit) still applies. When two rules match the same purchase, their bonus points are added together. Rules apply to receipts saved or edited from then on; receipts keep the bonus breakdown they were saved with.
        </div>
        <div class="pfp-card-head">
          <h2>Rules</h2>
          <a class="pfp-btn pfp-btn-primary" href="/manager/rules/new">Add bonus rule</a>
        </div>
        <div class="pfp-table-wrap">
          <table class="pfp-table">
            <thead>
              <tr><th>Rule</th><th>Applies to</th><th>Amount spent</th><th>Bonus</th><th>Dates</th><th>Status</th><th>Actions</th></tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </section>`;

    res.send(
      appLayout({
        site: 'manager',
        title: 'Bonus Rules',
        user: req.user,
        active: 'rules',
        body,
        scripts: `<script>window.PFP_SITE = 'manager';</script>`,
      })
    );
  });

  router.get('/rules/new', (req, res) => {
    renderRuleForm(
      req,
      res,
      {
        name: '',
        active: 1,
        start_date: '',
        end_date: '',
        applies_to: 'all',
        organization_id: null,
        min_amount_cents: null,
        max_amount_cents: null,
        bonus_type: 'flat',
        bonus_value: '',
      },
      { isNew: true, error: null }
    );
  });

  router.post('/rules', (req, res) => {
    const { errors, rule } = validateRule(req.body);
    if (errors.length) {
      return renderRuleForm(req, res, { ...rule, active: rule.active }, { isNew: true, error: errors.join(' ') });
    }
    const now = nowIso();
    db.prepare(
      `INSERT INTO bonus_rules
        (name, active, start_date, end_date, applies_to, organization_id, min_amount_cents, max_amount_cents, bonus_type, bonus_value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      rule.name,
      rule.active,
      rule.start_date,
      rule.end_date,
      rule.applies_to,
      rule.organization_id,
      rule.min_amount_cents,
      rule.max_amount_cents,
      rule.bonus_type,
      rule.bonus_value,
      now,
      now
    );
    res.redirect(`/manager/rules${queryString({ msg: `Rule created: ${rule.name}. It now applies to new and edited receipts.` })}`);
  });

  router.get('/rules/:id/edit', (req, res) => {
    const rule = db.prepare('SELECT * FROM bonus_rules WHERE id = ?').get(Number(req.params.id));
    if (!rule) return res.status(404).type('text/plain').send('Rule not found.');
    renderRuleForm(req, res, rule, { isNew: false, error: null });
  });

  router.post('/rules/:id', (req, res) => {
    const rule = db.prepare('SELECT * FROM bonus_rules WHERE id = ?').get(Number(req.params.id));
    if (!rule) return res.status(404).type('text/plain').send('Rule not found.');
    const { errors, rule: data } = validateRule(req.body);
    if (errors.length) {
      return renderRuleForm(req, res, { ...data, id: rule.id }, { isNew: false, error: errors.join(' ') });
    }
    db.prepare(
      `UPDATE bonus_rules SET
         name = ?, active = ?, start_date = ?, end_date = ?, applies_to = ?, organization_id = ?,
         min_amount_cents = ?, max_amount_cents = ?, bonus_type = ?, bonus_value = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      data.name,
      data.active,
      data.start_date,
      data.end_date,
      data.applies_to,
      data.organization_id,
      data.min_amount_cents,
      data.max_amount_cents,
      data.bonus_type,
      data.bonus_value,
      nowIso(),
      rule.id
    );
    res.redirect(`/manager/rules${queryString({ msg: `Rule updated: ${data.name}.` })}`);
  });

  router.post('/rules/:id/toggle', (req, res) => {
    const rule = db.prepare('SELECT * FROM bonus_rules WHERE id = ?').get(Number(req.params.id));
    if (!rule) return res.status(404).type('text/plain').send('Rule not found.');
    const next = Number(rule.active) ? 0 : 1;
    db.prepare('UPDATE bonus_rules SET active = ?, updated_at = ? WHERE id = ?').run(next, nowIso(), rule.id);
    res.redirect(`/manager/rules${queryString({ msg: `Rule turned ${next ? 'on' : 'off'}: ${rule.name}.` })}`);
  });

  router.post('/rules/:id/delete', (req, res) => {
    const rule = db.prepare('SELECT * FROM bonus_rules WHERE id = ?').get(Number(req.params.id));
    if (!rule) return res.status(404).type('text/plain').send('Rule not found.');
    db.prepare('DELETE FROM bonus_rules WHERE id = ?').run(rule.id);
    res.redirect(`/manager/rules${queryString({ msg: `Rule deleted: ${rule.name}. Existing receipts keep their saved bonus points.` })}`);
  });

  // ================= ORGANIZATIONS =================
  function renderOrgForm(req, res, org, { isNew, error }) {
    const body = `${pageTitle(isNew ? 'Add Organization' : 'Edit Organization', 'Businesses and nonprofits both appear in the spending lists. Businesses never log in.')}
      ${error ? `<div class="pfp-alert pfp-alert-err" role="alert">${esc(error)}</div>` : ''}
      <section class="pfp-card">
        <form method="post" action="${isNew ? '/manager/organizations' : `/manager/organizations/${org.id}`}" class="pfp-form">
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Type</span>
              <select name="kind" required>
                <option value="business"${org.kind === 'business' ? ' selected' : ''}>Business</option>
                <option value="nonprofit"${org.kind === 'nonprofit' ? ' selected' : ''}>Nonprofit</option>
              </select>
            </label>
            <label class="pfp-field">
              <span>Name</span>
              <input type="text" name="name" required maxlength="160" value="${esc(org.name || '')}">
            </label>
          </div>
          <label class="pfp-field">
            <span>Category / type (optional)</span>
            <input type="text" name="category" maxlength="120" value="${esc(org.category || '')}" placeholder="For example: Restaurant, Animal Rescue">
          </label>
          <label class="pfp-field">
            <span>Description (optional)</span>
            <textarea name="description" rows="3" maxlength="1000">${esc(org.description || '')}</textarea>
          </label>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Tags (optional)</span>
              <input type="text" name="tags" maxlength="300" value="${esc(org.tags || '')}" placeholder="For example: #Pinnacle Partner">
            </label>
            <label class="pfp-field">
              <span>Website (optional)</span>
              <input type="url" name="site_url" maxlength="400" value="${esc(org.site_url || '')}" placeholder="https://example.com">
            </label>
          </div>
          <label class="pfp-checkbox">
            <input type="checkbox" name="is_pinnacle" ${Number(org.is_pinnacle) ? 'checked' : ''}>
            <span>Pinnacle Partner (use for the Pinnacle Partners bonus group)</span>
          </label>
          ${
            !isNew && org.source && org.source !== 'manual'
              ? '<p class="pfp-note-box">This organization came from the Google Sheet. Saving changes here marks it as edited by the manager, so future sheet syncs will not overwrite it.</p>'
              : ''
          }
          <div class="pfp-button-row">
            <button type="submit" class="pfp-btn pfp-btn-primary">${isNew ? 'Add organization' : 'Save organization'}</button>
            <a class="pfp-btn pfp-btn-light" href="/manager/organizations">Cancel</a>
          </div>
        </form>
      </section>`;

    res.send(
      appLayout({
        site: 'manager',
        title: isNew ? 'Add Organization' : 'Edit Organization',
        user: req.user,
        active: 'organizations',
        body,
        scripts: `<script>window.PFP_SITE = 'manager';</script>`,
      })
    );
  }

  function orgFromBody(body) {
    const kind = body.kind === 'nonprofit' ? 'nonprofit' : body.kind === 'business' ? 'business' : '';
    const name = String(body.name || '').trim().slice(0, 160);
    let siteUrl = String(body.site_url || '').trim().slice(0, 400);
    if (siteUrl && !/^https?:\/\//i.test(siteUrl)) siteUrl = `https://${siteUrl}`;
    const isPinnacle = body.is_pinnacle === 'on' || body.is_pinnacle === '1' ? 1 : 0;
    const org = {
      kind,
      name,
      category: String(body.category || '').trim().slice(0, 120),
      description: String(body.description || '').trim().slice(0, 1000),
      tags: String(body.tags || '').trim().slice(0, 300),
      site_url: siteUrl,
      is_pinnacle: isPinnacle,
    };
    let error = null;
    if (!kind) error = 'Choose Business or Nonprofit.';
    else if (!name) error = 'Enter the organization name.';
    else if (siteUrl) {
      try {
        const u = new URL(siteUrl);
        if (!/^https?:$/.test(u.protocol)) throw new Error('bad protocol');
      } catch {
        error = 'Enter a valid website address starting with https://';
      }
    }
    return { org, error };
  }

  router.get('/organizations', (req, res) => {
    const orgs = allOrgs();
    const sync = getSyncState(db);
    const syncLine = sync
      ? `${sync.last_success_at ? `Last successful sync: ${esc(sync.last_success_at.slice(0, 16).replace('T', ' '))} UTC (${Number(sync.business_count)} businesses, ${Number(sync.nonprofit_count)} nonprofits).` : 'No successful sync yet.'} ${sync.last_result ? esc(sync.last_result) : ''}`
      : 'No sheet sync has run yet.';

    const rows = orgs
      .map(
        (org) => `<tr>
          <td data-label="Name"><strong>${esc(org.name)}</strong>${org.is_pinnacle ? ' <span class="pfp-pill pfp-pill-pinnacle">Pinnacle</span>' : ''}</td>
          <td data-label="Type"><span class="pfp-pill pfp-pill-${org.kind}">${org.kind === 'nonprofit' ? 'Nonprofit' : 'Business'}</span></td>
          <td data-label="Category">${esc(org.category || '—')}</td>
          <td data-label="Website">${org.site_url ? `<a href="${esc(org.site_url)}" target="_blank" rel="noopener noreferrer">${esc(org.site_url.replace(/^https?:\/\//, '').slice(0, 40))}</a>` : '—'}</td>
          <td data-label="Source">${org.source === 'sheet' ? (Number(org.manager_edited) ? 'Sheet (edited here)' : 'Google Sheet') : org.source === 'snapshot' ? 'Sheet snapshot' : 'Added here'}</td>
          <td data-label="Actions"><a class="pfp-btn pfp-btn-small pfp-btn-secondary" href="/manager/organizations/${org.id}/edit">Edit</a></td>
        </tr>`
      )
      .join('');

    const body = `${pageTitle('Organizations', 'Businesses and nonprofits in the network. Businesses only appear as names; they never log in.')}
      ${flashHtml(req.query)}
      <section class="pfp-card">
        <div class="pfp-card-head">
          <div>
            <h2>Google Sheet sync</h2>
            <p class="pfp-small pfp-muted">${syncLine}</p>
          </div>
          <form method="post" action="/manager/organizations/sync">
            <button type="submit" class="pfp-btn pfp-btn-secondary">Sync from Google Sheet</button>
          </form>
        </div>
        <p class="pfp-small pfp-muted">New rows from the business tab and the nonprofit tab are added automatically. Organizations you edit here keep your changes. The server also syncs automatically when it starts and every few hours.</p>
      </section>
      <section class="pfp-card">
        <div class="pfp-card-head">
          <h2>All organizations (${orgs.length})</h2>
          <a class="pfp-btn pfp-btn-primary" href="/manager/organizations/new">Add organization</a>
        </div>
        <div class="pfp-table-wrap">
          <table class="pfp-table">
            <thead><tr><th>Name</th><th>Type</th><th>Category</th><th>Website</th><th>Source</th><th>Actions</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="6" class="pfp-empty">No organizations yet. Run a sheet sync or add one.</td></tr>'}</tbody>
          </table>
        </div>
      </section>`;

    res.send(
      appLayout({
        site: 'manager',
        title: 'Organizations',
        user: req.user,
        active: 'organizations',
        body,
        scripts: `<script>window.PFP_SITE = 'manager';</script>`,
      })
    );
  });

  router.post('/organizations/sync', async (req, res) => {
    const result = await syncFromSheets(db);
    if (result.ok) {
      res.redirect(`/manager/organizations${queryString({ msg: result.message })}`);
    } else {
      res.redirect(`/manager/organizations${queryString({ err: result.message })}`);
    }
  });

  router.get('/organizations/new', (req, res) => {
    renderOrgForm(
      req,
      res,
      { kind: 'business', name: '', category: '', description: '', tags: '', site_url: '', is_pinnacle: 0, source: 'manual' },
      { isNew: true, error: null }
    );
  });

  router.post('/organizations', (req, res) => {
    const { org, error } = orgFromBody(req.body);
    if (error) return renderOrgForm(req, res, { ...org, source: 'manual' }, { isNew: true, error });
    const now = nowIso();
    db.prepare(
      `INSERT INTO organizations (kind, name, category, description, tags, site_url, is_pinnacle, source, external_key, manager_edited, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', NULL, 0, ?, ?)`
    ).run(org.kind, org.name, org.category, org.description, org.tags, org.site_url, org.is_pinnacle, now, now);
    res.redirect(`/manager/organizations${queryString({ msg: `Organization added: ${org.name}.` })}`);
  });

  router.get('/organizations/:id/edit', (req, res) => {
    const org = db.prepare('SELECT * FROM organizations WHERE id = ?').get(Number(req.params.id));
    if (!org) return res.status(404).type('text/plain').send('Organization not found.');
    renderOrgForm(req, res, org, { isNew: false, error: null });
  });

  router.post('/organizations/:id', (req, res) => {
    const org = db.prepare('SELECT * FROM organizations WHERE id = ?').get(Number(req.params.id));
    if (!org) return res.status(404).type('text/plain').send('Organization not found.');
    const { org: data, error } = orgFromBody(req.body);
    if (error) return renderOrgForm(req, res, { ...org, ...data }, { isNew: false, error });
    db.prepare(
      `UPDATE organizations SET kind = ?, name = ?, category = ?, description = ?, tags = ?, site_url = ?, is_pinnacle = ?, manager_edited = 1, updated_at = ? WHERE id = ?`
    ).run(data.kind, data.name, data.category, data.description, data.tags, data.site_url, data.is_pinnacle, nowIso(), org.id);
    res.redirect(`/manager/organizations${queryString({ msg: `Organization updated: ${data.name}.` })}`);
  });

  // ================= ACCOUNTS =================
  router.get('/accounts', (req, res) => {
    const users = db
      .prepare(
        `SELECT u.*, o.name AS org_name
         FROM users u LEFT JOIN organizations o ON o.id = u.org_id
         ORDER BY (u.role = 'manager') DESC, o.name COLLATE NOCASE ASC, u.email ASC`
      )
      .all();
    const npos = nonprofits();

    const rows = users
      .map(
        (u) => `<tr>
          <td data-label="Email"><strong>${esc(u.email)}</strong></td>
          <td data-label="Name">${esc(u.name || '—')}</td>
          <td data-label="Role"><span class="pfp-pill pfp-pill-${u.role}">${u.role === 'manager' ? 'Manager' : 'Nonprofit'}</span></td>
          <td data-label="Organization">${u.role === 'nonprofit' ? esc(u.org_name || '—') : '—'}</td>
          <td data-label="Status"><span class="pfp-pill ${Number(u.is_active) ? 'pfp-pill-on' : 'pfp-pill-off'}">${Number(u.is_active) ? 'Active' : 'Removed'}</span></td>
          <td data-label="Actions" class="pfp-actions">
            ${
              Number(u.is_active)
                ? `<form method="post" action="/manager/accounts/${u.id}/password" class="pfp-inline-form pfp-password-form">
                    <input type="password" name="password" minlength="8" placeholder="New password (8+ chars)" required aria-label="New password for ${esc(u.email)}">
                    <button type="submit" class="pfp-btn pfp-btn-small pfp-btn-secondary">Reset password</button>
                  </form>
                  ${
                    u.id === req.user.id
                      ? '<span class="pfp-small pfp-muted">This is you</span>'
                      : `<form method="post" action="/manager/accounts/${u.id}/delete" class="pfp-inline-form" data-confirm="Remove access for ${esc(u.email)}? They will be logged out and cannot log in again.">
                          <button type="submit" class="pfp-btn pfp-btn-small pfp-btn-danger">Remove</button>
                        </form>`
                  }`
                : '<span class="pfp-small pfp-muted">Access removed</span>'
            }
          </td>
        </tr>`
      )
      .join('');

    const orgSelectOptions = [
      '<option value="">Select the nonprofit organization…</option>',
      ...npos.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`),
    ].join('');

    const body = `${pageTitle('Accounts', 'Create nonprofit accounts, reset passwords, and remove access. Only nonprofit and manager accounts exist.')}
      ${flashHtml(req.query)}
      <section class="pfp-card">
        <h2>Add an account</h2>
        <p class="pfp-muted">There is no public sign-up. Create nonprofit accounts here. Each nonprofit organization has its own account.</p>
        <form method="post" action="/manager/accounts" class="pfp-form" data-account-form>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Account type</span>
              <select name="role" data-account-role required>
                <option value="nonprofit">Nonprofit</option>
                <option value="manager">Manager</option>
              </select>
            </label>
            <label class="pfp-field" data-account-org-field>
              <span>Nonprofit organization</span>
              <select name="org_id" data-account-org>${orgSelectOptions}</select>
            </label>
          </div>
          <div class="pfp-form-row">
            <label class="pfp-field">
              <span>Contact name (optional)</span>
              <input type="text" name="name" maxlength="120" autocomplete="off">
            </label>
            <label class="pfp-field">
              <span>Email (login)</span>
              <input type="email" name="email" required autocomplete="off">
            </label>
          </div>
          <label class="pfp-field">
            <span>Password (at least 8 characters)</span>
            <input type="password" name="password" minlength="8" required autocomplete="new-password">
          </label>
          <button type="submit" class="pfp-btn pfp-btn-primary">Add account</button>
        </form>
      </section>
      <section class="pfp-card">
        <h2>Existing accounts (${users.length})</h2>
        <div class="pfp-table-wrap">
          <table class="pfp-table">
            <thead><tr><th>Email</th><th>Name</th><th>Role</th><th>Organization</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="6" class="pfp-empty">No accounts yet.</td></tr>'}</tbody>
          </table>
        </div>
      </section>`;

    res.send(
      appLayout({
        site: 'manager',
        title: 'Accounts',
        user: req.user,
        active: 'accounts',
        body,
        scripts: `<script>window.PFP_SITE = 'manager';</script>`,
      })
    );
  });

  router.post('/accounts', (req, res) => {
    const fail = (msg) => res.redirect(`/manager/accounts${queryString({ err: msg })}`);
    const role = req.body.role === 'manager' ? 'manager' : req.body.role === 'nonprofit' ? 'nonprofit' : '';
    const email = normalizeEmail(req.body.email);
    const name = String(req.body.name || '').trim().slice(0, 120);
    const password = String(req.body.password || '');

    if (!role) return fail('Choose Nonprofit or Manager.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Enter a valid email address for the login.');
    if (password.length < 8) return fail('The password must be at least 8 characters.');
    if (password.length > 200) return fail('The password is too long.');

    let orgId = null;
    if (role === 'nonprofit') {
      orgId = Number(req.body.org_id);
      const org = orgId ? db.prepare("SELECT id, name FROM organizations WHERE id = ? AND kind = 'nonprofit'").get(orgId) : null;
      if (!org) return fail('Choose the nonprofit organization for this account.');
    }

    const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    const now = nowIso();
    if (existing && Number(existing.is_active)) {
      return fail('An account with this email already exists. Use “Reset password” if they forgot it.');
    }
    if (existing) {
      db.prepare(
        `UPDATE users SET role = ?, org_id = ?, name = ?, password_hash = ?, is_active = 1, updated_at = ? WHERE id = ?`
      ).run(role, orgId, name, hashPassword(password), now, existing.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id);
      return res.redirect(
        `/manager/accounts${queryString({ msg: `Access restored for ${email}.` })}`
      );
    }

    db.prepare(
      `INSERT INTO users (role, org_id, name, email, password_hash, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(role, orgId, name, email, hashPassword(password), now, now);
    res.redirect(`/manager/accounts${queryString({ msg: `Account created for ${email}.` })}`);
  });

  router.post('/accounts/:id/password', (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
    if (!user) return res.status(404).type('text/plain').send('Account not found.');
    const password = String(req.body.password || '');
    if (password.length < 8) {
      return res.redirect(`/manager/accounts${queryString({ err: 'The new password must be at least 8 characters.' })}`);
    }
    if (password.length > 200) {
      return res.redirect(`/manager/accounts${queryString({ err: 'The new password is too long.' })}`);
    }
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hashPassword(password), nowIso(), user.id);
    // Log out the user's other sessions; keep the current manager session if resetting yourself.
    if (user.id === req.user.id) {
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND site = ? AND token_hash != ?').run(
        user.id,
        'manager',
        require('node:crypto').createHash('sha256').update(String(req.sessionToken || '')).digest('hex')
      );
    } else {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    }
    res.redirect(`/manager/accounts${queryString({ msg: `Password reset for ${user.email}.` })}`);
  });

  router.post('/accounts/:id/delete', (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
    if (!user) return res.status(404).type('text/plain').send('Account not found.');
    if (user.id === req.user.id) {
      return res.redirect(`/manager/accounts${queryString({ err: 'You cannot remove your own account.' })}`);
    }
    db.prepare('UPDATE users SET is_active = 0, updated_at = ? WHERE id = ?').run(nowIso(), user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    res.redirect(`/manager/accounts${queryString({ msg: `Access removed for ${user.email}.` })}`);
  });

  // ================= API (manager) =================
  router.get('/api/quote', (req, res) => {
    const amountCents = dollarsToCents(req.query.amount);
    const orgId = Number(req.query.organization_id);
    const date = isValidDateISO(req.query.date) ? String(req.query.date) : todayISO();
    if (!orgId) return res.status(400).json({ ok: false, error: 'Choose an organization to see the points.' });
    if (!amountCents) return res.status(400).json({ ok: false, error: 'Enter an amount to see the points.' });
    try {
      const quote = calculateQuote(db, { organizationId: orgId, amountCents, dateISO: date });
      res.json(quoteApiResponse(quote));
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.post('/api/ocr', uploadSingle(upload, 'receipt', 'manager', '/manager/upload'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ ok: false, error: 'Choose a receipt photo first.' });
      const mime = String(req.file.mimetype || '').toLowerCase();
      const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(req.file.originalname || '');
      if (isPdf) {
        return res.status(422).json({ ok: false, error: 'Automatic reading works on receipt photos. For a PDF, enter the details by hand.' });
      }
      const { text, engine } = await recognizeText(req.file.buffer, mime, dataDir);
      if (!text || !text.trim()) {
        return res.status(422).json({ ok: false, error: 'No text was found in that image.' });
      }
      const parsed = parseReceiptText(text, allOrgs());
      res.json({ ok: true, engine, ...parsed });
    } catch (err) {
      console.warn('[ocr] failed:', err.message);
      res.status(422).json({ ok: false, error: 'Could not read the receipt image.' });
    }
  });

  router.use((req, res) => {
    res.status(404).type('text/plain').send('Page not found.');
  });

  return router;
}

module.exports = { createManagerRouter, RECEIPT_SORTS };
