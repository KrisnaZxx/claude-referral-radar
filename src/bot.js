import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseCandidate, referralLink } from './extract.js';
import { LockBusyError } from './lock.js';
import { escapeHtml } from './telegram.js';

export const HELP_TEXT = [
  '🤖 <b>Claude Referral Radar</b>',
  '',
  'Perintah yang tersedia:',
  '• /scan — scrape sumber publik &amp; cek kandidat sekarang',
  '• /check &lt;kode|link&gt; — cek satu kode atau link referral',
  '• /status — lihat ringkasan hasil pengecekan',
  '• /help — tampilkan bantuan ini',
  '',
  'Bot juga dapat scan otomatis berkala dari sumber publik (lihat BOT_AUTO_SCAN).',
  'Hanya chat yang terdaftar di <code>TELEGRAM_CHAT_ID</code> yang dilayani.',
].join('\n');

const STOP_REASON_LABELS = {
  max_checks: 'mencapai batas MAX_CHECKS_PER_RUN',
  blocked: 'diblokir (HTTP 403 / challenge Cloudflare)',
  rate_limited: 'kena rate limit (HTTP 429)',
  consecutive_errors: '2 error berturut-turut',
  curl_unavailable: 'curl tidak tersedia',
};

function abortableDelay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export function formatCheckResult(result, code) {
  const safeCode = escapeHtml(code);

  if (result.status === 'valid') {
    const link = result.link ?? referralLink(code);
    const lines = [
      '✅ <b>Referral valid</b>',
      '',
      `🔑 Kode: <code>${safeCode}</code>`,
      `🔗 Link: <a href="${escapeHtml(link)}">${escapeHtml(link)}</a>`,
    ];
    if (result.campaign) lines.push(`🏷️ Campaign: <code>${escapeHtml(result.campaign)}</code>`);
    return lines.join('\n');
  }

  if (result.status === 'invalid') {
    const reason =
      result.reason === 'not_found'
        ? 'Kode tidak ditemukan.'
        : result.reason === 'not_guest_pass'
          ? 'Kode aktif, tetapi bukan referral gift/guest pass 7 hari.'
          : 'Kode tidak aktif, sudah kedaluwarsa, atau sudah dipakai/diklaim.';
    const lines = [
      '❌ <b>Referral tidak valid</b>',
      '',
      `🔑 Kode: <code>${safeCode}</code>`,
      `ℹ️ Alasan: ${escapeHtml(reason)}`,
    ];
    if (result.campaign) lines.push(`🏷️ Campaign: <code>${escapeHtml(result.campaign)}</code>`);
    return lines.join('\n');
  }

  if (result.status === 'blocked') {
    return [
      '⛔ <b>Pengecekan diblokir</b>',
      '',
      `Kode: <code>${safeCode}</code>`,
      'Cloudflare mengembalikan HTTP 403. Coba lagi nanti; script tidak akan memaksa request berulang.',
    ].join('\n');
  }

  if (result.status === 'rate_limited') {
    const wait = result.retryAfterMs ? ` Coba lagi setelah ±${Math.ceil(result.retryAfterMs / 1000)} detik.` : ' Coba lagi nanti.';
    return `⏳ <b>Kena rate limit</b> (HTTP 429) untuk kode <code>${safeCode}</code>.${wait}`;
  }

  const detail = result.error ?? result.reason ?? `HTTP ${result.httpStatus ?? '?'}`;
  return [
    '⚠️ <b>Gagal mengecek referral</b>',
    '',
    `Kode: <code>${safeCode}</code>`,
    `Detail: ${escapeHtml(String(detail).slice(0, 400))}`,
  ].join('\n');
}

