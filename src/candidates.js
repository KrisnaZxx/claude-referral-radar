import { readFile } from 'node:fs/promises';
import { parseCandidate } from './extract.js';

export function normalizeSourceUrl(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

export function normalizeCandidateEntry(input) {
  const code = parseCandidate(input);
  return code ? { code, source: 'manual' } : null;
}

async function readLines(filePath) {
  try {
    return (await readFile(filePath, 'utf8')).split(/\r?\n/);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Membaca kode/link manual dari file (satu per baris, # untuk komentar). */
export async function readManualCandidates(filePath, logger) {
  const lines = await readLines(filePath);
  const result = [];
  const seen = new Set();

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;

    const withoutComment = raw.replace(/\s+#.*$/, '').trim();
    const code = parseCandidate(withoutComment);
    if (!code) {
      logger?.warn(`Baris ${i + 1} di ${filePath} bukan kode/link referral yang valid; dilewati.`);
      continue;
    }
    if (seen.has(code)) continue;
    seen.add(code);
    result.push({ code, source: 'manual' });
  }
  return result;
}

/** Membaca daftar URL sumber scrape (satu per baris, # untuk komentar). */
export async function readSourceList(filePath, logger) {
  const lines = await readLines(filePath);
  const result = [];
  const seen = new Set();

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;

    const url = normalizeSourceUrl(raw);
    if (!url) {
      logger?.warn(`Baris ${i + 1} di ${filePath} bukan URL http/https yang valid; dilewati.`);
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    result.push(url);
  }
  return result;
}
