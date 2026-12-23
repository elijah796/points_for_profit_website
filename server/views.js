'use strict';

const { formatCents, formatPoints, formatPointsPlain, GROUP_LABELS, ruleAmountLabel, ruleBonusLabel } = require('./points');

function esc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function jsonForScript(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function queryString(params) {
  const usp = new URLSearchParams();
  Object.entries(params || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') usp.set(key, value);
  });
  const s = usp.toString();
  return s ? `?${s}` : '';
}

function pageHead(title) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <meta name="description" content="Points For Profit points and receipt tracking.">
  <link rel="stylesheet" href="/styles/navMenu.css">
  <link rel="stylesheet" href="/index.css">
  <link rel="stylesheet" href="/styles/points.css">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="preload" href="https://fonts.googleapis.com/css2?family=Roboto:ital,wght@0,100..900;1,100..900&display=swap" as="style" onload="this.onload=null;this.rel='stylesheet'">
  <noscript><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Roboto:ital,wght@0,100..900;1,100..900&display=swap"></noscript>
  <title>${esc(title)} · Points For Profit</title>
</head>`;
}

function publicFooter({ contact = false } = {}) {
  const contactCard = contact
    ? `
  <div class="pfp-footer-card pfp-footer-contact">
    <p><strong>Contact Points For Profit</strong></p>
    <p>Office: <a href="tel:541-791-2901">541-791-2901</a> · Cell: <a href="tel:541-990-2324">541-990-2324</a></p>
    <p>Email: <a href="mailto:lbeck@inspiritmarketing.com">lbeck@inspiritmarketing.com</a></p>
    <p><a href="https://maps.app.goo.gl/QM395dhr7BTtMDBi8" target="_blank" rel="noopener noreferrer">250 Broadalbin St SW Suite #215, Albany, OR 97321</a></p>
  </div>`
    : '';
  return `<footer class="pfp-footer">
  <div class="pfp-footer-card">
    <p><strong>Points For Profit</strong> · Albany, Oregon</p>
    <p>Shop Local. Serve Local. Sustain Local.</p>
  </div>${contactCard}
</footer>`;
}

// Header/footer for the login pages (no links into any points area).
function loginLayout({ site, title, body }) {
  const siteLabel = site === 'manager' ? 'Manager Login' : 'Nonprofit Login';
  return `${pageHead(title)}
<body class="pfp-body pfp-login-body pfp-site-${site}">
  <header class="pfp-login-header">
    <a class="pfp-login-home" href="/" aria-label="Back to the Points For Profit home page">
      <img src="/images/points_for_profit_logo.webp" alt="Points For Profit logo" class="pfp-login-logo">
      <span class="pfp-login-brand-text">
        <span class="pfp-login-brand">Points For Profit</span>
        <span class="pfp-login-site-label">${siteLabel}</span>
      </span>
    </a>
  </header>
  <main class="pfp-login-main">
    ${body}
  </main>
  ${publicFooter({ contact: true })}
</body>
</html>`;
}

const NONPROFIT_NAV = [
  { key: 'dashboard', label: 'Dashboard', href: '/nonprofit' },
];

const MANAGER_NAV = [
  { key: 'summary', label: 'Summary', href: '/manager' },
  { key: 'receipts', label: 'All Receipts', href: '/manager/receipts' },
  { key: 'upload', label: 'Upload & Split', href: '/manager/upload' },
  { key: 'rules', label: 'Bonus Rules', href: '/manager/rules' },
  { key: 'organizations', label: 'Organizations', href: '/manager/organizations' },
  { key: 'accounts', label: 'Accounts', href: '/manager/accounts' },
];

function appLayout({ site, title, user, active, body, scripts = '' }) {
  const navItems = site === 'manager' ? MANAGER_NAV : NONPROFIT_NAV;
  const siteLabel = site === 'manager' ? 'Manager' : (user && user.org_name) || 'Nonprofit';
  const navHtml = navItems
    .map(
      (item) =>
        `<a class="pfp-nav-link${item.key === active ? ' is-active' : ''}" href="${item.href}">${esc(item.label)}</a>`
    )
    .join('');

  return `${pageHead(title)}
<body class="pfp-body pfp-site-${site}">
  <nav class="pfp-topbar" role="navigation" aria-label="${site === 'manager' ? 'Manager' : 'Nonprofit'} site">
    <a class="pfp-brand" href="/${site}">
      <img src="/images/points_for_profit_logo.webp" alt="Points For Profit logo">
      <span class="pfp-brand-text">Points For Profit<small>${esc(siteLabel)}</small></span>
    </a>
    <div class="pfp-nav-links">
      ${navHtml}
      <a class="pfp-nav-link pfp-nav-home" href="/" title="Open the main Points For Profit website home page. You stay logged in.">Main Site</a>
      <form method="post" action="/${site}/logout" class="pfp-logout-form">
        <button type="submit" class="pfp-btn pfp-btn-light pfp-btn-small">Log out</button>
      </form>
    </div>
  </nav>
  <main class="pfp-main">
    ${body}
  </main>
  ${publicFooter()}
  <script src="/Scripts/points.js"></script>
  ${scripts}
