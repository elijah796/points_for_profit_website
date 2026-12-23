'use strict';

// All money is stored in whole cents and all points are whole numbers.
// 1 point per $1 = 1,000,000 points => 10,000 points per cent.
const BASE_RATE_BUSINESS = 1_000_000;
const BASE_RATE_NONPROFIT = 2_000_000;
const MAX_AMOUNT_CENTS = 100_000_000; // $1,000,000 per receipt or split line

const GROUP_LABELS = {
  all: 'All organizations',
  businesses: 'All businesses',
  nonprofits: 'All nonprofits',
  pinnacle_partners: 'Pinnacle Partners',
  specific_organization: 'One specific organization',
};

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function formatCents(cents) {
  const n = Number(cents) || 0;
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(n));
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const rest = String(abs % 100).padStart(2, '0');
  return `${sign}$${dollars}.${rest}`;
}

function centsToPlainDollars(cents) {
  const n = Math.trunc(Number(cents) || 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function formatPoints(points) {
  const n = Math.trunc(Number(points) || 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}${Math.abs(n).toLocaleString('en-US')} pts`;
}

function formatPointsPlain(points) {
  const n = Math.trunc(Number(points) || 0);
  return n.toLocaleString('en-US');
}

// Parse a dollar string ("12.50", "$1,234.5") to cents without floating point math.
function dollarsToCents(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    input = input.toFixed(2);
  }
  let s = String(input === undefined || input === null ? '' : input).trim();
  s = s.replace(/[$,\s]/g, '');
  if (!s) return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!match) return null;
  const whole = Number(match[1]);
  const frac = Number((match[2] || '').padEnd(2, '0'));
  const cents = whole * 100 + frac;
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_AMOUNT_CENTS) return null;
  return cents;
}

// Parse a whole (possibly negative) points value.
function parsePointsInteger(input) {
  let s = String(input === undefined || input === null ? '' : input).trim();
  s = s.replace(/[,\s]/g, '').replace(/\bpts?\b/gi, '');
  if (!/^[+-]?\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || Math.abs(n) > 1_000_000_000_000_000) return null;
  return n;
}

function isValidDateISO(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === value;
}

function baseRateForOrganization(org) {
  return org && org.kind === 'nonprofit' ? BASE_RATE_NONPROFIT : BASE_RATE_BUSINESS;
}

function computeBasePoints(amountCents, baseRate) {
  // baseRate is always a multiple of 100 (1,000,000 or 2,000,000),
  // so this is exact: amountCents * (baseRate / 100).
  return Math.trunc(amountCents * (baseRate / 100));
}

function appliesToLabel(rule, orgsById) {
  if (rule.applies_to === 'specific_organization') {
    const org = orgsById && orgsById.get(rule.organization_id);
    return org ? org.name : 'Specific organization';
  }
  return GROUP_LABELS[rule.applies_to] || rule.applies_to;
}

function ruleMatchesOrganization(rule, org) {
  switch (rule.applies_to) {
    case 'all':
      return true;
    case 'businesses':
      return org.kind === 'business';
    case 'nonprofits':
      return org.kind === 'nonprofit';
    case 'pinnacle_partners':
      return Number(org.is_pinnacle) === 1;
    case 'specific_organization':
      return Number(rule.organization_id) === Number(org.id);
    default:
      return false;
  }
}

function ruleMatchesAmount(rule, amountCents) {
  if (rule.min_amount_cents !== null && rule.min_amount_cents !== undefined && amountCents < rule.min_amount_cents) {
    return false;
  }
  if (rule.max_amount_cents !== null && rule.max_amount_cents !== undefined && amountCents > rule.max_amount_cents) {
    return false;
  }
  return true;
}

function ruleMatchesDate(rule, dateISO) {
  if (rule.start_date && dateISO < rule.start_date) return false;
  if (rule.end_date && dateISO > rule.end_date) return false;
  return true;
}

function computeRulePoints(rule, amountCents) {
  if (rule.bonus_type === 'flat') {
    return Math.trunc(rule.bonus_value);
  }
  // per_dollar: bonus points per $1, exact cents math, rounded down to a whole point.
  return Math.floor((amountCents * rule.bonus_value) / 100);
}

function ruleAmountLabel(rule) {
  const hasMin = rule.min_amount_cents !== null && rule.min_amount_cents !== undefined;
  const hasMax = rule.max_amount_cents !== null && rule.max_amount_cents !== undefined;
  if (hasMin && hasMax) return `${formatCents(rule.min_amount_cents)} to ${formatCents(rule.max_amount_cents)}`;
  if (hasMin) return `${formatCents(rule.min_amount_cents)} and up`;
  if (hasMax) return `Up to ${formatCents(rule.max_amount_cents)}`;
  return 'Any amount';
}

function ruleBonusLabel(rule) {
  if (rule.bonus_type === 'flat') return `${formatPoints(rule.bonus_value)} flat`;
  return `${formatPoints(rule.bonus_value)} per $1`;
}

function ruleDetail(rule, amountCents) {
  if (rule.bonus_type === 'flat') {
    return `Flat bonus: ${formatPoints(rule.bonus_value)}`;
  }
  return `${formatPoints(rule.bonus_value)} per $1 on ${formatCents(amountCents)}`;
}

// Calculate base + automatic bonus points for a purchase at an organization.
// Pure function of current rules, so it is used for previews and for saving.
function calculateQuote(db, { organizationId, amountCents, dateISO }) {
  const org = db.prepare('SELECT * FROM organizations WHERE id = ?').get(Number(organizationId));
  if (!org) throw new Error('Organization not found.');
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new Error('Enter an amount greater than $0.00.');
  }

  const date = dateISO || todayISO();
  const baseRate = baseRateForOrganization(org);
  const basePoints = computeBasePoints(amountCents, baseRate);

  const rules = db.prepare('SELECT * FROM bonus_rules WHERE active = 1 ORDER BY id ASC').all();
  const bonusLines = [];
  for (const rule of rules) {
    if (!ruleMatchesOrganization(rule, org)) continue;
    if (!ruleMatchesAmount(rule, amountCents)) continue;
    if (!ruleMatchesDate(rule, date)) continue;
    const points = computeRulePoints(rule, amountCents);
    if (!points) continue;
    bonusLines.push({
      rule_id: rule.id,
      name: rule.name,
      applies_to: rule.applies_to,
      points,
      detail: ruleDetail(rule, amountCents),
    });
  }

  const bonusPoints = bonusLines.reduce((sum, line) => sum + line.points, 0);
  return {
    organization: org,
    date,
    amountCents,
    baseRate,
    basePoints,
    bonusLines,
    bonusPoints,
    totalPoints: basePoints + bonusPoints,
  };
}

module.exports = {
  BASE_RATE_BUSINESS,
  BASE_RATE_NONPROFIT,
  MAX_AMOUNT_CENTS,
  GROUP_LABELS,
  todayISO,
  formatCents,
  centsToPlainDollars,
  formatPoints,
  formatPointsPlain,
  dollarsToCents,
  parsePointsInteger,
  isValidDateISO,
  baseRateForOrganization,
  computeBasePoints,
  appliesToLabel,
  ruleMatchesOrganization,
  ruleMatchesAmount,
  ruleMatchesDate,
  computeRulePoints,
  ruleAmountLabel,
  ruleBonusLabel,
  ruleDetail,
  calculateQuote,
};
