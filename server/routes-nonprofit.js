'use strict';

const express = require('express');
const {
  attachUser,
  requireAuth,
  sameOriginOnly,
  verifyPassword,
  normalizeEmail,
  createSession,
  clearSession,
} = require('./auth');
const {
  calculateQuote,
  dollarsToCents,
  formatCents,
  formatPoints,
  isValidDateISO,
  todayISO,
  parsePointsInteger,
} = require('./points');
const {
  saveUploadedFile,
  deleteFileIfUnused,
  sendReceiptFile,
  uploadSingle,
} = require('./uploads');
const { recognizeText, parseReceiptText } = require('./ocr');
const { nowIso } = require('./db');
const {
  esc,
  jsonForScript,
  appLayout,
  flashHtml,
  pageTitle,
  loginPage,
  pointsPreviewHtml,
  bonusBreakdownHtml,
  queryString,
} = require('./views');

const RECEIPT_SORTS = {
  newest: { label: 'Date: newest first', sql: 'r.purchased_on DESC, r.id DESC' },
  oldest: { label: 'Date: oldest first', sql: 'r.purchased_on ASC, r.id ASC' },
  amount_desc: { label: 'Amount: high to low', sql: 'r.amount_cents DESC, r.id DESC' },
  amount_asc: { label: 'Amount: low to high', sql: 'r.amount_cents ASC, r.id DESC' },
  org_asc: { label: 'Organization: A–Z', sql: 'LOWER(o.name) ASC, r.purchased_on DESC, r.id DESC' },
  org_desc: { label: 'Organization: Z–A', sql: 'LOWER(o.name) DESC, r.purchased_on DESC, r.id DESC' },
};

