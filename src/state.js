import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function createEmptyState() {
  return { version: 1, codes: {}, meta: {} };
}

/**
 * Menentukan apakah sebuah kode perlu dicek lagi.
 * - valid + sudah dikirim  -> tidak pernah dicek/dikirim ulang
 * - valid + belum dikirim  -> boleh dicek/dikirim ulang
 * - invalid                -> dicek ulang setelah recheckAfterMs
 * - error/blocked/ratelimit -> dicoba lagi setelah errorRecheckMs
 */
export function isEligible(entry, nowMs, { recheckAfterMs, errorRecheckMs }) {
  if (!entry) return true;
  if (entry.status === 'valid' && entry.notifiedAt) return false;
  if (entry.status === 'valid') return true;

  const lastChecked = Date.parse(entry.lastCheckedAt ?? entry.firstSeenAt ?? '');
  if (!Number.isFinite(lastChecked)) return true;

  const age = nowMs - lastChecked;
  if (entry.status === 'invalid') return age >= recheckAfterMs;
  return age >= errorRecheckMs;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class StateStore {
  constructor(filePath, { logger } = {}) {
    this.filePath = filePath;
    this.logger = logger;
    this.state = createEmptyState();
  }

  async load() {
    let raw;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.state = createEmptyState();
        return this.state;
      }
      throw error;
    }

    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) throw new Error('state bukan objek JSON');
      this.state = {
        version: 1,
        codes: isPlainObject(parsed.codes) ? parsed.codes : {},
        meta: isPlainObject(parsed.meta) ? parsed.meta : {},
      };
    } catch (error) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        await rename(this.filePath, backup);
      } catch {
        // Biarkan; state baru tetap dibuat di memori.
      }
      this.logger?.warn(`State rusak (${error.message}); dipindahkan ke ${backup} dan state baru dibuat.`);
      this.state = createEmptyState();
    }

    return this.state;
  }

  get(code) {
    return this.state.codes[code] ?? null;
  }

  upsert(code, patch) {
    const previous = this.get(code);
    const next = { ...(previous ?? {}), ...patch };
    this.state.codes[code] = next;
    return next;
  }

  setMeta(key, value) {
    this.state.meta[key] = value;
  }

  stats() {
    const result = {
      total: 0,
      valid: 0,
      validNotified: 0,
      validPending: 0,
      invalid: 0,
      errors: 0,
      lastScan: this.state.meta.lastScan ?? null,
    };

    for (const entry of Object.values(this.state.codes)) {
      result.total++;
      if (entry?.status === 'valid') {
        result.valid++;
        if (entry.notifiedAt) result.validNotified++;
        else result.validPending++;
      } else if (entry?.status === 'invalid') {
        result.invalid++;
      } else {
        result.errors++;
      }
    }
    return result;
  }

  async save() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tempFile = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tempFile, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      await rename(tempFile, this.filePath);
    } catch (error) {
      await unlink(tempFile).catch(() => {});
      throw error;
    }
  }
}
