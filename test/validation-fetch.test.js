import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createValidationHttpRequest,
  parseReaderResponse,
} from '../src/validation-fetch.js';
import { createNullLogger } from '../src/logger.js';

function response(status, body, headers = new Headers()) {
  return { ok: status >= 200 && status < 300, status, headers, body };
}

const readerBody = (targetUrl, content, warning = '') => [
  'Title: ',
  '',
  `URL Source: ${targetUrl}`,
  '',
  ...(warning ? [warning, ''] : []),
  'Markdown Content:',
  content,
].join('\n');

test('parseReaderResponse: JSON, null, code fence, dan warning status target', () => {
  assert.deepEqual(parseReaderResponse('Markdown Content:\n{"is_valid":true}'), {
    status: 200,
    body: '{"is_valid":true}',
  });
  assert.deepEqual(parseReaderResponse('Markdown Content:\nnull\n'), { status: 200, body: 'null' });
  assert.deepEqual(parseReaderResponse('Markdown Content:\n```json\n{"a":1}\n```'), {
    status: 200,
    body: '{"a":1}',
  });
  assert.deepEqual(
    parseReaderResponse(readerBody('https://x', 'Too Many', 'Warning: Target URL returned error 429: Too Many Requests')),
    { status: 429, body: 'Too Many' },
  );
  assert.equal(parseReaderResponse('tanpa penanda'), null);
  assert.equal(parseReaderResponse(null), null);
});

test('createValidationHttpRequest: non-403 diteruskan tanpa fallback', async () => {
  let calls = 0;
  const httpRequest = async () => {
    calls++;
    return response(200, 'null');
  };
  const wrapped = createValidationHttpRequest({ httpRequest, logger: createNullLogger(), now: () => 99 });
  const result = await wrapped({ url: 'https://claude.ai/api/referral/code/abc' });
  assert.equal(calls, 1);
  assert.equal(result.status, 200);
  assert.equal(result.body, 'null');
});

test('createValidationHttpRequest: 403 fallback ke pembaca dengan cache-buster', async () => {
  const seen = [];
  const httpRequest = async (options) => {
    seen.push(options);
    if (seen.length === 1) return response(403, '<html>Just a moment...</html>');
    return response(
      200,
      readerBody(
        'https://claude.ai/api/referral/code/Valid_1',
        '{"code":"Valid_1","campaign":"claude_code_guest_pass","is_valid":true}',
      ),
    );
  };
  const wrapped = createValidationHttpRequest({
    httpRequest,
    fallbackBase: 'https://r.jina.ai/',
    logger: createNullLogger(),
    now: () => 12345,
  });
  const result = await wrapped({
    url: 'https://claude.ai/api/referral/code/Valid_1',
    headers: { 'user-agent': 'UA-Tes' },
    timeoutMs: 5000,
    maxBytes: 1000,
    curlBin: 'curl',
  });

  assert.equal(seen.length, 2);
  assert.equal(
    seen[1].url,
    'https://r.jina.ai/https://claude.ai/api/referral/code/Valid_1?_=12345',
  );
  assert.equal(seen[1].headers['x-no-cache'], 'true');
  assert.equal(seen[1].headers['user-agent'], 'UA-Tes');
  assert.equal(seen[1].timeoutMs, 5000);
  assert.ok(seen[1].maxBytes >= 1024 * 1024);
  assert.deepEqual(result, {
    ok: true,
    status: 200,
    headers: result.headers,
    body: '{"code":"Valid_1","campaign":"claude_code_guest_pass","is_valid":true}',
  });
});

test('createValidationHttpRequest: pembaca gagal mengembalikan error/403 asli', async () => {
  const direct403 = () => response(403, 'challenge');
  const make = (reader) =>
    createValidationHttpRequest({
      httpRequest: async (options) =>
        options.url.startsWith('https://r.jina.ai/') ? reader() : direct403(),
      logger: createNullLogger(),
    });

  const rateLimited = await make(() => response(429, 'limit'))({
    url: 'https://claude.ai/api/referral/code/a',
  });
  assert.equal(rateLimited.status, 429);

  const readerDown = await make(() => response(503, 'down'))({
    url: 'https://claude.ai/api/referral/code/a',
  });
  assert.equal(readerDown.status, 502);

  const unparseable = await make(() => response(200, 'halaman aneh'))({
    url: 'https://claude.ai/api/referral/code/a',
  });
  assert.equal(unparseable.status, 403);
  assert.equal(unparseable.body, 'challenge');

  const throws = await make(() => {
    throw new Error('jaringan putus');
  })({ url: 'https://claude.ai/api/referral/code/a' });
  assert.equal(throws.status, 403);
});

test('createValidationHttpRequest: fallback bisa dimatikan', async () => {
  let calls = 0;
  const httpRequest = async () => {
    calls++;
    return response(403, 'challenge');
  };
  const wrapped = createValidationHttpRequest({ httpRequest, fallbackEnabled: false });
  assert.equal(wrapped, httpRequest);
  assert.equal((await wrapped({ url: 'https://claude.ai/api/referral/code/a' })).status, 403);
  assert.equal(calls, 1);
});
