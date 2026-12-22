import { referralLink } from './extract.js';
import { DEFAULT_USER_AGENT } from './config.js';

export const CLAUDE_BASE_URL = 'https://claude.ai';
// Campaign yang kode-nya bisa is_valid=true tetapi bukan gift/guest pass 7 hari.
const NON_GUEST_PASS_CAMPAIGN = /^claude_invite_contest/i;
const CODE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_RETRY_WAIT_MS = 60_000;
const MAX_VALIDATION_BODY_BYTES = 256 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;

  if (/^\d+(\.\d+)?$/.test(text)) {
    return Math.max(0, Math.round(Number(text) * 1000));
  }
  const timestamp = Date.parse(text);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - nowMs);
  return null;
}

/**
 * Menerjemahkan respons endpoint validasi menjadi hasil yang konsisten.
 *
 * Kontrak endpoint (per Desember 2026):
 * - 200 + null                              -> kode tidak ada
 * - 200 + { is_valid: false, campaign, ... } -> kode ada tapi tidak aktif
 * - 200 + { is_valid: true,  campaign, ... } -> kode valid
 * - 403                                      -> challenge Cloudflare / diblokir
 * - 429                                      -> rate limited
 */
export function classifyValidationResponse({ status, body, headers, code }) {
  if (status === 429) {
    return {
      status: 'rate_limited',
      httpStatus: 429,
      reason: 'rate_limited',
      code,
      campaign: null,
      retryAfterMs: parseRetryAfterMs(getHeader(headers, 'retry-after')),
    };
  }

  if (status === 403) {
    return {
      status: 'blocked',
      httpStatus: 403,
      reason: 'forbidden_or_challenge',
      code,
      campaign: null,
    };
  }

  if (status !== 200) {
    return {
      status: 'error',
      httpStatus: status,
      reason: `http_${status}`,
      code,
      campaign: null,
    };
  }

  const text = String(body ?? '').trim();
  if (text === '' || text === 'null') {
    return {
      status: 'invalid',
      httpStatus: 200,
      reason: 'not_found',
      code,
      campaign: null,
    };
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return {
      status: 'error',
      httpStatus: 200,
      reason: 'invalid_json',
      code,
      campaign: null,
    };
  }

  if (data === null) {
    return { status: 'invalid', httpStatus: 200, reason: 'not_found', code, campaign: null };
  }

  if (typeof data !== 'object' || Array.isArray(data)) {
    return { status: 'error', httpStatus: 200, reason: 'unexpected_response', code, campaign: null };
  }

  const campaign = typeof data.campaign === 'string' && data.campaign ? data.campaign : null;

  if (data.is_valid === true) {
    if (campaign && NON_GUEST_PASS_CAMPAIGN.test(campaign)) {
      return {
        status: 'invalid',
        httpStatus: 200,
        reason: 'not_guest_pass',
        code,
        campaign,
      };
    }
    return {
      status: 'valid',
      httpStatus: 200,
      reason: null,
      code,
      campaign,
      link: referralLink(code),
    };
  }

  if (data.is_valid === false) {
    return {
      status: 'invalid',
      httpStatus: 200,
      reason: 'expired_or_used',
      code,
      campaign,
    };
  }

  return { status: 'error', httpStatus: 200, reason: 'missing_is_valid', code, campaign };
}

export class ReferralValidator {
  #httpRequest;
  #baseUrl;
  #timeoutMs;
  #curlBin;
  #minIntervalMs;
  #maxRetries;
  #maxRetryWaitMs;
  #sleep;
  #now;
  #headers;
  #nextAllowedAt = 0;
  #queue = Promise.resolve();

  constructor({
    httpRequest,
    baseUrl = CLAUDE_BASE_URL,
    timeoutMs = 20000,
    curlBin = 'curl',
    minIntervalMs = 3000,
    maxRetries = 1,
    maxRetryWaitMs = DEFAULT_RETRY_WAIT_MS,
    userAgent = DEFAULT_USER_AGENT,
    logger,
    sleep: sleepFn = sleep,
    now = () => Date.now(),
  } = {}) {
    if (typeof httpRequest !== 'function') {
      throw new TypeError('ReferralValidator membutuhkan fungsi httpRequest.');
    }
    this.#httpRequest = httpRequest;
    this.#baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.#timeoutMs = timeoutMs;
    this.#curlBin = curlBin;
    this.#minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.#maxRetries = Math.max(0, Number(maxRetries) || 0);
    this.#maxRetryWaitMs = Math.max(0, Number(maxRetryWaitMs) || 0);
    this.#sleep = sleepFn;
    this.#now = now;
    this.logger = logger;
    this.#headers = {
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.9',
      'content-type': 'application/json',
      referer: 'https://claude.ai/',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      'user-agent': userAgent,
    };
  }

  /** Antrian serial: satu pengecekan pada satu waktu, dengan jeda minimum. */
  validate(code) {
    const run = this.#queue.then(() => this.#validate(code));
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #validate(code) {
    if (typeof code !== 'string' || !CODE_PATTERN.test(code)) {
      throw new Error('Format kode referral tidak valid.');
    }

    let attempt = 0;
    let lastResult = null;

    while (attempt <= this.#maxRetries) {
      await this.#waitForSlot();

      let response;
      try {
        response = await this.#httpRequest({
          url: `${this.#baseUrl}/api/referral/code/${encodeURIComponent(code)}`,
          headers: this.#headers,
          timeoutMs: this.#timeoutMs,
          maxBytes: MAX_VALIDATION_BODY_BYTES,
          curlBin: this.#curlBin,
        });
      } catch (error) {
        const unavailable = error.code === 'ENOENT' || error.code === 'EACCES';
        if (!unavailable && attempt < this.#maxRetries) {
          this.#defer(this.#backoff(attempt));
          attempt++;
          continue;
        }
        return {
          status: 'error',
          httpStatus: error.status ?? 0,
          reason: unavailable ? 'curl_unavailable' : 'network_error',
          error: error.message,
          code,
          campaign: null,
        };
      }

      lastResult = classifyValidationResponse({
        status: response.status,
        body: response.body,
        headers: response.headers,
        code,
      });

      if (lastResult.status === 'rate_limited') {
        const waitMs = lastResult.retryAfterMs ?? Math.max(this.#minIntervalMs, 1000);
        if (attempt < this.#maxRetries && waitMs <= this.#maxRetryWaitMs) {
          this.#defer(waitMs);
          attempt++;
          continue;
        }
        return lastResult;
      }

      if (lastResult.status === 'error' && lastResult.httpStatus >= 500 && attempt < this.#maxRetries) {
        this.#defer(this.#backoff(attempt));
        attempt++;
        continue;
      }

      return lastResult;
    }

    return lastResult;
  }

  async #waitForSlot() {
    const waitMs = this.#nextAllowedAt - this.#now();
    if (waitMs > 0) await this.#sleep(waitMs);
    this.#nextAllowedAt = this.#now() + this.#minIntervalMs;
  }

  #defer(ms) {
    this.#nextAllowedAt = Math.max(this.#nextAllowedAt, this.#now() + Math.max(0, ms));
  }

  #backoff(attempt) {
    return Math.max(this.#minIntervalMs, 500) * (attempt + 1);
  }
}
