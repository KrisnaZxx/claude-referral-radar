import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error', 'silent']);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function parseBool(raw, name, fallback = false) {
  if (raw == null || String(raw).trim() === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'y'].includes(value)) return true;
  if (['0', 'false', 'no', 'off', 'n'].includes(value)) return false;
  throw new ConfigError(`${name} harus berupa boolean (true/false).`);
}

function parseIntEnv(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  const value = Number(String(raw).trim());
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} harus bilangan bulat antara ${min} dan ${max}.`);
  }
  return value;
}

function resolvePath(rootDir, value, fallback) {
  const candidate = value && String(value).trim() !== '' ? String(value).trim() : fallback;
  return path.isAbsolute(candidate) ? candidate : path.resolve(rootDir, candidate);
}

/**
 * Memuat file .env tanpa dependency eksternal. Variabel yang sudah ada di
 * process.env tidak ditimpa.
 */
export function loadDotEnv(file = path.join(PROJECT_ROOT, '.env')) {
  let content;
  try {
    content = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;

    let key = line.slice(0, eq).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) {
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      const commentAt = value.indexOf(' #');
      if (commentAt >= 0) value = value.slice(0, commentAt).trim();
    }

    if (!(key in process.env)) process.env[key] = value;
  }
  return true;
}

export function loadConfig(env = process.env, { rootDir = PROJECT_ROOT } = {}) {
  const dataDir = resolvePath(rootDir, env.DATA_DIR, 'data');

  const chatIds = String(env.TELEGRAM_CHAT_ID ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const logLevel = String(env.LOG_LEVEL ?? 'info').trim().toLowerCase();
  if (!LOG_LEVELS.has(logLevel)) {
    throw new ConfigError('LOG_LEVEL harus salah satu dari: debug, info, warn, error, silent.');
  }

  const httpTimeoutMs = parseIntEnv(env, 'HTTP_TIMEOUT_MS', 20000, { min: 1000, max: 120000 });
  const recheckAfterMinutes = parseIntEnv(env, 'RECHECK_AFTER_MINUTES', 360, { min: 1, max: 525600 });
  const errorRecheckMinutes = parseIntEnv(env, 'ERROR_RECHECK_MINUTES', 15, { min: 1, max: 525600 });
  const intervalMinutes = parseIntEnv(env, 'SCAN_INTERVAL_MINUTES', 30, { min: 1, max: 10080 });
  const lockStaleMinutes = parseIntEnv(env, 'LOCK_STALE_MINUTES', 15, { min: 1, max: 1440 });

  return {
    rootDir,
    dataDir,
    codesFile: resolvePath(rootDir, env.CODES_FILE, path.join(dataDir, 'codes.txt')),
    sourcesFile: resolvePath(rootDir, env.SOURCES_FILE, path.join(dataDir, 'sources.txt')),
    stateFile: resolvePath(rootDir, env.STATE_FILE, path.join(dataDir, 'state.json')),
    logLevel,
    telegram: {
      token: String(env.TELEGRAM_BOT_TOKEN ?? '').trim(),
      chatIds,
    },
    http: {
      timeoutMs: httpTimeoutMs,
      sourceTimeoutMs: parseIntEnv(env, 'SOURCE_TIMEOUT_MS', Math.max(httpTimeoutMs, 25000), {
        min: 1000,
        max: 180000,
      }),
      maxSourceBytes: parseIntEnv(env, 'MAX_SOURCE_BYTES', 5 * 1024 * 1024, {
        min: 1024,
        max: 50 * 1024 * 1024,
      }),
      curlBin: String(env.CURL_BIN ?? 'curl').trim() || 'curl',
      userAgent: String(env.USER_AGENT ?? '').trim() || DEFAULT_USER_AGENT,
      readerFallback: parseBool(env.READER_FALLBACK, 'READER_FALLBACK', true),
      readerFallbackBase:
        String(env.READER_FALLBACK_BASE ?? '').trim() || 'https://r.jina.ai/',
    },
    scan: {
      minCheckIntervalMs: parseIntEnv(env, 'MIN_CHECK_INTERVAL_MS', 3000, { min: 0, max: 600000 }),
      maxChecksPerRun: parseIntEnv(env, 'MAX_CHECKS_PER_RUN', 100, { min: 1, max: 1000 }),
      recheckAfterMs: recheckAfterMinutes * 60_000,
      errorRecheckMs: errorRecheckMinutes * 60_000,
      intervalMs: intervalMinutes * 60_000,
      lockStaleMs: lockStaleMinutes * 60_000,
      dryRun: parseBool(env.DRY_RUN, 'DRY_RUN'),
      botAutoScan: parseBool(env.BOT_AUTO_SCAN, 'BOT_AUTO_SCAN', true),
      botAutoScanInitialMs:
        parseIntEnv(env, 'BOT_AUTO_SCAN_INITIAL_SECONDS', 10, { min: 0, max: 3600 }) * 1000,
    },
  };
}

export function assertTelegramConfigured(config) {
  if (!config.telegram.token) {
    throw new ConfigError(
      'TELEGRAM_BOT_TOKEN belum diisi. Salin .env.example menjadi .env lalu isi token dari @BotFather (atau jalankan dengan --dry-run).',
    );
  }
  if (config.telegram.chatIds.length === 0) {
    throw new ConfigError(
      'TELEGRAM_CHAT_ID belum diisi. Isi dengan chat ID tujuan notifikasi (atau jalankan dengan --dry-run).',
    );
  }
}
