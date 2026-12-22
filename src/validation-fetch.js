/**
 * Fallback pembaca (reader) untuk endpoint validasi Claude.
 *
 * Di sebagian VPS, IP datacenter selalu mendapat challenge Cloudflare (HTTP 403)
 * walau request sudah memakai header browser. Jika akses langsung 403, request
 * dicoba lewat layanan pembaca publik (default: r.jina.ai) yang mengambil URL
 * dari jaringan mereka sendiri. Hasilnya dinormalisasi kembali menjadi respons
 * HTTP biasa agar kontrak validasi tidak berubah.
 *
 * Fallback ini hanya dipakai untuk request validasi (bukan Telegram / scraping),
 * dan bisa dimatikan lewat READER_FALLBACK=false.
 */

export const READER_FALLBACK_BASE = 'https://r.jina.ai/';
const MARKER = 'Markdown Content:';
const TARGET_ERROR_RE = /Warning: Target URL returned error (\d{3})/;

function stripCodeFence(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^```[A-Za-z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/);
  return match ? match[1].trim() : trimmed;
}

/**
 * Mengurai respons teks layanan pembaca.
 * Contoh:
 *   Title: ...
 *   URL Source: https://claude.ai/api/referral/code/ABC
 *   Markdown Content:
 *   {"code":"ABC","campaign":"...","is_valid":true}
 *
 * @returns {{status: number, body: string} | null}
 */
export function parseReaderResponse(text) {
  if (typeof text !== 'string') return null;
  const markerAt = text.indexOf(MARKER);
  if (markerAt === -1) return null;

  const body = stripCodeFence(text.slice(markerAt + MARKER.length));
  const warning = text.match(TARGET_ERROR_RE);
  if (warning) {
    return { status: Number(warning[1]), body };
  }
  return { status: 200, body };
}

export function createValidationHttpRequest({
  httpRequest,
  fallbackBase = READER_FALLBACK_BASE,
  fallbackEnabled = true,
  logger,
  now = () => Date.now(),
} = {}) {
  if (typeof httpRequest !== 'function') {
    throw new TypeError('createValidationHttpRequest membutuhkan httpRequest.');
  }
  const base = fallbackBase ? String(fallbackBase).replace(/\/+$/, '') + '/' : null;
  if (!fallbackEnabled || !base) return httpRequest;

  return async function validationHttpRequest(options) {
    const direct = await httpRequest(options);
    if (direct.status !== 403) return direct;

    const target = String(options.url);
    const separator = target.includes('?') ? '&' : '?';
    const readerUrl = `${base}${target}${separator}_=${now()}`;
    logger?.debug(`Akses langsung 403; mencoba fallback pembaca untuk ${target}.`);

    let readerResponse;
    try {
      readerResponse = await httpRequest({
        url: readerUrl,
        method: 'GET',
        headers: {
          accept: 'text/plain',
          'x-no-cache': 'true',
          'user-agent': options.headers?.['user-agent'] ?? options.headers?.['User-Agent'],
        },
        timeoutMs: options.timeoutMs,
        maxBytes: Math.max(Number(options.maxBytes) || 0, 1024 * 1024),
        curlBin: options.curlBin,
      });
    } catch (error) {
      logger?.warn(`Fallback pembaca gagal diakses: ${error.message}`);
      return direct;
    }

    if (readerResponse.status === 429) {
      logger?.warn('Fallback pembaca mengembalikan HTTP 429 (rate limit).');
      return {
        ok: false,
        status: 429,
        headers: readerResponse.headers,
        body: readerResponse.body,
      };
    }

    if (!readerResponse.ok) {
      logger?.warn(`Fallback pembaca mengembalikan HTTP ${readerResponse.status}.`);
      return {
        ok: false,
        status: 502,
        headers: new Headers(),
        body: `Fallback pembaca gagal (HTTP ${readerResponse.status}).`,
      };
    }

    const parsed = parseReaderResponse(readerResponse.body);
    if (!parsed) {
      logger?.warn('Respons fallback pembaca tidak dikenali; memakai hasil akses langsung (403).');
      return direct;
    }

    logger?.debug(`Fallback pembaca berhasil (status target ${parsed.status}).`);
    return {
      ok: parsed.status >= 200 && parsed.status < 300,
      status: parsed.status,
      headers: new Headers(),
      body: parsed.body,
    };
  };
}
