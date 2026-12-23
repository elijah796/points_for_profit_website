'use strict';

// Minimal CSV parser used for the published Google Sheets feeds.
function parseRow(row) {
  const values = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < row.length; i += 1) {
    const char = row[i];

    if (inQuotes) {
      if (char === '"') {
        if (row[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
      continue;
    }

    if (char === ',') {
      values.push(current);
      current = '';
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      continue;
    }

    current += char;
  }

  values.push(current);
  return values.map((value) => value.trim());
}

function parseCsv(csvText) {
  const lines = String(csvText || '')
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().length);
  if (!lines.length) return [];

  const headers = parseRow(lines[0]);
  return lines.slice(1).map((line) => {
    const values = parseRow(line);
    return headers.reduce((row, header, index) => {
      row[header] = values[index] !== undefined ? values[index].trim() : '';
      return row;
    }, {});
  });
}

function parseTags(tagString) {
  return String(tagString || '')
    .split(/[,|;]/g)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function isPinnacleTags(tagString) {
  return parseTags(tagString).some(
    (tag) => tag.replace(/^#/, '').trim().toLowerCase() === 'pinnacle partner'
  );
}

module.exports = { parseCsv, parseRow, parseTags, isPinnacleTags };
