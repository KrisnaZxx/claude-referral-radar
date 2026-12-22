import { referralLink } from './extract.js';
import {
  normalizeCandidateEntry,
  normalizeSourceUrl,
  readManualCandidates,
  readSourceList,
} from './candidates.js';
import { scrapeSources } from './scraper.js';
import { isEligible } from './state.js';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Satu putaran scan:
 * 1. Baca kode manual + scrape link dari sumber publik.
 * 2. Validasi kandidat yang belum pernah dicek / sudah lewat masa recheck.
 * 3. Kirim kode valid yang belum pernah dikirim ke Telegram.
 *
 * @returns ringkasan scan (aman untuk dicetak/dikirim ke Telegram)
 */
export async function runScan({
  config,
  store,
  validator,
  notifier = null,
  logger,
  httpRequest,
  now = () => new Date(),
  dryRun = config.scan.dryRun,
  extraCandidates = [],
  extraSources = [],
  scrape = scrapeSources,
} = {}) {
  if (!dryRun && !notifier) {
    throw new Error('Notifier Telegram belum dikonfigurasi. Gunakan --dry-run atau isi TELEGRAM_BOT_TOKEN dan TELEGRAM_CHAT_ID.');
  }

  await store.load();

  const startedAt = now();
  const toIso = () => now().toISOString();
  const summary = {
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    dryRun: Boolean(dryRun),
    candidates: { manual: 0, scraped: 0, unique: 0, sources: 0, sourceErrors: [] },
    checked: 0,
    valid: 0,
    invalid: 0,
    skipped: 0,
    errors: 0,
    notified: 0,
    validLinks: [],
    notifyErrors: [],
    stopReason: null,
  };

  const manual = [...(await readManualCandidates(config.codesFile, logger))];
  for (const raw of extraCandidates) {
    const entry = normalizeCandidateEntry(raw);
    if (entry) manual.push(entry);
    else logger?.warn(`Kandidat tambahan bukan kode/link valid; dilewati: ${raw}`);
  }

  const sources = [...(await readSourceList(config.sourcesFile, logger))];
  for (const raw of extraSources) {
    const url = normalizeSourceUrl(raw);
    if (url) sources.push(url);
    else logger?.warn(`Sumber tambahan bukan URL http/https valid; dilewati: ${raw}`);
  }
  const uniqueSources = [...new Set(sources)];

  let scraped = { candidates: [], errors: [] };
  if (uniqueSources.length > 0) {
    scraped = await scrape({
      sources: uniqueSources,
      httpRequest,
      timeoutMs: config.http.sourceTimeoutMs,
      maxBytes: config.http.maxSourceBytes,
      curlBin: config.http.curlBin,
      userAgent: config.http.userAgent,
      logger,
    });
  }

  // Manual diprioritaskan saat kode yang sama muncul di beberapa sumber.
  const candidateMap = new Map();
  for (const entry of [...manual, ...scraped.candidates]) {
    if (!entry?.code || candidateMap.has(entry.code)) continue;
    candidateMap.set(entry.code, { code: entry.code, source: entry.source ?? 'manual' });
  }
  const candidates = [...candidateMap.values()];

  summary.candidates.manual = manual.length;
  summary.candidates.scraped = scraped.candidates.length;
  summary.candidates.unique = candidates.length;
  summary.candidates.sources = uniqueSources.length;
  summary.candidates.sourceErrors = scraped.errors;

  logger?.info(
    `Kandidat: ${candidates.length} unik (${manual.length} manual, ${scraped.candidates.length} dari ${uniqueSources.length} sumber).`,
  );
  if (dryRun) {
    logger?.info('Mode dry-run: tidak mengirim Telegram dan tidak menyimpan state.');
  }

  let consecutiveErrors = 0;

  for (const { code, source } of candidates) {
    const previous = store.get(code);
    const eligible = isEligible(previous, now().getTime(), {
      recheckAfterMs: config.scan.recheckAfterMs,
      errorRecheckMs: config.scan.errorRecheckMs,
    });
    if (!eligible) {
      summary.skipped++;
      continue;
    }

    if (summary.checked >= config.scan.maxChecksPerRun) {
      summary.stopReason = 'max_checks';
      break;
    }

    summary.checked++;
    const result = await validator.validate(code);
    const checkedAt = toIso();
    const firstSeenAt = previous?.firstSeenAt ?? checkedAt;

    if (result.status === 'valid') {
      consecutiveErrors = 0;
      summary.valid++;

      const link = result.link ?? referralLink(code);
      const item = {
        code,
        link,
        campaign: result.campaign ?? null,
        source: source ?? 'manual',
        notified: false,
      };
      summary.validLinks.push(item);
      logger?.info(`VALID ${code}${item.campaign ? ` (${item.campaign})` : ''} -> ${link}`);

      if (dryRun) {
        logger?.info(`[dry-run] Tidak mengirim ${link} ke Telegram.`);
        continue;
      }

      store.upsert(code, {
        status: 'valid',
        campaign: item.campaign,
        source: item.source,
        firstSeenAt,
        lastCheckedAt: checkedAt,
        lastValidAt: checkedAt,
        notifiedAt: null,
        reason: null,
        error: null,
      });
      await store.save();

      try {
        await notifier.sendValid({
          code,
          link,
          campaign: item.campaign,
          source: item.source,
          checkedAt,
        });
      } catch (error) {
        summary.notifyErrors.push({ code, error: error.message });
        logger?.error(`Gagal mengirim ${code} ke Telegram: ${error.message}`);
        continue;
      }

      item.notified = true;
      summary.notified++;
      store.upsert(code, { notifiedAt: toIso() });
      await store.save();
      continue;
    }

    if (result.status === 'invalid') {
      consecutiveErrors = 0;
      summary.invalid++;
      logger?.info(
        `Tidak valid ${code} (${result.reason ?? 'invalid'}${result.campaign ? `, campaign ${result.campaign}` : ''}).`,
      );
      if (!dryRun) {
        store.upsert(code, {
          status: 'invalid',
          campaign: result.campaign ?? null,
          source: source ?? 'manual',
          firstSeenAt,
          lastCheckedAt: checkedAt,
          notifiedAt: null,
          reason: result.reason ?? 'invalid',
          error: null,
        });
        await store.save();
      }
      continue;
    }

    consecutiveErrors++;
    summary.errors++;
    logger?.warn(`Gagal cek ${code}: ${result.status} (${result.error ?? result.reason ?? `HTTP ${result.httpStatus ?? '?'}`})`);

    if (!dryRun) {
      store.upsert(code, {
        status: result.status || 'error',
        campaign: null,
        source: source ?? 'manual',
        firstSeenAt,
        lastCheckedAt: checkedAt,
        notifiedAt: null,
        reason: result.reason ?? result.status ?? 'error',
        error: result.error ?? null,
      });
      await store.save();
    }

    if (result.status === 'blocked' || result.status === 'rate_limited') {
      summary.stopReason = result.status;
      logger?.warn(
        `Scan dihentikan: ${result.status}.${result.retryAfterMs ? ` Coba lagi setelah ${Math.ceil(result.retryAfterMs / 1000)} detik.` : ''}`,
      );
      break;
    }

    if (result.reason === 'curl_unavailable') {
      summary.stopReason = 'curl_unavailable';
      break;
    }

    if (consecutiveErrors >= 2) {
      summary.stopReason = 'consecutive_errors';
      logger?.warn('Scan dihentikan setelah 2 error berturut-turut.');
      break;
    }
  }

  summary.finishedAt = toIso();

  if (!dryRun) {
    store.setMeta('lastScan', {
      startedAt: summary.startedAt,
      finishedAt: summary.finishedAt,
      checked: summary.checked,
      valid: summary.valid,
      invalid: summary.invalid,
      errors: summary.errors,
      notified: summary.notified,
      skipped: summary.skipped,
      stopReason: summary.stopReason,
    });
    await store.save();
  }

  return summary;
}

export { defaultSleep as sleep };
