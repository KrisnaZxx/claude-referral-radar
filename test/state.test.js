import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { StateStore, isEligible } from '../src/state.js';
import { LockBusyError, withFileLock } from '../src/lock.js';

const MIN = 60_000;

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'referral-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('isEligible: aturan valid, invalid, error, dan recheck', () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const options = { recheckAfterMs: 360 * MIN, errorRecheckMs: 15 * MIN };

  assert.equal(isEligible(null, now, options), true);
  assert.equal(isEligible({ status: 'valid', notifiedAt: '2026-01-01T00:00:00Z' }, now, options), false);
  assert.equal(isEligible({ status: 'valid', notifiedAt: null }, now, options), true);

  const oneMinuteAgo = new Date(now - MIN).toISOString();
  const tenMinutesAgo = new Date(now - 10 * MIN).toISOString();
  const twentyMinutesAgo = new Date(now - 20 * MIN).toISOString();
  const sevenHoursAgo = new Date(now - 7 * 60 * MIN).toISOString();

  assert.equal(isEligible({ status: 'invalid', lastCheckedAt: tenMinutesAgo }, now, options), false);
  assert.equal(isEligible({ status: 'invalid', lastCheckedAt: sevenHoursAgo }, now, options), true);
  assert.equal(isEligible({ status: 'invalid', lastCheckedAt: tenMinutesAgo }, now, { ...options, recheckAfterMs: 5 * MIN }), true);

  assert.equal(isEligible({ status: 'error', lastCheckedAt: oneMinuteAgo }, now, options), false);
  assert.equal(isEligible({ status: 'blocked', lastCheckedAt: twentyMinutesAgo }, now, options), true);
});

test('StateStore: load/save roundtrip, upsert, dan stats', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'nested', 'state.json');
    const store = new StateStore(file);

    await store.load();
    assert.deepEqual(store.stats(), {
      total: 0,
      valid: 0,
      validNotified: 0,
      validPending: 0,
      invalid: 0,
      errors: 0,
      lastScan: null,
    });

    store.upsert('A', { status: 'valid', notifiedAt: '2026-01-01T00:00:00Z', firstSeenAt: '2026-01-01T00:00:00Z' });
    store.upsert('B', { status: 'valid', notifiedAt: null });
    store.upsert('C', { status: 'invalid' });
    store.upsert('D', { status: 'error' });
    store.setMeta('lastScan', { checked: 4 });
    await store.save();

    const raw = await readFile(file, 'utf8');
    assert.match(raw, /"version": 1/);

    const reloaded = new StateStore(file);
    await reloaded.load();
    assert.equal(reloaded.get('A').status, 'valid');
    assert.equal(reloaded.get('B').notifiedAt, null);
    const stats = reloaded.stats();
    assert.equal(stats.total, 4);
    assert.equal(stats.valid, 2);
    assert.equal(stats.validNotified, 1);
    assert.equal(stats.validPending, 1);
    assert.equal(stats.invalid, 1);
    assert.equal(stats.errors, 1);
    assert.deepEqual(stats.lastScan, { checked: 4 });
  });
});

test('StateStore: file state rusak dibackup dan state baru dibuat', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'state.json');
    await writeFile(file, '{ rusak', 'utf8');
    const store = new StateStore(file);
    await store.load();
    assert.deepEqual(store.stats().total, 0);
  });
});

test('withFileLock: lock busy ditolak, lock dilepas setelah selesai atau error', async () => {
  await withTempDir(async (dir) => {
    const lockFile = path.join(dir, 'scan.lock');
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    const first = withFileLock(lockFile, async () => {
      await gate;
      return 'ok';
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(() => withFileLock(lockFile, async () => 'kedua'), LockBusyError);

    release();
    assert.equal(await first, 'ok');

    await assert.rejects(
      () =>
        withFileLock(lockFile, async () => {
          throw new Error('gagal di dalam');
        }),
      /gagal di dalam/,
    );
    assert.equal(await withFileLock(lockFile, async () => 'setelah-error'), 'setelah-error');
  });
});

test('withFileLock: lock basi karena umur dapat diambil alih', async () => {
  await withTempDir(async (dir) => {
    const lockFile = path.join(dir, 'scan.lock');
    await writeFile(lockFile, JSON.stringify({ pid: process.pid }), 'utf8');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(lockFile, old, old);
    assert.equal(await withFileLock(lockFile, async () => 'diambil', { staleMs: 60_000 }), 'diambil');
  });
});