</body>
</html>`;
}

function flashHtml(query) {
  const msg = query && query.msg ? String(query.msg) : '';
  const err = query && query.err ? String(query.err) : '';
  let html = '';
  if (msg) html += `<div class="pfp-alert pfp-alert-ok" role="status">${esc(msg)}</div>`;
  if (err) html += `<div class="pfp-alert pfp-alert-err" role="alert">${esc(err)}</div>`;
  return html;
}

function pageTitle(text, subtitle) {
  return `<div class="pfp-page-title">
    <h1>${esc(text)}</h1>
    ${subtitle ? `<p>${subtitle}</p>` : ''}
  </div>`;
}

function loginPage({ site, notice, error, email }) {
  const otherSite = site === 'manager' ? 'nonprofit' : 'manager';
  const otherLabel = otherSite === 'manager' ? 'manager' : 'nonprofit';
  const title = site === 'manager' ? 'Manager Login' : 'Nonprofit Login';
  const intro =
    site === 'manager'
      ? 'Sign in with a Points For Profit manager account.'
      : 'Sign in with your nonprofit organization account.';

  let alerts = '';
  if (notice === 'wrong-site') {
    alerts += `<div class="pfp-alert pfp-alert-err" role="alert">You are signed in with a ${otherLabel} account. That account cannot open the ${site} site. Sign in here with a ${site} account to continue.</div>`;
  }
  if (notice === 'logged-out') {
    alerts += `<div class="pfp-alert pfp-alert-ok" role="status">You have been logged out.</div>`;
  }
  if (error) {
    alerts += `<div class="pfp-alert pfp-alert-err" role="alert">${esc(error)}</div>`;
  }

  return loginLayout({
    site,
    title,
    body: `<section class="pfp-card pfp-login-card">
      <h1>${title}</h1>
      <p class="pfp-muted">${intro}</p>
      ${alerts}
      <form method="post" action="/${site}/login" class="pfp-form" autocomplete="on">
        <label class="pfp-field">
          <span>Email</span>
          <input type="email" name="email" required autocomplete="username" inputmode="email" value="${esc(email || '')}">
        </label>
        <label class="pfp-field">
          <span>Password</span>
          <input type="password" name="password" required autocomplete="current-password">
        </label>
        <button type="submit" class="pfp-btn pfp-btn-primary pfp-btn-block">Log in</button>
      </form>
      <p class="pfp-login-help">${site === 'nonprofit' ? 'Need an account? Ask the Points For Profit manager to create one for your organization.' : 'Manager accounts are created by Points For Profit.'}</p>
      <p class="pfp-login-back"><a class="pfp-btn pfp-btn-light pfp-btn-block" href="/">Back to the Points For Profit home page</a></p>
    </section>`,
  });
}

function pointsPreviewHtml(prefix = '') {
  return `<div class="pfp-points-preview" data-preview="${prefix}" aria-live="polite">
    <div class="pfp-preview-row"><span>Base points</span><strong data-preview-base>—</strong></div>
    <div class="pfp-preview-row"><span>Bonus points</span><strong data-preview-bonus>—</strong></div>
    <div class="pfp-preview-breakdown" data-preview-breakdown></div>
    <div class="pfp-preview-row pfp-preview-total"><span>Total points</span><strong data-preview-total>—</strong></div>
    <div class="pfp-preview-formula" data-preview-formula>Choose an organization and enter an amount to see the points.</div>
  </div>`;
}

function bonusBreakdownHtml(breakdownJson) {
  let lines = [];
  try {
    lines = JSON.parse(breakdownJson || '[]');
  } catch {
    lines = [];
  }
  if (!Array.isArray(lines) || !lines.length) return '<span class="pfp-muted">No bonus rules applied</span>';
  return `<ul class="pfp-breakdown-list">${lines
    .map(
      (l) =>
        `<li><strong>${esc(l.name)}</strong>: ${esc(l.detail)} = ${esc(formatPoints(l.points))}</li>`
    )
    .join('')}</ul>`;
}

function orgOptions(organizations, selectedId, { includeManager = false } = {}) {
  const businesses = organizations.filter((o) => o.kind === 'business');
  const nonprofits = organizations.filter((o) => o.kind === 'nonprofit');
  const opt = (o) =>
    `<option value="${o.id}"${Number(selectedId) === Number(o.id) ? ' selected' : ''}>${esc(o.name)}${
      o.kind === 'nonprofit' ? ' (Nonprofit)' : ''
    }</option>`;
  let html = '';
  if (includeManager) {
    html += `<option value=""${!selectedId ? ' selected' : ''}>Manager (no nonprofit)</option>`;
  } else if (!selectedId) {
    html += '<option value="">Select a nonprofit…</option>';
  }
  if (nonprofits.length) {
    html += `<optgroup label="Nonprofits">${nonprofits.map(opt).join('')}</optgroup>`;
  }
  if (businesses.length) {
    html += `<optgroup label="Businesses">${businesses.map(opt).join('')}</optgroup>`;
  }
  return html;
}

module.exports = {
  esc,
  jsonForScript,
  queryString,
  loginLayout,
  appLayout,
  flashHtml,
  pageTitle,
  loginPage,
  pointsPreviewHtml,
  bonusBreakdownHtml,
  orgOptions,
  GROUP_LABELS,
  ruleAmountLabel,
  ruleBonusLabel,
  formatCents,
  formatPoints,
  formatPointsPlain,
};
