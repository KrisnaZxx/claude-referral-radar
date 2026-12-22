import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  HELP_TEXT,
  buildScanSummaryMessage,
  formatCheckResult,
  formatStatus,
  handleBotUpdate,
  runBot,
  startAutoScan,
} from '../src/bot.js';
import { LockBusyError } from '../src/lock.js';
import { createNullLogger } from '../src/logger.js';

function makeTelegram() {
  return {
    sent: [],
    async sendMessage(chatId, text) {
      this.sent.push({ chatId: String(chatId), text });
      return { message_id: this.sent.length };
    },
  };
}

function makeUpdate(text, chatId = 111, updateId = 1) {
  return { update_id: updateId, message: { chat: { id: chatId }, text } };
}

const baseSummary = {
  dryRun: false,
  candidates: { unique: 3, manual: 2, scraped: 1, sources: 1, sourceErrors: [] },
  checked: 3,
  valid: 2,
  invalid: 1,
  errors: 0,
  skipped: 0,
  notified: 2,
  notifyErrors: [],
  stopReason: null,
};

test('formatCheckResult dan buildScanSummaryMessage', () => {
  const valid = formatCheckResult(
    { status: 'valid', campaign: 'guest_pass', link: 'https://claude.ai/referral/Valid_1' },
    'Valid_1',
  );
  assert.match(valid, /Referral valid/);
  assert.match(valid, /https:\/\/claude\.ai\/referral\/Valid_1/);
  assert.match(valid, /guest_pass/);

  const invalid = formatCheckResult({ status: 'invalid', reason: 'not_found', campaign: null }, 'Bad_Code1');
  assert.match(invalid, /tidak valid/);
  assert.match(invalid, /tidak ditemukan/);

  const limited = formatCheckResult({ status: 'rate_limited', retryAfterMs: 3000 }, 'A');
  assert.match(limited, /rate limit/);
  assert.match(limited, /3 detik/);

  const blocked = formatCheckResult({ status: 'blocked' }, 'A');
  assert.match(blocked, /diblokir/);

  const notGuest = formatCheckResult({ status: 'invalid', reason: 'not_guest_pass' }, 'A');
  assert.match(notGuest, /bukan referral gift\/guest pass 7 hari/);

  const summary = buildScanSummaryMessage(baseSummary);
  assert.match(summary, /Scan selesai/);
  assert.match(summary, /3<\/b> unik/);
  assert.match(summary, /Dicek: <b>3<\/b> — ✅ 2 valid/);
  assert.match(summary, /Terkirim ke Telegram: <b>2<\/b>/);
});

test('handleBotUpdate: chat tidak terdaftar diabaikan', async () => {
  const telegram = makeTelegram();
  let called = false;
  await handleBotUpdate({
    update: makeUpdate('/check Valid_1', 999),
    allowedChatIds: new Set(['111']),
    telegram,
    runScan: async () => baseSummary,
    checkCode: async () => {
      called = true;
      return { status: 'valid' };
    },
    getStats: async () => ({}),
    logger: createNullLogger(),
  });
  assert.equal(called, false);
  assert.equal(telegram.sent.length, 0);
});

test('handleBotUpdate: /help, perintah tak dikenal, dan /check', async () => {
  const telegram = makeTelegram();
  const checked = [];
  const deps = {
    allowedChatIds: new Set(['111']),
    telegram,
    runScan: async () => baseSummary,
    checkCode: async (code) => {
      checked.push(code);
      return { status: 'valid', campaign: 'guest', link: `https://claude.ai/referral/${code}` };
    },
    getStats: async () => ({}),
    logger: createNullLogger(),
  };

  await handleBotUpdate({ ...deps, update: makeUpdate('/help@MyBot') });
  assert.equal(telegram.sent[0].text, HELP_TEXT);

  await handleBotUpdate({ ...deps, update: makeUpdate('/entah') });
  assert.match(telegram.sent[1].text, /tidak dikenal/i);

  await handleBotUpdate({ ...deps, update: makeUpdate('/check https://claude.ai/referral/Check_Code1') });
  assert.deepEqual(checked, ['Check_Code1']);
  assert.equal(telegram.sent[2].chatId, '111');
  assert.match(telegram.sent[2].text, /Referral valid/);
  assert.match(telegram.sent[2].text, /Check_Code1/);

  await handleBotUpdate({ ...deps, update: makeUpdate('/check') });
  assert.match(telegram.sent[3].text, /Format/);
  assert.deepEqual(checked, ['Check_Code1']);
});

