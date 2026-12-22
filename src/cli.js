#!/usr/bin/env node
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import {
  ConfigError,
  assertTelegramConfigured,
  loadConfig,
  loadDotEnv,
} from './config.js';
import { createLogger } from './logger.js';
import { httpRequest } from './http.js';
import { ReferralValidator } from './validator.js';
import { TelegramClient } from './telegram.js';
import { StateStore } from './state.js';
import { runScan } from './scan.js';
import { withFileLock } from './lock.js';
import { parseCandidate, referralLink } from './extract.js';
import { createValidationHttpRequest } from './validation-fetch.js';
import { runBot, startAutoScan, buildScanSummaryMessage } from './bot.js';

const HELP = `Claude Referral Radar

Pemakaian:
  node src/cli.js scan  [--dry-run] [--limit N] [--code KODE]... [--source URL]...
  node src/cli.js watch [--dry-run] [--limit N] [--code KODE]... [--source URL]...
  node src/cli.js check <kode|link> [--notify]
  node src/cli.js bot
  node src/cli.js help

Keterangan:
  scan     Scrape sumber + validasi kandidat sekali jalan, lalu kirim yang valid ke Telegram.
  watch    Seperti scan, diulang otomatis setiap SCAN_INTERVAL_MINUTES.
  check    Validasi satu kode/link. Tambahkan --notify untuk mengirim ke Telegram bila valid.
  bot      Jalankan bot Telegram (long polling): /scan, /check, /status, /help.

Opsi:
  --dry-run     Validasi tetap jalan, tetapi TIDAK mengirim Telegram dan TIDAK menyimpan state.
  --limit N     Batasi jumlah kode yang dicek pada putaran ini (1-1000).
  --code X      Tambah kode/link manual untuk putaran ini (boleh diulang).
  --source URL  Tambah URL halaman publik untuk di-scrape (boleh diulang).
  --notify      (khusus check) Kirim hasil valid ke Telegram.

Konfigurasi dibaca dari environment / file .env (lihat .env.example).`;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const first = args[0];
  const command = first && !first.startsWith('-') ? args.shift() : 'scan';
  const options = {
    command,
    codes: [],
    sources: [],
    dryRun: null,
    limit: null,
    notify: false,
    help: false,
    positionals: [],
  };

  if (command === 'help') {
    options.help = true;
    options.command = 'help';
    return options;
  }

  const requireValue = (flag, index) => {
    const value = args[index];
    if (value === undefined || value.startsWith('--')) {
      throw new UsageError(`Opsi ${flag} membutuhkan nilai.`);
    }
    return value;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--notify') {
      options.notify = true;
    } else if (arg === '--limit') {
      const raw = requireValue('--limit', ++i);
      if (!/^\d+$/.test(raw)) throw new UsageError('--limit harus bilangan bulat 1-1000.');
      const limit = Number(raw);
      if (limit < 1 || limit > 1000) throw new UsageError('--limit harus bilangan bulat 1-1000.');
      options.limit = limit;
    } else if (arg === '--code') {
      options.codes.push(requireValue('--code', ++i));
    } else if (arg === '--source') {
      options.sources.push(requireValue('--source', ++i));
    } else if (arg.startsWith('-')) {
      throw new UsageError(`Opsi tidak dikenal: ${arg}`);
    } else {
      options.positionals.push(arg);
    }
  }

  const validCommands = new Set(['scan', 'watch', 'bot', 'check', 'help']);
  if (!validCommands.has(options.command)) {
    throw new UsageError(`Perintah tidak dikenal: ${options.command}`);
  }
  if (!options.help) {
    if (options.notify && options.command !== 'check') {
      throw new UsageError('--notify hanya bisa dipakai bersama perintah check.');
    }
    if (options.limit !== null && !['scan', 'watch'].includes(options.command)) {
      throw new UsageError('--limit hanya bisa dipakai bersama scan atau watch.');
    }
    if (options.command === 'bot' && (options.codes.length > 0 || options.sources.length > 0)) {
      throw new UsageError('--code / --source tidak dipakai pada mode bot; gunakan data/codes.txt dan data/sources.txt.');
    }
    if (options.command === 'check' && options.sources.length > 0) {
      throw new UsageError('--source tidak dipakai pada perintah check.');
    }
  }
  return options;
}

