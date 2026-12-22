import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.js';
import { createNullLogger } from '../src/logger.js';
import { ReferralValidator } from '../src/validator.js';
import { runScan } from '../src/scan.js';
import { StateStore } from '../src/state.js';
import { referralLink } from '../src/extract.js';

const MIN = 60_000;

async function withWorkspace(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'referral-scan-'));
  const dataDir = path.join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
  try {
    const config = loadConfig(
      {
        DATA_DIR: 'data',
        MIN_CHECK_INTERVAL_MS: '0',
        LOG_LEVEL: 'silent',
        TELEGRAM_CHAT_ID: '1',
        TELEGRAM_BOT_TOKEN: 'token',
      },
      { rootDir: dir },
    );
    return await fn({ dir, dataDir, config });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function ok(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

function makeHttpRequest({ sourceUrl, sourceBody, responses }) {
  return async ({ url }) => {
    if (sourceUrl && url === sourceUrl) return ok(sourceBody);
    const prefix = 'https://claude.ai/api/referral/code/';
    if (url.startsWith(prefix)) {
      const code = decodeURIComponent(url.slice(prefix.length));
      if (!(code in responses)) throw new Error(`Kode tak terduga: ${code}`);
      return ok(responses[code]);
    }
    throw new Error(`URL tak terduga: ${url}`);
  };
}

function makeNotifier({ failCode = null } = {}) {
  const sent = [];
  let failRemaining = failCode ? 1 : 0;
  return {
    sent,
    async sendValid(valid) {
      if (failRemaining > 0 && valid.code === failCode) {
        failRemaining--;
        throw new Error('Telegram sedang down');
      }
      sent.push(valid);
      return 1;
    },
  };
}

test('runScan: scrape + manual, kirim hanya yang valid, lalu skip saat diulang', async () => {
  await withWorkspace(async ({ config, dataDir }) => {
    const sourceUrl = 'https://example.com/thread';
    await writeFile(path.join(dataDir, 'codes.txt'), 'Manual_OK1\nExpired_1\n', 'utf8');
    await writeFile(path.join(dataDir, 'sources.txt'), `${sourceUrl}\n`, 'utf8');
    const sourceBody = `
      <a href="https://claude.ai/referral/Scraped_OK2">ok</a>
      https://claude.ai/referral/Manual_OK1
      https://example.com/go?u=https%3A%2F%2Fclaude.ai%2Freferral%2FExpired_1
      https://claude.ai/api/referral/code/Bukan_Kandidat
      <a href="/referral/Bukan_Kandidat2">relatif</a>
    `;
    const responses = {
      Manual_OK1: { code: 'Manual_OK1', campaign: 'campaign_manual', is_valid: true },
      Expired_1: null,
      Scraped_OK2: { code: 'Scraped_OK2', campaign: 'claude_code_guest_pass', is_valid: true },
    };
    const httpRequest = makeHttpRequest({ sourceUrl, sourceBody, responses });
    const validator = new ReferralValidator({ httpRequest, minIntervalMs: 0, maxRetries: 0 });
    const notifier = makeNotifier();
    const store = new StateStore(config.stateFile);
    const logger = createNullLogger();

    let nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const now = () => new Date(nowMs);
    const deps = { config, store, validator, notifier, logger, httpRequest, now };

    const first = await runScan(deps);
    assert.equal(first.dryRun, false);
    assert.equal(first.candidates.manual, 2);
    assert.equal(first.candidates.scraped, 3);
    assert.equal(first.candidates.unique, 3);
    assert.equal(first.candidates.sources, 1);
    assert.deepEqual(first.candidates.sourceErrors, []);
    assert.equal(first.checked, 3);
    assert.equal(first.valid, 2);
    assert.equal(first.invalid, 1);
    assert.equal(first.errors, 0);
    assert.equal(first.skipped, 0);
    assert.equal(first.notified, 2);
    assert.equal(first.stopReason, null);

    assert.deepEqual(
      notifier.sent.map((item) => item.code),
      ['Manual_OK1', 'Scraped_OK2'],
    );
    const manualNotification = notifier.sent[0];
    assert.equal(manualNotification.link, 'https://claude.ai/referral/Manual_OK1');
    assert.equal(manualNotification.campaign, 'campaign_manual');
    assert.equal(manualNotification.source, 'manual');
    assert.equal(manualNotification.checkedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(notifier.sent[1].source, sourceUrl);

    assert.equal(store.get('Manual_OK1').status, 'valid');
    assert.equal(store.get('Manual_OK1').notifiedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(store.get('Expired_1').status, 'invalid');
    assert.equal(store.get('Expired_1').reason, 'not_found');
    assert.equal(store.get('Scraped_OK2').status, 'valid');
    assert.equal(store.get('Bukan_Kandidat'), null);
    assert.equal(store.stats().validNotified, 2);
    assert.equal(store.stats().lastScan.checked, 3);

    const saved = JSON.parse(await readFile(config.stateFile, 'utf8'));
    assert.equal(saved.codes.Manual_OK1.status, 'valid');

    // Scan kedua 1 menit kemudian: semua masih dalam masa skip / sudah terkirim.
    nowMs += MIN;
    const second = await runScan(deps);
    assert.equal(second.candidates.unique, 3);
    assert.equal(second.checked, 0);
    assert.equal(second.skipped, 3);
    assert.equal(second.valid, 0);
    assert.equal(second.notified, 0);
    assert.equal(notifier.sent.length, 2);

    // Scan ketiga setelah 6 jam: kode invalid dicek ulang dan bisa jadi valid.
    nowMs = Date.UTC(2026, 0, 1, 6, 1, 0);
    responses.Expired_1 = { code: 'Expired_1', campaign: 'campaign_baru', is_valid: true };
    const third = await runScan(deps);
    assert.equal(third.checked, 1);
    assert.equal(third.skipped, 2);
    assert.equal(third.valid, 1);
    assert.equal(third.notified, 1);
    assert.deepEqual(
      notifier.sent.map((item) => item.code),
      ['Manual_OK1', 'Scraped_OK2', 'Expired_1'],
    );
    assert.equal(store.get('Expired_1').status, 'valid');
    assert.equal(store.get('Expired_1').campaign, 'campaign_baru');
    assert.equal(store.stats().validNotified, 3);
  });
});

test('runScan: dry-run tidak mengirim Telegram dan tidak menulis state', async () => {
  await withWorkspace(async ({ config, dataDir }) => {
    await writeFile(path.join(dataDir, 'codes.txt'), 'Dry_Valid1\nDry_Invalid1\n', 'utf8');
    const responses = {
      Dry_Valid1: { code: 'Dry_Valid1', is_valid: true },
      Dry_Invalid1: null,
    };
    const httpRequest = makeHttpRequest({ responses });
    const validator = new ReferralValidator({ httpRequest, minIntervalMs: 0, maxRetries: 0 });
    const store = new StateStore(config.stateFile);

    const summary = await runScan({
      config,
      store,
      validator,
      notifier: null,
      logger: createNullLogger(),
      httpRequest,
      dryRun: true,
    });

    assert.equal(summary.dryRun, true);
    assert.equal(summary.checked, 2);
    assert.equal(summary.valid, 1);
    assert.equal(summary.invalid, 1);
    assert.equal(summary.validLinks[0].notified, false);
    assert.equal(summary.notified, 0);
    assert.equal(store.stats().total, 0);
    await assert.rejects(() => access(config.stateFile));
  });
});

test('runScan: gagal kirim Telegram tidak menandai notified, dicoba lagi scan berikutnya', async () => {
  await withWorkspace(async ({ config, dataDir }) => {
    await writeFile(path.join(dataDir, 'codes.txt'), 'Retry_Valid1\nOther_Valid2\n', 'utf8');
    const responses = {
      Retry_Valid1: { code: 'Retry_Valid1', is_valid: true },
      Other_Valid2: { code: 'Other_Valid2', is_valid: true },
    };
    const httpRequest = makeHttpRequest({ responses });
    const validator = new ReferralValidator({ httpRequest, minIntervalMs: 0, maxRetries: 0 });
    const notifier = makeNotifier({ failCode: 'Retry_Valid1' });
    const store = new StateStore(config.stateFile);

    let nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const now = () => new Date(nowMs);
    const deps = { config, store, validator, notifier, logger: createNullLogger(), httpRequest, now };

    const first = await runScan(deps);
    assert.equal(first.valid, 2);
    assert.equal(first.notified, 1);
    assert.equal(first.notifyErrors.length, 1);
    assert.equal(first.notifyErrors[0].code, 'Retry_Valid1');
    assert.deepEqual(notifier.sent.map((item) => item.code), ['Other_Valid2']);
    assert.equal(store.get('Retry_Valid1').status, 'valid');
    assert.equal(store.get('Retry_Valid1').notifiedAt, null);

    nowMs += MIN;
    const second = await runScan(deps);
    assert.equal(second.checked, 1);
    assert.equal(second.skipped, 1);
    assert.equal(second.valid, 1);
    assert.equal(second.notified, 1);
    assert.deepEqual(notifier.sent.map((item) => item.code), ['Other_Valid2', 'Retry_Valid1']);
    assert.equal(store.get('Retry_Valid1').notifiedAt, '2026-01-01T00:01:00.000Z');
  });
});

test('runScan: rate limit menghentikan scan dan tidak mengecek kode berikutnya', async () => {
  await withWorkspace(async ({ config, dataDir }) => {
    await writeFile(path.join(dataDir, 'codes.txt'), 'Limit_A1\nLimit_B2\nLimit_C3\n', 'utf8');
    const checked = [];
    const validator = {
      async validate(code) {
        checked.push(code);
        if (code === 'Limit_A1') {
          return { status: 'rate_limited', httpStatus: 429, reason: 'rate_limited', code, campaign: null, retryAfterMs: 5000 };
        }
        return { status: 'valid', httpStatus: 200, code, campaign: null, link: referralLink(code) };
      },
    };
    const notifier = makeNotifier();
    const store = new StateStore(config.stateFile);

    const summary = await runScan({
      config,
      store,
      validator,
      notifier,
      logger: createNullLogger(),
      now: () => new Date('2026-01-01T00:00:00Z'),
    });

    assert.deepEqual(checked, ['Limit_A1']);
    assert.equal(summary.checked, 1);
    assert.equal(summary.errors, 1);
    assert.equal(summary.stopReason, 'rate_limited');
    assert.equal(notifier.sent.length, 0);
    assert.equal(store.get('Limit_A1').status, 'rate_limited');
    assert.equal(store.get('Limit_B2'), null);
  });
});

test('runScan: MAX_CHECKS_PER_RUN membatasi pengecekan, sisanya dilanjutkan scan berikutnya', async () => {
  await withWorkspace(async ({ config, dataDir }) => {
    await writeFile(path.join(dataDir, 'codes.txt'), 'Batas_A1\nBatas_B2\nBatas_C3\n', 'utf8');
    const checked = [];
    const validator = {
      async validate(code) {
        checked.push(code);
        return { status: 'valid', httpStatus: 200, code, campaign: null, link: referralLink(code) };
      },
    };
    const notifier = makeNotifier();
    const store = new StateStore(config.stateFile);
    const limitedConfig = { ...config, scan: { ...config.scan, maxChecksPerRun: 1 } };
    let nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const now = () => new Date(nowMs);

    const first = await runScan({ config: limitedConfig, store, validator, notifier, logger: createNullLogger(), now });
    assert.deepEqual(checked, ['Batas_A1']);
    assert.equal(first.checked, 1);
    assert.equal(first.notified, 1);
    assert.equal(first.stopReason, 'max_checks');

    nowMs += MIN;
    const second = await runScan({ config: limitedConfig, store, validator, notifier, logger: createNullLogger(), now });
    assert.deepEqual(checked, ['Batas_A1', 'Batas_B2']);
    assert.equal(second.checked, 1);
    assert.equal(second.skipped, 1);
    assert.equal(second.stopReason, 'max_checks');
  });
});
