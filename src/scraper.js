import { extractCodes } from './extract.js';

const SOURCE_ACCEPT = 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.7';
// Kode referral Claude yang sebenarnya berukuran 10 karakter. Hasil pencarian
// sering menampilkan versi terpotong (3-5 karakter) di snippet/URL display,
// jadi kandidat hasil scrape minimal 8 karakter. Input manual tetap fleksibel.
export const MIN_SCRAPED_CODE_LENGTH = 8;

// Direktori publik claudecoworkcourse.com menyimpan kode aktif, belum
// terverifikasi, dan sudah pensiun di satu halaman. Hanya baris aktif dan
// belum terverifikasi yang masih baru (< 24 jam) yang layak dicek; kode
// pensiun/terlalu lama tidak perlu menghabiskan kuota validasi.
const GUEST_PASS_DIRECTORY_HOST = 'claudecoworkcourse.com';
const GUEST_PASS_DIRECTORY_PATH = '/claude-guest-passes';
const DIRECTORY_ROW_RE = /<tr\b[^>]*class="[^"]*gpx-row[^"]*"[^>]*>[\s\S]*?<\/tr>/gi;
const RECENT_UNVERIFIED_AGE_RE = /\b(?:[1-9]\d?|1\d\d)\s*(?:m|min|mins|minutes?|h|hr|hrs|hours?)\s+ago\b/i;

/**
 * Mengekstrak kode dari direktori guest pass publik.
 * Baris live selalu diambil; baris unverified hanya jika umurnya masih hitungan
 * menit/jam. Kode di luar baris (mis. widget/riwayat tertanam) diabaikan.
 */
export function extractDirectoryCodes(html) {
  const keptRows = [];
  for (const match of String(html ?? '').matchAll(DIRECTORY_ROW_RE)) {
    const row = match[0];
    if (/gpx-row--live\b/.test(row)) {
      keptRows.push(row);
      continue;
    }
    if (/gpx-row--unverified\b/.test(row)) {
      const text = row.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (RECENT_UNVERIFIED_AGE_RE.test(text)) keptRows.push(row);
    }
  }
  return extractCodes(keptRows.join('\n'));
}

function extractCodesForSource(source, body) {
  let url;
  try {
    url = new URL(source);
  } catch {
    return extractCodes(body);
  }
  const host = url.hostname.replace(/^www\./i, '').toLowerCase();
  if (host === GUEST_PASS_DIRECTORY_HOST && url.pathname.startsWith(GUEST_PASS_DIRECTORY_PATH)) {
    return extractDirectoryCodes(body);
  }
  return extractCodes(body);
}

/**
 * Mengambil halaman sumber lalu mengekstrak kode referral dari isinya.
 * Kegagalan satu sumber tidak menggagalkan sumber lain.
 */
export async function scrapeSources({
  sources,
  httpRequest,
  timeoutMs = 25000,
  maxBytes = 5 * 1024 * 1024,
  curlBin = 'curl',
  userAgent,
  logger,
}) {
  const result = { candidates: [], errors: [] };
  const seen = new Set();

  for (const source of sources) {
    let response;
    try {
      response = await httpRequest({
        url: source,
        headers: {
          accept: SOURCE_ACCEPT,
          'accept-language': 'en-US,en;q=0.9',
          'user-agent': userAgent,
        },
        timeoutMs,
        maxBytes,
        curlBin,
      });
    } catch (error) {
      result.errors.push({ source, error: error.message });
      logger?.warn(`Gagal mengambil sumber ${source}: ${error.message}`);
      continue;
    }

    if (!response.ok) {
      const error = `HTTP ${response.status}`;
      result.errors.push({ source, error });
      logger?.warn(`Sumber ${source} mengembalikan ${error}; dilewati.`);
      continue;
    }

    const codes = extractCodesForSource(source, response.body).filter(
      (code) => code.length >= MIN_SCRAPED_CODE_LENGTH,
    );
    let added = 0;
    for (const code of codes) {
      if (seen.has(code)) continue;
      seen.add(code);
      result.candidates.push({ code, source });
      added++;
    }
    logger?.info(`Scrape ${source}: ${codes.length} kode ditemukan (${added} baru).`);
  }

  return result;
}