function applyOverrides(config, options) {
  return {
    ...config,
    scan: {
      ...config.scan,
      dryRun: options.dryRun ?? config.scan.dryRun,
      maxChecksPerRun: options.limit ?? config.scan.maxChecksPerRun,
    },
  };
}

function createRuntime(config, logger) {
  const validationHttpRequest = createValidationHttpRequest({
    httpRequest,
    fallbackEnabled: config.http.readerFallback,
    fallbackBase: config.http.readerFallbackBase,
    logger,
  });
  const validator = new ReferralValidator({
    httpRequest: validationHttpRequest,
    timeoutMs: config.http.timeoutMs,
    curlBin: config.http.curlBin,
    minIntervalMs: config.scan.minCheckIntervalMs,
    userAgent: config.http.userAgent,
    logger,
  });
  const store = new StateStore(config.stateFile, { logger });
  const notifier =
    config.telegram.token && config.telegram.chatIds.length > 0
      ? new TelegramClient({
          token: config.telegram.token,
          chatIds: config.telegram.chatIds,
          httpRequest,
          curlBin: config.http.curlBin,
          timeoutMs: config.http.timeoutMs,
        })
      : null;
  return { validator, store, notifier };
}

function scanOnce({ config, runtime, options, logger }) {
  const lockFile = path.join(config.dataDir, 'scan.lock');
  return withFileLock(
    lockFile,
    () =>
      runScan({
        config,
        store: runtime.store,
        validator: runtime.validator,
        notifier: runtime.notifier,
        logger,
        httpRequest,
        dryRun: config.scan.dryRun,
        extraCandidates: options.codes,
        extraSources: options.sources,
      }),
    { staleMs: config.scan.lockStaleMs },
  );
}

function printSummary(summary, logger) {
  logger.info(
    `Ringkasan: ${summary.candidates.unique} kandidat unik, ${summary.checked} dicek -> ` +
      `${summary.valid} valid, ${summary.invalid} invalid, ${summary.errors} error, ` +
      `${summary.skipped} dilewati, ${summary.notified} terkirim ke Telegram.`,
  );
  if (summary.stopReason) logger.warn(`Scan berhenti: ${summary.stopReason}`);
}

async function commandScan(config, options, logger) {
  const runtime = createRuntime(config, logger);
  let summary;
  try {
    summary = await scanOnce({ config, runtime, options, logger });
  } catch (error) {
    if (error.name === 'LockBusyError') {
      logger.warn(error.message);
      return 0;
    }
    throw error;
  }
  printSummary(summary, logger);
  return 0;
}

async function commandWatch(config, options, logger) {
  const runtime = createRuntime(config, logger);
  for (;;) {
    try {
      const summary = await scanOnce({ config, runtime, options, logger });
      printSummary(summary, logger);
    } catch (error) {
      if (error.name === 'LockBusyError') logger.warn(error.message);
      else logger.error(`Scan gagal: ${error.message}`);
    }
    const minutes = Math.round(config.scan.intervalMs / 60000);
    logger.info(`Menunggu ${minutes} menit sampai scan berikutnya... (Ctrl+C untuk berhenti)`);
    await new Promise((resolve) => setTimeout(resolve, config.scan.intervalMs));
  }
}

async function commandCheck(config, options, logger) {
  const input = options.codes[0] ?? options.positionals.join(' ').trim();
  const code = parseCandidate(input);
  if (!code) {
    throw new UsageError('Kode/link referral tidak valid. Contoh: check 18tu0-9FlA');
  }

  if (options.notify) assertTelegramConfigured(config);
  const runtime = createRuntime(config, logger);
  const result = await runtime.validator.validate(code);

  if (result.status === 'valid') {
    const link = result.link ?? referralLink(code);
    logger.info(`VALID ${code}${result.campaign ? ` (${result.campaign})` : ''} -> ${link}`);
    if (options.notify) {
      if (!runtime.notifier) throw new ConfigError('Telegram belum dikonfigurasi untuk --notify.');
      const sent = await runtime.notifier.sendValid({
        code,
        link,
        campaign: result.campaign,
        source: 'manual',
        checkedAt: new Date().toISOString(),
      });
      logger.info(`Terkirim ke Telegram (${sent} chat).`);
    }
  } else if (result.status === 'invalid') {
    logger.info(
      `TIDAK VALID ${code} (${result.reason ?? 'invalid'}${result.campaign ? `, campaign ${result.campaign}` : ''}).`,
    );
  } else {
    logger.warn(`GAGAL cek ${code}: ${result.status} (${result.error ?? result.reason ?? `HTTP ${result.httpStatus ?? '?'}`})`);
  }
  return 0;
}