function createNonprofitRouter({ db, dataDir, upload }) {
  const router = express.Router();

  const allOrgs = () =>
    db
      .prepare("SELECT id, kind, name, is_pinnacle FROM organizations ORDER BY (kind = 'business') DESC, name COLLATE NOCASE ASC")
      .all();

  function orgJson() {
    return jsonForScript(allOrgs().map((o) => ({ id: o.id, name: o.name, kind: o.kind, is_pinnacle: o.is_pinnacle })));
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

  router.use(sameOriginOnly);
  router.use(attachUser(db, 'nonprofit'));

  // ---------- Login (the only public page of the nonprofit site) ----------
  router.get('/login', (req, res) => {
    if (req.user && req.user.role === 'nonprofit') return res.redirect('/nonprofit');
    res.send(
      loginPage({
        site: 'nonprofit',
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
      res
        .status(status)
        .send(loginPage({ site: 'nonprofit', error, email }));
    };

    if (!user || !Number(user.is_active) || !verifyPassword(password, user.password_hash)) {
      return renderError('Email or password is not correct.');
    }
    if (user.role !== 'nonprofit') {
      return renderError(
        'This is a manager account. Manager accounts cannot log in on the nonprofit site. Use the manager login page.',
        403
      );
    }
    if (!user.org_id) {
      return renderError('This nonprofit account is not linked to an organization yet. Contact the manager.', 403);
    }
    const org = db.prepare("SELECT id, name FROM organizations WHERE id = ? AND kind = 'nonprofit'").get(user.org_id);
    if (!org) {
      return renderError('This account is not linked to a valid nonprofit organization. Contact the manager.', 403);
    }

    createSession(db, res, req, user, 'nonprofit');
    res.redirect('/nonprofit');
  });

  router.post('/logout', (req, res) => {
    clearSession(db, res, req, 'nonprofit', req.sessionToken);
    res.redirect('/nonprofit/login?notice=logged-out');
  });

  // ---------- Everything below requires a nonprofit login ----------
  router.use(requireAuth('nonprofit'));

  // A receipt the nonprofit can edit or delete: only receipts it logged itself.
  function ownedReceipt(req) {
    return db
      .prepare(
        `SELECT r.*, o.name AS org_name, o.kind AS org_kind
         FROM receipts r JOIN organizations o ON o.id = r.organization_id
         WHERE r.id = ? AND r.owner_type = 'nonprofit' AND r.nonprofit_org_id = ?`
      )
      .get(Number(req.params.id), req.user.org_id);
  }

  // A receipt credited to this nonprofit (including manager-uploaded lines).
  function creditedReceipt(req) {
    return db
      .prepare(
        `SELECT r.*, o.name AS org_name, o.kind AS org_kind
         FROM receipts r JOIN organizations o ON o.id = r.organization_id
         WHERE r.id = ? AND r.nonprofit_org_id = ?`
      )
      .get(Number(req.params.id), req.user.org_id);
  }

  function renderDashboard(req, res, overrides = {}) {
    const orgs = allOrgs();
    const sort = RECEIPT_SORTS[req.query.sort] ? req.query.sort : 'newest';
    const filterOrg = Number(req.query.org) > 0 ? Number(req.query.org) : 0;

    const totals = db
      .prepare(
        `SELECT COUNT(*) AS receipt_count, COALESCE(SUM(amount_cents), 0) AS amount_cents,
                COALESCE(SUM(base_points), 0) AS base_points, COALESCE(SUM(bonus_points), 0) AS bonus_points,
                COALESCE(SUM(manual_adjustment_points), 0) AS adjustment_points, COALESCE(SUM(total_points), 0) AS total_points
         FROM receipts WHERE nonprofit_org_id = ?`
      )
      .get(req.user.org_id);

    let where = 'r.nonprofit_org_id = ?';
    const params = [req.user.org_id];
    if (filterOrg) {
      where += ' AND r.organization_id = ?';
      params.push(filterOrg);
    }
    const receipts = db
      .prepare(
        `SELECT r.*, o.name AS org_name, o.kind AS org_kind
         FROM receipts r JOIN organizations o ON o.id = r.organization_id
         WHERE ${where} ORDER BY ${RECEIPT_SORTS[sort].sql}`
      )
      .all(...params);

    const usedOrgIds = new Set(
      db
        .prepare('SELECT DISTINCT organization_id FROM receipts WHERE nonprofit_org_id = ?')
        .all(req.user.org_id)
        .map((r) => r.organization_id)
    );

    const receiptRows = receipts.length
      ? receipts
          .map((r) => {
            const bonusDetails = bonusBreakdownHtml(r.bonus_breakdown);
            const splitNote = r.split_group_id
              ? `<div class="pfp-small pfp-muted">Split line of ${esc(formatCents(r.split_total_cents || 0))} receipt</div>`
              : '';
            return `<tr>
              <td data-label="Date">${esc(r.purchased_on)}</td>
              <td data-label="Organization"><strong>${esc(r.org_name)}</strong> <span class="pfp-pill pfp-pill-${r.org_kind}">${r.org_kind === 'nonprofit' ? 'Nonprofit' : 'Business'}</span>${splitNote}</td>
              <td data-label="Amount" class="pfp-num">${esc(formatCents(r.amount_cents))}</td>
              <td data-label="Base pts" class="pfp-num">${esc(formatPoints(r.base_points))}</td>
              <td data-label="Bonus pts" class="pfp-num">${esc(formatPoints(r.bonus_points))}${Number(r.bonus_points) || Number(r.manual_adjustment_points) ? `<details class="pfp-details"><summary>Breakdown</summary>${bonusDetails}${Number(r.manual_adjustment_points) ? `<div class="pfp-small">Manual adjustment: ${esc(formatPoints(r.manual_adjustment_points))}</div>` : ''}</details>` : ''}</td>
              <td data-label="Total pts" class="pfp-num"><strong>${esc(formatPoints(r.total_points))}</strong></td>
              <td data-label="Receipt">${r.receipt_file ? `<a href="/nonprofit/receipts/${r.id}/image" target="_blank" rel="noopener">View receipt</a>` : '<span class="pfp-muted">None</span>'}</td>
              <td data-label="Actions" class="pfp-actions">
                ${
                  r.owner_type === 'nonprofit'
                    ? `<a class="pfp-btn pfp-btn-small pfp-btn-secondary" href="/nonprofit/receipts/${r.id}/edit">Edit</a>
                <form method="post" action="/nonprofit/receipts/${r.id}/delete" class="pfp-inline-form" data-confirm="Delete this receipt? This cannot be undone.">
                  <button type="submit" class="pfp-btn pfp-btn-small pfp-btn-danger">Delete</button>
                </form>`
                    : '<span class="pfp-small pfp-muted">Added by manager</span>'
                }
              </td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="8" class="pfp-empty">No purchases logged yet. Log your first purchase above.</td></tr>`;

    const orgFilterOptions = [
      `<option value="0"${!filterOrg ? ' selected' : ''}>All organizations</option>`,
      ...orgs
        .filter((o) => usedOrgIds.has(o.id))
        .map((o) => `<option value="${o.id}"${filterOrg === o.id ? ' selected' : ''}>${esc(o.name)}</option>`),
    ].join('');

    const sortOptions = Object.entries(RECEIPT_SORTS)
      .map(([key, s]) => `<option value="${key}"${sort === key ? ' selected' : ''}>${esc(s.label)}</option>`)
      .join('');

    const body = `${pageTitle('Nonprofit Points', `Signed in as <strong>${esc(req.user.org_name)}</strong> (${esc(req.user.email)})`)}
    ${flashHtml(req.query)}
    ${overrides.formError ? `<div class="pfp-alert pfp-alert-err" role="alert">${esc(overrides.formError)}</div>` : ''}

    <section class="pfp-stats">
      <div class="pfp-stat-card">
        <div class="pfp-stat-label">Total points</div>
        <div class="pfp-stat-value">${esc(formatPoints(totals.total_points))}</div>
        <div class="pfp-stat-sub">Base ${esc(formatPoints(totals.base_points))} · Bonus ${esc(formatPoints(Number(totals.bonus_points) + Number(totals.adjustment_points)))}</div>
      </div>
      <div class="pfp-stat-card">
        <div class="pfp-stat-label">Receipts logged</div>
        <div class="pfp-stat-value">${Number(totals.receipt_count).toLocaleString('en-US')}</div>
        <div class="pfp-stat-sub">Counted as soon as they are saved</div>
      </div>
      <div class="pfp-stat-card">
        <div class="pfp-stat-label">Total spent</div>
        <div class="pfp-stat-value">${esc(formatCents(totals.amount_cents))}</div>
        <div class="pfp-stat-sub">At network businesses and nonprofits</div>
      </div>
    </section>

    <section class="pfp-card" id="log-purchase">
      <h2>Log a purchase</h2>
      <p class="pfp-muted">Scan the receipt with your phone camera, or enter the details by hand. The receipt only shows the money spent; Points For Profit calculates the points.</p>

      <form method="post" action="/nonprofit/receipts" enctype="multipart/form-data" class="pfp-form" id="purchase-form" data-purchase-form>
        <div class="pfp-field">
          <span class="pfp-label">Where did you spend?</span>
          <div class="pfp-combo" data-combo>
            <input type="text" class="pfp-combo-input" placeholder="Search businesses and nonprofits…" autocomplete="off" data-combo-input aria-label="Search organizations">
            <input type="hidden" name="organization_id" data-combo-value>
            <div class="pfp-combo-list" data-combo-list hidden></div>
          </div>
          <small class="pfp-hint">Nonprofit-to-nonprofit spending earns 2,000,000 pts per $1.</small>
        </div>

        <div class="pfp-form-row">
          <label class="pfp-field">
            <span>Amount spent (USD)</span>
            <input type="text" name="amount" inputmode="decimal" placeholder="0.00" autocomplete="off" data-amount-input required>
          </label>
          <label class="pfp-field">
            <span>Date of purchase</span>
            <input type="date" name="purchased_on" value="${esc(todayISO())}" max="${esc(todayISO())}" data-date-input required>
          </label>
        </div>

        <div class="pfp-field">
          <span class="pfp-label">Receipt photo or file (optional)</span>
          <div class="pfp-upload-buttons">
            <button type="button" class="pfp-btn pfp-btn-secondary" data-camera-trigger>Take photo</button>
            <button type="button" class="pfp-btn pfp-btn-secondary" data-file-trigger>Choose file</button>
            <input type="file" name="receipt" accept="image/*,application/pdf" class="pfp-visually-hidden" data-file-input>
            <input type="file" accept="image/*" capture="environment" class="pfp-visually-hidden" data-camera-input>
          </div>
          <div class="pfp-file-status pfp-small pfp-muted" data-file-status>No receipt attached.</div>
          <div class="pfp-scan-status" data-scan-status role="status"></div>
          <div class="pfp-receipt-preview" data-local-preview hidden></div>
        </div>

        ${pointsPreviewHtml('purchase')}

        <label class="pfp-field">
          <span>Note (optional)</span>
          <input type="text" name="note" maxlength="200" placeholder="For example: lunch with the team">
        </label>

        <button type="submit" class="pfp-btn pfp-btn-primary pfp-btn-block">Save purchase</button>
        <p class="pfp-hint">Saved purchases count right away. You can edit or delete your own receipt later.</p>
      </form>
    </section>

    <section class="pfp-card" id="history">
      <h2>Your purchase history</h2>
      <form method="get" action="/nonprofit" class="pfp-filter-form">
        <label class="pfp-field">
          <span>Sort</span>
          <select name="sort">${sortOptions}</select>
        </label>
        <label class="pfp-field">
          <span>Organization</span>
          <select name="org">${orgFilterOptions}</select>
        </label>
        <div class="pfp-filter-actions">
          <button type="submit" class="pfp-btn pfp-btn-secondary">Apply</button>
          <a class="pfp-btn pfp-btn-light" href="/nonprofit">Reset</a>
        </div>
      </form>
      <div class="pfp-table-wrap">
        <table class="pfp-table">
          <thead>
            <tr>
              <th>Date</th><th>Organization</th><th class="pfp-num">Amount</th><th class="pfp-num">Base pts</th>
              <th class="pfp-num">Bonus pts</th><th class="pfp-num">Total pts</th><th>Receipt</th><th>Actions</th>
            </tr>
          </thead>
          <tbody>${receiptRows}</tbody>
        </table>
      </div>
    </section>`;

    res.send(
      appLayout({
        site: 'nonprofit',
        title: 'Dashboard',
        user: req.user,
        active: 'dashboard',
        body,
        scripts: `<script>window.PFP_ORGS = ${orgJson()}; window.PFP_SITE = 'nonprofit';</script>`,
      })
    );
  }

  router.get('/', (req, res) => renderDashboard(req, res));

  router.post(
    '/receipts',
    uploadSingle(upload, 'receipt', 'nonprofit', '/nonprofit'),
    (req, res) => {
      const { organization_id, amount, purchased_on, note } = req.body;
      const orgId = Number(organization_id);
      const amountCents = dollarsToCents(amount);
      const date = String(purchased_on || '');

      const fail = (message) => {
        // Keep the message in the query string and return to the form.
        return res.redirect(`/nonprofit${queryString({ err: message })}#log-purchase`);
      };

      if (!orgId) return fail('Choose the organization where you spent the money.');
      const org = db.prepare('SELECT * FROM organizations WHERE id = ?').get(orgId);
      if (!org) return fail('Choose an organization from the list.');
      if (!amountCents) return fail('Enter an amount greater than $0.00 (for example 12.50).');
      if (!isValidDateISO(date)) return fail('Enter a valid purchase date.');
      if (date > todayISO()) return fail('The purchase date cannot be in the future.');

      let quote;
      try {
        quote = calculateQuote(db, { organizationId: orgId, amountCents, dateISO: date });
      } catch (err) {
        return fail(err.message);
      }

      let fileInfo = { receipt_file: null, receipt_file_name: null, receipt_mime: null };
      if (req.file) {
        try {
          fileInfo = saveUploadedFile(dataDir, req.file) || fileInfo;
        } catch (err) {
          console.error('Upload save failed:', err);
          return fail('Could not save the receipt file. Try again.');
        }
      }

      const now = nowIso();
      const insert = db.prepare(
        `INSERT INTO receipts
          (owner_type, nonprofit_org_id, logged_by_user_id, organization_id, amount_cents, purchased_on,
           base_rate, base_points, bonus_points, bonus_breakdown, manual_adjustment_points, total_points,
           note, receipt_file, receipt_file_name, receipt_mime, created_at, updated_at)
         VALUES ('nonprofit', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`
      );
      insert.run(
        req.user.org_id,
        req.user.id,
        orgId,
        amountCents,
        date,
        quote.baseRate,
        quote.basePoints,
        quote.bonusPoints,
        JSON.stringify(quote.bonusLines),
        quote.totalPoints,
        String(note || '').trim().slice(0, 200),
        fileInfo.receipt_file,
        fileInfo.receipt_file_name,
        fileInfo.receipt_mime,
        now,
        now
      );

      res.redirect(
        `/nonprofit${queryString({
          msg: `Purchase saved: ${formatCents(amountCents)} at ${org.name} = ${formatPoints(quote.totalPoints)}.`,
        })}#history`
      );
    }
  );

  function renderEditPage(req, res, receipt, error) {
    const orgs = allOrgs();
    const body = `${pageTitle('Edit receipt', `Logged by ${esc(req.user.org_name)}`)}
      ${error ? `<div class="pfp-alert pfp-alert-err" role="alert">${esc(error)}</div>` : ''}
      <section class="pfp-card">
        <form method="post" action="/nonprofit/receipts/${receipt.id}" enctype="multipart/form-data" class="pfp-form" data-purchase-form data-edit-form>
          <div class="pfp-field">
            <span class="pfp-label">Where did you spend?</span>
            <div class="pfp-combo" data-combo>
              <input type="text" class="pfp-combo-input" placeholder="Search businesses and nonprofits…" autocomplete="off" data-combo-input aria-label="Search organizations" value="${esc(receipt.org_name)}">
              <input type="hidden" name="organization_id" data-combo-value value="${receipt.organization_id}">
              <div class="pfp-combo-list" data-combo-list hidden></div>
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
          <div class="pfp-field">
            <span class="pfp-label">Receipt photo or file</span>
            ${
              receipt.receipt_file
                ? `<p class="pfp-small">Current file: <a href="/nonprofit/receipts/${receipt.id}/image" target="_blank" rel="noopener">${esc(receipt.receipt_file_name || 'View receipt')}</a></p>`
                : '<p class="pfp-small pfp-muted">No receipt attached yet.</p>'
            }
            <div class="pfp-upload-buttons">
              <button type="button" class="pfp-btn pfp-btn-secondary" data-camera-trigger>Take photo</button>
              <button type="button" class="pfp-btn pfp-btn-secondary" data-file-trigger>Choose file</button>
              <input type="file" name="receipt" accept="image/*,application/pdf" class="pfp-visually-hidden" data-file-input>
              <input type="file" accept="image/*" capture="environment" class="pfp-visually-hidden" data-camera-input>
            </div>
            <div class="pfp-file-status pfp-small pfp-muted" data-file-status>${receipt.receipt_file ? 'Choose a new file to replace the current receipt.' : 'No receipt attached.'}</div>
            <div class="pfp-scan-status" data-scan-status role="status"></div>
            <div class="pfp-receipt-preview" data-local-preview hidden></div>
          </div>
          ${pointsPreviewHtml('purchase')}
          <label class="pfp-field">
            <span>Note (optional)</span>
            <input type="text" name="note" maxlength="200" value="${esc(receipt.note || '')}">
          </label>
          <div class="pfp-button-row">
            <button type="submit" class="pfp-btn pfp-btn-primary">Save changes</button>
            <a class="pfp-btn pfp-btn-light" href="/nonprofit">Back to dashboard</a>
          </div>
        </form>
      </section>
      <section class="pfp-card">
        <h2>Delete this receipt</h2>
        <p class="pfp-muted">Deleting removes the receipt, its points, and its receipt image from your totals.</p>
        <form method="post" action="/nonprofit/receipts/${receipt.id}/delete" data-confirm="Delete this receipt? This cannot be undone.">
          <button type="submit" class="pfp-btn pfp-btn-danger">Delete receipt</button>
        </form>
      </section>`;

    res.send(
      appLayout({
        site: 'nonprofit',
        title: 'Edit receipt',
        user: req.user,
        active: 'dashboard',
        body,
        scripts: `<script>window.PFP_ORGS = ${orgJson()}; window.PFP_SITE = 'nonprofit';</script>`,
      })
    );
  }

  router.get('/receipts/:id/edit', (req, res) => {
    const receipt = ownedReceipt(req);
    if (!receipt) return res.status(404).type('text/plain').send('Receipt not found.');
    renderEditPage(req, res, receipt, null);
  });

  router.post(
    '/receipts/:id',
    uploadSingle(upload, 'receipt', 'nonprofit', '/nonprofit'),
    (req, res) => {
      const receipt = ownedReceipt(req);
      if (!receipt) return res.status(404).type('text/plain').send('Receipt not found.');

      const editUrl = `/nonprofit/receipts/${receipt.id}/edit`;
      const orgId = Number(req.body.organization_id);
      const amountCents = dollarsToCents(req.body.amount);
      const date = String(req.body.purchased_on || '');
      const note = String(req.body.note || '').trim().slice(0, 200);

      if (!orgId) return res.redirect(`${editUrl}?err=${encodeURIComponent('Choose an organization from the list.')}`);
      const org = db.prepare('SELECT * FROM organizations WHERE id = ?').get(orgId);
      if (!org) return res.redirect(`${editUrl}?err=${encodeURIComponent('Choose an organization from the list.')}`);
      if (!amountCents) return res.redirect(`${editUrl}?err=${encodeURIComponent('Enter an amount greater than $0.00 (for example 12.50).')}`);
      if (!isValidDateISO(date)) return res.redirect(`${editUrl}?err=${encodeURIComponent('Enter a valid purchase date.')}`);
      if (date > todayISO()) return res.redirect(`${editUrl}?err=${encodeURIComponent('The purchase date cannot be in the future.')}`);

      let quote;
      try {
        quote = calculateQuote(db, { organizationId: orgId, amountCents, dateISO: date });
      } catch (err) {
        return res.redirect(`${editUrl}?err=${encodeURIComponent(err.message)}`);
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
          return res.redirect(`${editUrl}?err=${encodeURIComponent('Could not save the receipt file. Try again.')}`);
        }
      }

      const totalPoints = quote.basePoints + quote.bonusPoints + Number(receipt.manual_adjustment_points || 0);
      db.prepare(
        `UPDATE receipts SET
           organization_id = ?, amount_cents = ?, purchased_on = ?, base_rate = ?, base_points = ?,
           bonus_points = ?, bonus_breakdown = ?, total_points = ?, note = ?,
           receipt_file = ?, receipt_file_name = ?, receipt_mime = ?, updated_at = ?
         WHERE id = ? AND owner_type = 'nonprofit' AND nonprofit_org_id = ?`
      ).run(
        orgId,
        amountCents,
        date,
        quote.baseRate,
        quote.basePoints,
        quote.bonusPoints,
        JSON.stringify(quote.bonusLines),
        totalPoints,
        note,
        fileFields.receipt_file,
        fileFields.receipt_file_name,
        fileFields.receipt_mime,
        nowIso(),
        receipt.id,
        req.user.org_id
      );

      if (oldFile && oldFile !== fileFields.receipt_file) deleteFileIfUnused(db, dataDir, oldFile);

      res.redirect(`/nonprofit${queryString({ msg: `Receipt updated: ${formatPoints(totalPoints)}.` })}#history`);
    }
  );

  router.post('/receipts/:id/delete', (req, res) => {
    const receipt = ownedReceipt(req);
    if (!receipt) return res.status(404).type('text/plain').send('Receipt not found.');
    db.prepare("DELETE FROM receipts WHERE id = ? AND owner_type = 'nonprofit' AND nonprofit_org_id = ?").run(
      receipt.id,
      req.user.org_id
    );
    deleteFileIfUnused(db, dataDir, receipt.receipt_file);
    res.redirect(`/nonprofit${queryString({ msg: 'Receipt deleted.' })}#history`);
  });

  router.get('/receipts/:id/image', (req, res) => {
    const receipt = creditedReceipt(req);
    if (!receipt) return res.status(404).type('text/plain').send('Receipt not found.');
    sendReceiptFile(res, dataDir, receipt);
  });

  // ---------- JSON helpers for the forms ----------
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

  router.post('/api/ocr', uploadSingle(upload, 'receipt', 'nonprofit', '/nonprofit'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ ok: false, error: 'Choose a receipt photo first.' });
      const mime = String(req.file.mimetype || '').toLowerCase();
      const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(req.file.originalname || '');
      if (isPdf) {
        return res.status(422).json({
          ok: false,
          error: 'Automatic reading works on receipt photos. For a PDF, type the store, date, and total by hand.',
        });
      }

      const { text, engine } = await recognizeText(req.file.buffer, mime, dataDir);
      if (!text || !text.trim()) {
        return res.status(422).json({
          ok: false,
          error: 'No text was found in that image. Type the store, date, and total by hand.',
        });
      }
      const organizations = allOrgs();
      const parsed = parseReceiptText(text, organizations);
      res.json({ ok: true, engine, ...parsed });
    } catch (err) {
      console.warn('[ocr] failed:', err.message);
      res.status(422).json({
        ok: false,
        error: 'Could not read the receipt image. Type the store, date, and total by hand.',
      });
    }
  });

  // Unknown paths under /nonprofit: login required (handled above), then 404.
  router.use((req, res) => {
    res.status(404).type('text/plain').send('Page not found.');
  });

  return router;
}

module.exports = { createNonprofitRouter, RECEIPT_SORTS };
