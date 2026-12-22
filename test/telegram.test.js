import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TelegramClient,
  TelegramError,
  buildValidMessage,
  escapeHtml,
} from '../src/telegram.js';

test('escapeHtml dan buildValidMessage', () => {
  assert.equal(escapeHtml(`<b>&"'`), '&lt;b&gt;&amp;&quot;&#39;');
  const message = buildValidMessage({
    code: 'Valid_Code1',
    link: 'https://claude.ai/referral/Valid_Code1',
    campaign: 'claude_code_guest_pass',
    source: 'https://example.com/page?a=1&b=2',
    checkedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.match(message, /Referral Claude valid/);
  assert.match(message, /<code>Valid_Code1<\/code>/);
  assert.match(message, /https:\/\/claude\.ai\/referral\/Valid_Code1/);
  assert.match(message, /claude_code_guest_pass/);
  assert.match(message, /example\.com\/page\?a=1&amp;b=2/);
  assert.match(message, /2026-01-01T00:00:00\.000Z/);
});

test('TelegramClient.sendValid mengirim ke semua chat dengan payload benar', async () => {
  const calls = [];
  const httpRequest = async (request) => {
    calls.push(request);
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: JSON.stringify({ ok: true, result: { message_id: calls.length } }),
    };
  };
  const client = new TelegramClient({ token: 'TOKEN', chatIds: ['111', '-100222'], httpRequest });

  const sent = await client.sendValid({
    code: 'Valid_Code1',
    link: 'https://claude.ai/referral/Valid_Code1',
    campaign: 'guest',
    source: 'manual',
    checkedAt: '2026-01-01T00:00:00.000Z',
  });

  assert.equal(sent, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.telegram.org/botTOKEN/sendMessage');
  assert.equal(calls[0].method, 'POST');
  const payload = JSON.parse(calls[0].body);
  assert.equal(payload.chat_id, '111');
  assert.equal(payload.parse_mode, 'HTML');
  assert.equal(payload.link_preview_options.is_disabled, true);
  assert.equal(payload.disable_web_page_preview, undefined);
  assert.match(payload.text, /Referral Claude valid/);
  assert.equal(JSON.parse(calls[1].body).chat_id, '-100222');
});

test('TelegramClient melempar TelegramError dengan retry_after dan tanpa membocorkan token', async () => {
  const httpRequest = async () => ({
    ok: false,
    status: 429,
    headers: new Headers(),
    body: JSON.stringify({
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 5',
      parameters: { retry_after: 5 },
    }),
  });
  const client = new TelegramClient({ token: 'RAHASIA_TOKEN', httpRequest });

  await assert.rejects(
    () => client.sendMessage('111', 'halo'),
    (error) => {
      assert.ok(error instanceof TelegramError);
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterMs, 5000);
      assert.match(error.message, /Too Many Requests/);
      assert.ok(!error.message.includes('RAHASIA_TOKEN'));
      return true;
    },
  );
});

test('TelegramClient.getUpdates memberi timeout curl lebih lama dari long-poll', async () => {
  let captured;
  const client = new TelegramClient({
    token: 'TOKEN',
    timeoutMs: 1000,
    httpRequest: async (request) => {
      captured = request;
      return { ok: true, status: 200, headers: new Headers(), body: JSON.stringify({ ok: true, result: [] }) };
    },
  });
  await client.getUpdates({ offset: 5, timeoutSec: 25, limit: 10 });
  assert.equal(captured.timeoutMs, 40000);
  const payload = JSON.parse(captured.body);
  assert.deepEqual(payload, { offset: 5, timeout: 25, limit: 10, allowed_updates: ['message'] });
});