async function commandBot(config, options, logger) {
  const runtime = createRuntime(config, logger);
  const controller = new AbortController();

  const stop = () => {
    logger.info('Menghentikan bot...');
    controller.abort();
    // Jangan menunggu long-poll curl selesai saat user menekan Ctrl+C.
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const runScanForBot = () => scanOnce({ config, runtime, options: { codes: [], sources: [] }, logger });
  const checkCode = (code) => runtime.validator.validate(code);
  const getStats = async () => {
    await runtime.store.load();
    return runtime.store.stats();
  };

  const autoScanTask = async () => {
    let summary;
    try {
      summary = await runScanForBot();
    } catch (error) {
      if (error.name === 'LockBusyError') {
        logger.warn(`Auto-scan dilewati: ${error.message}`);
        return;
      }
      throw error;
    }
    logger.info(
      `Auto-scan selesai: ${summary.checked} dicek, ${summary.valid} valid, ${summary.invalid} invalid, ${summary.errors} error, ${summary.notified} terkirim.`,
    );
    const noteworthy = summary.notified > 0 || summary.notifyErrors.length > 0 || Boolean(summary.stopReason);
    if (!noteworthy) return;

    const text = buildScanSummaryMessage(summary);
    for (const chatId of config.telegram.chatIds) {
      await runtime.notifier.sendMessage(chatId, text).catch((error) => {
        logger.warn(`Gagal mengirim ringkasan auto-scan ke ${chatId}: ${error.message}`);
      });
    }
  };

  if (config.scan.botAutoScan) {
    startAutoScan({
      intervalMs: config.scan.intervalMs,
      initialDelayMs: config.scan.botAutoScanInitialMs,
      task: autoScanTask,
      logger,
      signal: controller.signal,
    });
    logger.info(
      `Auto-scan aktif setiap ${Math.max(1, Math.round(config.scan.intervalMs / 60000))} menit (pertama setelah ${Math.round(config.scan.botAutoScanInitialMs / 1000)} detik).`,
    );
  } else {
    logger.info('Auto-scan nonaktif (BOT_AUTO_SCAN=false).');
  }

  await runBot({
    telegram: runtime.notifier,
    allowedChatIds: config.telegram.chatIds,
    runScan: runScanForBot,
    checkCode,
    getStats,
    offsetFile: path.join(config.dataDir, 'bot-offset.json'),
    logger,
    signal: controller.signal,
  });
  return 0;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  try {
    const options = parseCliArgs(argv);
    if (options.help || options.command === 'help') {
      console.log(HELP);
      return 0;
    }

    loadDotEnv();
    const baseConfig = loadConfig(env);
    const config = applyOverrides(baseConfig, options);
    const logger = createLogger(config.logLevel);

    if (options.command === 'scan') {
      if (!config.scan.dryRun) assertTelegramConfigured(config);
      return await commandScan(config, options, logger);
    }
    if (options.command === 'watch') {
      if (!config.scan.dryRun) assertTelegramConfigured(config);
      return await commandWatch(config, options, logger);
    }
    if (options.command === 'check') {
      return await commandCheck(config, options, logger);
    }
    if (options.command === 'bot') {
      assertTelegramConfigured(config);
      return await commandBot(config, options, logger);
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`Kesalahan argumen: ${error.message}\nJalankan "node src/cli.js help" untuk bantuan.`);
      return 2;
    }
    if (error instanceof ConfigError) {
      console.error(`Kesalahan konfigurasi: ${error.message}`);
      return 2;
    }
    console.error(`Fatal: ${error?.message ?? error}`);
    return 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().then((code) => {
    process.exitCode = code;
  });
}
