import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

export class LockBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LockBusyError';
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = proses ada tapi milik user lain; anggap masih hidup.
    return error.code === 'EPERM';
  }
}

async function isStaleLock(lockFile, info, staleMs) {
  if (Date.now() - info.mtimeMs > staleMs) return true;
  try {
    const data = JSON.parse(await readFile(lockFile, 'utf8'));
    if (Number.isInteger(data.pid) && data.pid > 0 && data.pid !== process.pid && !isProcessAlive(data.pid)) {
      return true;
    }
  } catch {
    // Lock kosong/rusak (mungkin baru dibuat): andalkan umur file.
  }
  return false;
}

/**
 * Lock file sederhana untuk mencegah dua proses scan berjalan bersamaan.
 * Lock dianggap basi jika umurnya melebihi staleMs atau PID pemiliknya sudah mati.
 */
export async function withFileLock(lockFile, fn, { staleMs = 15 * 60_000 } = {}) {
  await mkdir(path.dirname(lockFile), { recursive: true });

  let handle = null;
  for (let attempt = 0; attempt < 2 && !handle; attempt++) {
    try {
      handle = await open(lockFile, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;

      let info;
      try {
        info = await stat(lockFile);
      } catch (statError) {
        if (statError.code === 'ENOENT') continue;
        throw statError;
      }

      if (await isStaleLock(lockFile, info, staleMs)) {
        await unlink(lockFile).catch(() => {});
        continue;
      }
      throw new LockBusyError(`Scan lain sedang berjalan (lock: ${lockFile}). Coba lagi nanti.`);
    }
  }

  if (!handle) {
    throw new LockBusyError(`Scan lain sedang berjalan (lock: ${lockFile}). Coba lagi nanti.`);
  }

  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await unlink(lockFile).catch(() => {});
  }
}