export function buildScanSummaryMessage(summary) {
  const lines = [
    '📊 <b>Scan selesai</b>',
    '',
    `Kandidat: <b>${summary.candidates.unique}</b> unik (manual ${summary.candidates.manual}, scrape ${summary.candidates.scraped} dari ${summary.candidates.sources} sumber)`,
    `Dicek: <b>${summary.checked}</b> — ✅ ${summary.valid} valid, ❌ ${summary.invalid} invalid, ⚠️ ${summary.errors} error`,
    `Dilewati: ${summary.skipped} (sudah dicek sebelumnya / belum waktunya recheck)`,
    `Terkirim ke Telegram: <b>${summary.notified}</b>`,
  ];
  if (summary.notifyErrors.length > 0) lines.push(`⚠️ Gagal kirim: ${summary.notifyErrors.length}`);
  if (summary.candidates.sourceErrors.length > 0) {
    lines.push(`⚠️ Sumber gagal diambil: ${summary.candidates.sourceErrors.length}`);
  }
  if (summary.stopReason) lines.push(`⏹ Dihentikan: ${escapeHtml(STOP_REASON_LABELS[summary.stopReason] ?? summary.stopReason)}`);
  if (summary.dryRun) lines.push('🧪 Mode dry-run: tidak ada pesan/state yang dikirim.');
  return lines.join('\n');
}

export function formatStatus(stats) {
  const last = stats.lastScan;
  const lines = [
    '📈 <b>Status Radar</b>',
    '',
    `Total kode tersimpan: <b>${stats.total}</b>`,
    `✅ Valid: <b>${stats.valid}</b> (terkirim: ${stats.validNotified}, belum terkirim: ${stats.validPending})`,
    `❌ Invalid: <b>${stats.invalid}</b>`,
    `⚠️ Error / belum selesai: <b>${stats.errors}</b>`,
  ];
  if (last) {
    lines.push(
      '',
      '🕒 Scan terakhir:',
      `Mulai: ${escapeHtml(last.startedAt ?? '-')}`,
      `Selesai: ${escapeHtml(last.finishedAt ?? '-')}`,
      `Hasil: ${last.checked} dicek, ${last.valid} valid, ${last.notified} terkirim, ${last.invalid} invalid, ${last.errors} error`,
    );
    if (last.stopReason) lines.push(`Dihentikan: ${escapeHtml(STOP_REASON_LABELS[last.stopReason] ?? last.stopReason)}`);
  } else {
    lines.push('', 'Belum ada scan yang tercatat.');
  }
  return lines.join('\n');
}

export async function handleBotUpdate({ update, allowedChatIds, telegram, runScan, checkCode, getStats, logger }) {
  const message = update?.message;
  if (!message || !message.chat || typeof message.text !== 'string') return;

  const chatId = String(message.chat.id);
  if (!allowedChatIds.has(chatId)) {
    logger?.warn(`Pesan dari chat ${chatId} diabaikan karena tidak ada di TELEGRAM_CHAT_ID.`);
    return;
  }

  const reply = (text) => telegram.sendMessage(chatId, text);
  const tokens = message.text.trim().split(/\s+/);
  const command = (tokens.shift() ?? '').split('@')[0].toLowerCase();
  const argument = tokens.join(' ').trim();

  if (command === '/start' || command === '/help') {
    await reply(HELP_TEXT);
    return;
  }

  if (command === '/scan') {
    await reply('⏳ Scan dimulai. Kode yang valid akan dikirim ke chat notifikasi...');
    let summary;
    try {
      summary = await runScan();
    } catch (error) {
      if (error instanceof LockBusyError) {
        await reply('⏳ Scan lain sedang berjalan. Coba lagi beberapa saat lagi.');
        return;
      }
      throw error;
    }
    await reply(buildScanSummaryMessage(summary));
    return;
  }

  if (command === '/check') {
    const code = parseCandidate(argument);
    if (!code) {
      await reply('❌ Format: <code>/check &lt;kode-atau-link&gt;</code>\nContoh: <code>/check 18tu0-9FlA</code>');
      return;
    }
    const result = await checkCode(code);
    await reply(formatCheckResult(result, code));
    return;
  }

  if (command === '/status') {
    const stats = await getStats();
    await reply(formatStatus(stats));
    return;
  }

  await reply('Perintah tidak dikenal. Ketik /help untuk melihat daftar perintah.');
}