test('handleBotUpdate: /scan, lock sibuk, dan /status', async () => {
  const telegram = makeTelegram();
  let scans = 0;
  const stats = {
    total: 5,
    valid: 2,
    validNotified: 1,
    validPending: 1,
    invalid: 2,
    errors: 1,
    lastScan: { startedAt: 'a', finishedAt: 'b', checked: 3, valid: 1, notified: 1, invalid: 2, errors: 0, stopReason: 'max_checks' },
  };
  const deps = {
    allowedChatIds: new Set(['111']),
    telegram,
    runScan: async () => {
      scans++;
      if (scans === 1) return baseSummary;
      throw new LockBusyError('sibuk');
    },
    checkCode: async () => ({ status: 'invalid' }),
    getStats: async () => stats,
    logger: createNullLogger(),
  };

  await handleBotUpdate({ ...deps, update: makeUpdate('/scan') });
  assert.equal(telegram.sent[0].text.startsWith('⏳'), true);
  assert.match(telegram.sent[1].text, /Scan selesai/);

  await handleBotUpdate({ ...deps, update: makeUpdate('/scan') });
  assert.match(telegram.sent[3].text, /sedang berjalan/);

  await handleBotUpdate({ ...deps, update: makeUpdate('/status') });
  assert.match(telegram.sent[4].text, /Total kode tersimpan: <b>5<\/b>/);
  assert.match(telegram.sent[4].text, /terkirim: 1, belum terkirim: 1/);
  assert.match(formatStatus(stats), /mencapai batas MAX_CHECKS_PER_RUN/);
});

test('runBot: inisialisasi offset, proses update, simpan offset, simpan file offset', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'referral-bot-'));
  try {
    const offsetFile = path.join(dir, 'bot-offset.json');
    const controller = new AbortController();
    const sent = [];
    const calls = [];

    const telegram = {
      async getUpdates(options) {
        calls.push(options);
        if (options.offset === -1) return [];
        return [makeUpdate('/help', 111, 7)];
      },
      async sendMessage(chatId, text) {
        sent.push({ chatId, text });
        controller.abort();
        return { message_id: 1 };
      },
    };

    await runBot({
      telegram,
      allowedChatIds: ['111'],
      runScan: async () => baseSummary,
      checkCode: async () => ({ status: 'invalid' }),
      getStats: async () => ({}),
      offsetFile,
      logger: createNullLogger(),
      signal: controller.signal,
    });

    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, HELP_TEXT);
    assert.deepEqual(calls[0], { offset: -1, timeoutSec: 0, limit: 1 });
    assert.deepEqual(calls[1], { offset: 0, timeoutSec: 25, limit: 20 });
    assert.deepEqual(JSON.parse(await readFile(offsetFile, 'utf8')), { offset: 8 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('startAutoScan: berjalan berkala, tidak tumpang tindih, dan bisa dihentikan', async () => {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const gates = [];
  const task = () => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    return new Promise((resolve) => {
      gates.push(() => {
        active--;
        resolve();
      });
    });
  };

  const stop = startAutoScan({ intervalMs: 15, initialDelayMs: 0, task, logger: createNullLogger() });
  await delay(45);
  assert.equal(calls, 1);
  gates[0]();
  await delay(45);
  assert.ok(calls >= 2);
  assert.equal(maxActive, 1);

  stop();
  while (gates.length) gates.shift()();
  const callsAfterStop = calls;
  await delay(40);
  assert.equal(calls, callsAfterStop);
});

test('startAutoScan: interval 0 tidak menjalankan apa pun', async () => {
  let calls = 0;
  const stop = startAutoScan({ intervalMs: 0, initialDelayMs: 0, task: async () => calls++ });
  await new Promise((resolve) => setTimeout(resolve, 20));
  stop();
  assert.equal(calls, 0);
});

test('runBot: memakai offset tersimpan dan tidak mengambil update terakhir lagi', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'referral-bot-'));
  try {
    const offsetFile = path.join(dir, 'bot-offset.json');
    await writeFile(offsetFile, JSON.stringify({ offset: 20 }), 'utf8');
    const controller = new AbortController();
    const calls = [];

    const telegram = {
      async getUpdates(options) {
        calls.push(options);
        controller.abort();
        return [];
      },
      async sendMessage() {
        return { message_id: 1 };
      },
    };

    await runBot({
      telegram,
      allowedChatIds: ['111'],
      runScan: async () => baseSummary,
      checkCode: async () => ({ status: 'invalid' }),
      getStats: async () => ({}),
      offsetFile,
      logger: createNullLogger(),
      signal: controller.signal,
    });

    assert.deepEqual(calls, [{ offset: 20, timeoutSec: 25, limit: 20 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
