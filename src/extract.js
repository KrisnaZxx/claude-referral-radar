export const MAX_CODE_LENGTH = 128;
export const CODE_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Link absolut/bare domain: https://claude.ai/referral/CODE, //claude.ai/referral/CODE,
// claude.ai/referral/CODE, www.claude.ai/refferal/CODE. Lookbehind mencegah
// notclaude.ai atau subdomain lain ikut cocok.
const DOMAIN_LINK_SOURCE =
  '(?<![A-Za-z0-9.-])(?:www\\.)?claude\\.ai\\/(?:referral|refferal)\\/([A-Za-z0-9_-]{3,128})';
// Input manual boleh berupa path saja: "/referral/CODE" atau "referral/CODE".
const INPUT_PATH_RE = /^\/?(?:referral|refferal)\/([A-Za-z0-9_-]{3,128})(?:[/?#].*)?$/i;

function normalizeForExtraction(value) {
  return String(value ?? '')
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u003[aA]/g, ':')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&#x2[fF];|&#47;|&sol;/gi, '/')
    .replace(/&#x3[aA];|&colon;/gi, ':');
}

function safelyDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * Mengambil semua kode referral dari teks bebas (HTML, JSON, Markdown, RSS, dll).
 * Mendukung link yang di-escape (\/, \u002F), HTML entity, dan URL-encoded.
 */
export function extractCodes(text) {
  if (typeof text !== 'string' || text.length === 0) return [];

  const normalized = normalizeForExtraction(text);
  const variants = [normalized];
  const decoded = safelyDecodeUri(normalized);
  if (decoded && decoded !== normalized) variants.push(decoded);

  const found = new Set();
  for (const variant of variants) {
    const matches = variant.matchAll(new RegExp(DOMAIN_LINK_SOURCE, 'gi'));
    for (const match of matches) {
      if (match[1]) found.add(match[1]);
    }
  }
  return [...found];
}

/**
 * Mengubah input user (kode polos atau link referral) menjadi kode.
 * Mengembalikan null jika bukan kode/link yang dikenali.
 */
export function parseCandidate(input, { minLength = 1 } = {}) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (trimmed.length <= MAX_CODE_LENGTH && CODE_RE.test(trimmed)) {
    return trimmed.length >= minLength ? trimmed : null;
  }

  const pathMatch = trimmed.match(INPUT_PATH_RE);
  if (pathMatch && pathMatch[1].length >= minLength) return pathMatch[1];

  const codes = extractCodes(trimmed);
  return codes.find((code) => code.length >= minLength) ?? null;
}

export function isValidCode(code) {
  return typeof code === 'string' && CODE_RE.test(code);
}

export function referralLink(code) {
  if (!isValidCode(code)) throw new Error('Kode referral tidak valid.');
  return `https://claude.ai/referral/${encodeURIComponent(code)}`;
}

/** URL yang selalu dipakai saat menampilkan/mengirim link (path resmi: /referral/). */
export function canonicalReferralUrl(code) {
  return referralLink(code);
}