/**
 * Menjalankan task secara berkala tanpa menumpuk eksekusi (jika task sebelumnya
 * belum selesai, tick berikutnya dilewati). Timer di-unref agar tidak menahan
 * proses test/exit. Mengembalikan fungsi stop.
 */
export function startAutoScan({ intervalMs, initialDelayMs = 0, task, logger, signal } = {}) {
  if (typeof task !== 'function') throw new TypeError('startAutoScan membutuhkan fungsi task.');
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return () => {};

  let running = false;
  const run = async () => {
    if (running || signal?.aborted) return;
    running = true;
    try {
      await task();
    } catch (error) {
      logger?.error(`Auto-scan gagal: ${error.message}`);
    } finally {
      running = false;
    }
  };

  const first = setTimeout(run, Math.max(0, Number(initialDelayMs) || 0));
  const timer = setInterval(run, intervalMs);
  first.unref?.();
  timer.unref?.();

  const stop = () => {
    clearTimeout(first);
    clearInterval(timer);
    signal?.removeEventListener('abort', stop);
  };
  signal?.addEventListener('abort', stop, { once: true });
  return stop;
}

async function loadOffset(filePath) {
  try {
    const data = JSON.parse(await readFile(filePath, 'utf8'));
    return Number.isInteger(data?.offset) && data.offset >= 0 ? data.offset : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function saveOffset(filePath, offset) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify({ offset })}\n`, 'utf8');
}

/**
 * Long-polling bot Telegram. Perintah /scan memakai pipeline yang sama dengan CLI.
 */
export async function runBot({
  telegram,
  allowedChatIds = telegram.chatIds,
  runScan,
  checkCode,
  getStats,
  offsetFile,
  logger,
  signal,
}) {
  const allowed = new Set((allowedChatIds ?? []).map(String));
  if (allowed.size === 0) throw new Error('Tidak ada chat yang diizinkan untuk mode bot.');

  let offset = await loadOffset(offsetFile);
  if (offset == null) {
    // Lewati perintah lama yang menumpuk saat bot mati; mulai dari update terbaru.
    try {
      const latest = await telegram.getUpdates({ offset: -1, timeoutSec: 0, limit: 1 });
      offset = Array.isArray(latest) && latest.length > 0 ? latest[latest.length - 1].update_id + 1 : 0;
    } catch (error) {
      if (error.status === 401 || error.status === 404) {
        throw new Error(`Token bot Telegram ditolak: ${error.message}`);
      }
      logger?.warn(`Tidak bisa mengambil update terakhir saat startup: ${error.message}`);
      offset = 0;
    }
    await saveOffset(offsetFile, offset);
  }

  logger?.info(`Bot Telegram aktif (long polling). Offset: ${offset}.`);

  while (!signal?.aborted) {
    let updates;
    try {
      updates = await telegram.getUpdates({ offset, timeoutSec: 25, limit: 20 });
    } catch (error) {
      if (error.status === 401 || error.status === 404) {
        throw new Error(`Token bot Telegram ditolak: ${error.message}`);
      }

      let delayMs = error.retryAfterMs ?? 3000;
      if (error.status === 409) {
        delayMs = 15000;
        logger?.warn(
          'Telegram mengembalikan 409 Conflict. Kemungkinan webhook sedang aktif; hapus webhook dulu atau hentikan instance bot lain.',
        );
      } else {
        logger?.error(`Polling Telegram gagal: ${error.message}`);
      }
      await abortableDelay(delayMs, signal);
      continue;
    }

    if (!Array.isArray(updates)) continue;

    for (const update of updates) {
      offset = Math.max(offset, update.update_id + 1);
      try {
        await handleBotUpdate({ update, allowedChatIds: allowed, telegram, runScan, checkCode, getStats, logger });
      } catch (error) {
        logger?.error(`Gagal memproses update ${update.update_id}: ${error.message}`);
      }
      await saveOffset(offsetFile, offset).catch((error) => {
        logger?.warn(`Gagal menyimpan offset bot: ${error.message}`);
      });

      if (signal?.aborted) break;
    }
  }
}
