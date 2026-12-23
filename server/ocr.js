'use strict';

const fs = require('node:fs');
const path = require('node:path');

// OCR runs through OCR.space when OCR_SPACE_API_KEY is set (free tier, better on receipts),
// otherwise through local tesseract.js (no account or API key needed).

let tesseractQueue = Promise.resolve();

function queueTesseract(task) {
  const run = tesseractQueue.then(task, task);
  tesseractQueue = run.catch(() => {});
  return run;
}

async function ocrSpace(buffer, mimeType, apiKey) {
  const body = new URLSearchParams();
  body.set('base64Image', `data:${mimeType || 'image/jpeg'};base64,${buffer.toString('base64')}`);
  body.set('OCREngine', '2');
  body.set('scale', 'true');
  body.set('isReceipt', 'true');
  body.set('language', 'eng');

  const response = await fetch('https://api.ocr.space/parse/image', {
    method: 'POST',
    headers: { apikey: apiKey, 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) throw new Error(`OCR.space request failed (${response.status})`);
  const data = await response.json();
  if (data.IsErroredOnProcessing) {
    const msg = Array.isArray(data.ErrorMessage) ? data.ErrorMessage.join(' ') : data.ErrorMessage;
    throw new Error(`OCR.space error: ${msg || 'unknown error'}`);
  }
  const parsed = (data.ParsedResults || []).map((r) => r.ParsedText || '').join('\n');
  return parsed.trim();
}

async function tesseractOcr(buffer, dataDir) {
  const { createWorker } = require('tesseract.js');
  const cachePath = path.join(dataDir, 'tesseract');
  fs.mkdirSync(cachePath, { recursive: true });
  return queueTesseract(async () => {
    const worker = await createWorker('eng', 1, {
      cachePath,
      logger: () => {},
    });
    try {
      const { data } = await worker.recognize(buffer);
      return String(data.text || '').trim();
    } finally {
      await worker.terminate().catch(() => {});
    }
  });
}

async function recognizeText(buffer, mimeType, dataDir) {
  const apiKey = (process.env.OCR_SPACE_API_KEY || '').trim();
  if (apiKey) {
    try {
      const text = await ocrSpace(buffer, mimeType, apiKey);
      if (text) return { text, engine: 'ocr.space' };
    } catch (err) {
      console.warn('[ocr] OCR.space failed, trying local OCR:', err.message);
    }
  }
  const text = await tesseractOcr(buffer, dataDir);
  return { text, engine: 'tesseract.js' };
}

// ---------- Receipt text parsing ----------

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

function validDateParts(year, month, day) {
  if (year < 2000 || year > 2100) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  // Reject dates far in the future (allows one day for time zones).
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const iso = `${year}-${pad2(month)}-${pad2(day)}`;
  if (iso > tomorrow) return null;
  return iso;
}

function extractDate(lines) {
  const text = lines.join('\n');

  // YYYY-MM-DD or YYYY/MM/DD
  let m;
  const isoRe = /\b(20\d{2})[\/\-.](\d{1,2})[\/\-.](\d{1,2})\b/g;
  while ((m = isoRe.exec(text))) {
    const iso = validDateParts(Number(m[1]), Number(m[2]), Number(m[3]));
    if (iso) return iso;
  }

  // Month name first: "Dec 23, 2026" / "December 23 2026"
  const monthNames = Object.keys(MONTHS).join('|');
  const monthFirst = new RegExp(`\\b(${monthNames})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d{2})\\b`, 'i');
  m = monthFirst.exec(text);
  if (m) {
    const iso = validDateParts(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]));
    if (iso) return iso;
  }

  // Day first: "23 Dec 2026"
  const dayFirst = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthNames})\\.?,?\\s+(20\\d{2})\\b`, 'i');
  m = dayFirst.exec(text);
  if (m) {
    const iso = validDateParts(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]));
    if (iso) return iso;
  }

  // US numeric: MM/DD/YYYY or MM/DD/YY (or dashes/dots)
  const usRe = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/g;
  while ((m = usRe.exec(text))) {
    let year = Number(m[3]);
    if (m[3].length === 2) year += 2000;
    const iso = validDateParts(year, Number(m[1]), Number(m[2]));
    if (iso) return iso;
  }
  return null;
}

function moneyMatches(line) {
  const results = [];
  const re = /(-)?\$?\s*(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?!\d)/g;
  let m;
  while ((m = re.exec(line))) {
    const cents = Number(m[2].replace(/,/g, '')) * 100 + Number(m[3]);
    if (Number.isSafeInteger(cents) && cents > 0) {
      results.push({ cents, negative: m[1] === '-' || /\-\s*\$/.test(line.slice(Math.max(0, m.index - 2), m.index)) });
    }
  }
  return results;
}

function extractTotal(lines) {
  let candidate = null;
  let naiveMax = 0;

  for (const line of lines) {
    const upper = line.toUpperCase();
    const amounts = moneyMatches(line);
    if (amounts.length) {
      const largest = Math.max(...amounts.filter((a) => !a.negative).map((a) => a.cents), 0);
      if (largest > naiveMax) naiveMax = largest;
    }

    const hasTotal = /\b(TOTAL|AMOUNT DUE|BALANCE DUE|BALANCE|PAY THIS AMOUNT|SALE TOTAL)\b/.test(upper);
    if (!hasTotal) continue;
    if (/\b(SUB\s*-?\s*TOTAL|SUBTOTAL)\b/.test(upper)) continue;
    if (/\b(SAVINGS|SAVED|SAVE|ITEMS?|QTY|QUANTITY|COUNT|DISCOUNT|TENDER(ED)?|CHANGE|CASH|CARD|PAYMENT)\b/.test(upper)) {
      // A line like "TOTAL SAVINGS $5.00" or "TOTAL ITEMS 3" is not the receipt total.
      if (!/\b(GRAND TOTAL|TOTAL DUE|AMOUNT DUE|BALANCE DUE)\b/.test(upper)) continue;
    }

    const positive = amounts.filter((a) => !a.negative);
    if (positive.length) {
      // Use the last amount on the total line (e.g. "TOTAL  $12.50" or "TOTAL TAX $1.00 $12.50").
      candidate = positive[positive.length - 1].cents;
    }
  }

  if (candidate && candidate > 0) return candidate;
  if (naiveMax > 0) return naiveMax;
  return null;
}

function extractStoreName(lines) {
  const skip = /(receipt|invoice|thank you|thanks|customer copy|merchant copy|order #|order no|tel[:.\s]|phone[:.\s]|fax[:.\s]|www\.|\.com|http)/i;
  for (const raw of lines.slice(0, 8)) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (line.length < 3 || line.length > 80) continue;
    const letters = (line.match(/[A-Za-z]/g) || []).length;
    if (letters < 3) continue;
    if (skip.test(line)) continue;
    if (/\b\d{3}[-.\s)]{0,2}\d{3}[-.\s]\d{4}\b/.test(line)) continue; // phone number
    if (/\$?\d+\.\d{2}\b/.test(line)) continue; // amount line
    if (/\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}/.test(line)) continue; // date line
    return line.replace(/[|*_~]+/g, '').trim().slice(0, 80);
  }
  return '';
}

function normalizeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(the|llc|inc|co|corp|company|ltd|store|shop|of|and)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchOrganization(lines, organizations) {
  if (!organizations || !organizations.length) return null;
  const headText = normalizeName(lines.slice(0, 6).join(' '));
  const allText = normalizeName(lines.join(' '));
  const store = normalizeName(extractStoreName(lines));

  let best = null;
  for (const org of organizations) {
    const orgNorm = normalizeName(org.name);
    if (!orgNorm) continue;
    const tokens = orgNorm.split(' ').filter((t) => t.length >= 3);
    let score = 0;

    if (store && (store === orgNorm || store.includes(orgNorm) || orgNorm.includes(store))) score = 1;
    else if (headText.includes(orgNorm)) score = 0.95;
    else if (orgNorm.length >= 6 && allText.includes(orgNorm)) score = 0.85;
    else if (tokens.length) {
      const found = tokens.filter((t) => headText.includes(t)).length;
      score = found / tokens.length;
      if (tokens.length > 1 && found === 1 && tokens[0].length >= 5) score = Math.max(score, 0.5);
    }

    if (score >= 0.6 && (!best || score > best.score)) {
      best = { org, score };
    }
  }
  return best ? best.org : null;
}

function parseReceiptText(text, organizations) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const date = extractDate(lines);
  const amountCents = extractTotal(lines);
  const storeLine = extractStoreName(lines);
  const matched = matchOrganization(lines, organizations);

  return {
    storeName: matched ? matched.name : storeLine,
    readStoreName: storeLine,
    matchedOrganizationId: matched ? matched.id : null,
    matchedOrganizationName: matched ? matched.name : null,
    date,
    amountCents,
    rawText: lines.join('\n').slice(0, 6000),
  };
}

module.exports = { recognizeText, parseReceiptText, extractDate, extractTotal, extractStoreName, matchOrganization };
