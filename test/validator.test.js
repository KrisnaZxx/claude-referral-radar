import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ReferralValidator,
  classifyValidationResponse,
  parseRetryAfterMs,
} from '../src/validator.js';

test('parseRetryAfterMs: detik dan HTTP-date', () => {
  assert.equal(parseRetryAfterMs('5'), 5000);
  assert.equal(parseRetryAfterMs('0'), 0);
  assert.equal(parseRetryAfterMs(null), null);
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:10 GMT', now), 10000);
  assert.equal(parseRetryAfterMs('bukan angka'), null);
});

test('classifyValidationResponse: semua bentuk respons utama', () => {
  const headers = new Headers({ 'retry-after': '7' });

  assert.deepEqual(classifyValidationResponse({ status: 200, body: 'null', headers, code: 'abc' }), {
    status: 'invalid',
    httpStatus: 200,
    reason: 'not_found',
    code: 'abc',
    campaign: null,
  });

  assert.deepEqual(
    classifyValidationResponse({
      status: 200,
      body: JSON.stringify({ code: 'abc', campaign: 'claude_code_guest_pass', is_valid: false }),
      headers,
      code: 'abc',
    }),
    {
      status: 'invalid',
      httpStatus: 200,
      reason: 'expired_or_used',
      code: 'abc',
      campaign: 'claude_code_guest_pass',
    },
  );

  const valid = classifyValidationResponse({
    status: 200,
    body: JSON.stringify({ code: 'abc', campaign: 'claude_code_guest_pass', is_valid: true }),
    headers,
    code: 'abc',
  });
  assert.equal(valid.status, 'valid');
  assert.equal(valid.campaign, 'claude_code_guest_pass');
  assert.equal(valid.link, 'https://claude.ai/referral/abc');

  const limited = classifyValidationResponse({ status: 429, body: '', headers, code: 'abc' });
  assert.equal(limited.status, 'rate_limited');
  assert.equal(limited.retryAfterMs, 7000);

  const blocked = classifyValidationResponse({ status: 403, body: '<html>challenge</html>', headers, code: 'abc' });
  assert.equal(blocked.status, 'blocked');

  assert.equal(classifyValidationResponse({ status: 500, body: '', headers, code: 'abc' }).status, 'error');

  const nonGuest = classifyValidationResponse({
    status: 200,
    body: JSON.stringify({ code: 'abc', campaign: 'claude_invite_contest', is_valid: true }),
    headers,
    code: 'abc',
  });
  assert.equal(nonGuest.status, 'invalid');
  assert.equal(nonGuest.reason, 'not_guest_pass');

  assert.equal(classifyValidationResponse({ status: 200, body: 'bukan json', headers, code: 'abc' }).reason, 'invalid_json');
  assert.equal(
    classifyValidationResponse({ status: 200, body: '{"code":"abc"}', headers, code: 'abc' }).reason,
    'missing_is_valid',
  );
});

test('ReferralValidator: valid, invalid, dan request URL/header yang benar', async () => {
  const calls = [];
  const validator = new ReferralValidator({
    minIntervalMs: 0,
    maxRetries: 0,
    httpRequest: async (request) => {
      calls.push(request);
      if (request.url.endsWith('/Valid_Code1')) {
        return {
          status: 200,
          headers: new Headers(),
          body: JSON.stringify({ code: 'Valid_Code1', campaign: 'guest', is_valid: true }),
        };
      }
      return { status: 200, headers: new Headers(), body: 'null' };
    },
  });

  const valid = await validator.validate('Valid_Code1');
  assert.equal(valid.status, 'valid');
  assert.equal(valid.link, 'https://claude.ai/referral/Valid_Code1');
  assert.equal(calls[0].url, 'https://claude.ai/api/referral/code/Valid_Code1');
  assert.equal(calls[0].headers.referer, 'https://claude.ai/');
  assert.match(calls[0].headers['user-agent'], /Mozilla/);

  const invalid = await validator.validate('Tidak_Ada1');
  assert.equal(invalid.status, 'invalid');
  assert.equal(invalid.reason, 'not_found');

  await assert.rejects(() => validator.validate('bad code!'), /tidak valid/i);
});

test('ReferralValidator: retry 429 mengikuti Retry-After lalu berhasil', async () => {
  let count = 0;
  const sleeps = [];
  const response = (status, body, headers = {}) => ({ status, body, headers: new Headers(headers) });
  const validator = new ReferralValidator({
    minIntervalMs: 0,
    maxRetries: 1,
    sleep: async (ms) => sleeps.push(ms),
    httpRequest: async () => {
      count++;
      if (count === 1) return response(429, '', { 'retry-after': '2' });
      return response(200, JSON.stringify({ is_valid: true, campaign: 'c' }));
    },
  });

  const result = await validator.validate('Retry_Code1');
  assert.equal(count, 2);
  assert.equal(result.status, 'valid');
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] > 1900 && sleeps[0] <= 2000, `jeda tidak sesuai: ${sleeps[0]}`);
});

test('ReferralValidator: 429 dengan Retry-After terlalu lama tidak di-retry', async () => {
  let count = 0;
  const validator = new ReferralValidator({
    minIntervalMs: 0,
    maxRetries: 2,
    maxRetryWaitMs: 60000,
    httpRequest: async () => {
      count++;
      return { status: 429, body: '', headers: new Headers({ 'retry-after': '120' }) };
    },
  });

  const result = await validator.validate('Limit_Code1');
  assert.equal(count, 1);
  assert.equal(result.status, 'rate_limited');
  assert.equal(result.retryAfterMs, 120000);
});

test('ReferralValidator: 403 tidak di-retry; error jaringan di-retry sekali', async () => {
  let blockedCalls = 0;
  const blockedValidator = new ReferralValidator({
    minIntervalMs: 0,
    maxRetries: 2,
    httpRequest: async () => {
      blockedCalls++;
      return { status: 403, body: 'challenge', headers: new Headers() };
    },
  });
  assert.equal((await blockedValidator.validate('Blocked_1')).status, 'blocked');
  assert.equal(blockedCalls, 1);

  let networkCalls = 0;
  const sleeps = [];
  const networkValidator = new ReferralValidator({
    minIntervalMs: 0,
    maxRetries: 1,
    sleep: async (ms) => sleeps.push(ms),
    httpRequest: async () => {
      networkCalls++;
      const error = new Error('resolusi DNS gagal');
      error.code = 'CURL_FAILED';
      throw error;
    },
  });
  const networkResult = await networkValidator.validate('Network_1');
  assert.equal(networkCalls, 2);
  assert.equal(networkResult.status, 'error');
  assert.equal(networkResult.reason, 'network_error');
  assert.ok(sleeps.length >= 1);
});

test('ReferralValidator: curl tidak tersedia tidak di-retry', async () => {
  let calls = 0;
  const validator = new ReferralValidator({
    minIntervalMs: 0,
    maxRetries: 2,
    httpRequest: async () => {
      calls++;
      const error = new Error('curl tidak ditemukan');
      error.code = 'ENOENT';
      throw error;
    },
  });
  const result = await validator.validate('Curl_Missing');
  assert.equal(calls, 1);
  assert.equal(result.status, 'error');
  assert.equal(result.reason, 'curl_unavailable');
});
