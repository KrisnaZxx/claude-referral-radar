import test from 'node:test';
import assert from 'node:assert/strict';

import { MIN_SCRAPED_CODE_LENGTH, extractDirectoryCodes, scrapeSources } from '../src/scraper.js';
import { createNullLogger } from '../src/logger.js';

test('scrapeSources: ekstrak kode dari halaman, buang snippet terpotong, dedupe, dan catat error', async () => {
  const body = `
    Lihat https://claude.ai/referral/FullCode_1 dan claude.ai/referral/Trunc
    Juga https://claude.ai/refferal/FullCode_2?utm_source=x
    Duplikat https://claude.ai/referral/FullCode_1
    Domain palsu https://notclaude.ai/referral/Palsu_Sekali1
    <a href="/referral/Relatif123">relatif</a>
  `;
  const requested = [];
  const httpRequest = async (options) => {
    requested.push(options);
    if (options.url === 'https://ok.example/page') {
      return { ok: true, status: 200, headers: new Headers(), body };
    }
    if (options.url === 'https://missing.example/page') {
      return { ok: false, status: 404, headers: new Headers(), body: 'not found' };
    }
    throw new Error('timeout');
  };

  const result = await scrapeSources({
    sources: [
      'https://ok.example/page',
      'https://missing.example/page',
      'https://error.example/page',
    ],
    httpRequest,
    curlBin: '/path/curl',
    userAgent: 'UA-Tes',
    timeoutMs: 1234,
    maxBytes: 4321,
    logger: createNullLogger(),
  });

  assert.equal(MIN_SCRAPED_CODE_LENGTH, 8);
  assert.deepEqual(result.candidates, [
    { code: 'FullCode_1', source: 'https://ok.example/page' },
    { code: 'FullCode_2', source: 'https://ok.example/page' },
  ]);
  assert.equal(result.errors.length, 2);
  assert.deepEqual(result.errors[0], { source: 'https://missing.example/page', error: 'HTTP 404' });
  assert.equal(result.errors[1].source, 'https://error.example/page');
  assert.match(result.errors[1].error, /timeout/);

  assert.equal(requested[0].curlBin, '/path/curl');
  assert.equal(requested[0].headers['user-agent'], 'UA-Tes');
  assert.equal(requested[0].timeoutMs, 1234);
  assert.equal(requested[0].maxBytes, 4321);
});

test('scrapeSources: direktori guest pass hanya mengambil baris live dan unverified terbaru', async () => {
  const directoryUrl = 'https://claudecoworkcourse.com/claude-guest-passes';
  const body = `
    <table><tbody>
      <tr class="gpx-row gpx-row--live"><td>https://claude.ai/referral/LiveCode01?s=claude_ai</td><td>Live</td><td>10m ago</td></tr>
      <tr class="gpx-row gpx-row--unverified"><td>https://claude.ai/referral/RecentUnv01</td><td>Unverified</td><td>42m ago</td></tr>
      <tr class="gpx-row gpx-row--unverified"><td>https://claude.ai/referral/OldUnver01</td><td>Unverified</td><td>3d ago</td></tr>
      <tr class="gpx-row gpx-row--retired" hidden><td>https://claude.ai/referral/RetiredCod1</td><td>Retired</td><td>6h ago</td></tr>
    </tbody></table>
    <script>window.__codes = ["https://claude.ai/referral/Embedded01"];</script>
  `;

  assert.deepEqual(extractDirectoryCodes(body), ['LiveCode01', 'RecentUnv01']);

  const result = await scrapeSources({
    sources: [directoryUrl],
    httpRequest: async () => ({ ok: true, status: 200, headers: new Headers(), body }),
    logger: createNullLogger(),
  });
  assert.deepEqual(result.candidates, [
    { code: 'LiveCode01', source: directoryUrl },
    { code: 'RecentUnv01', source: directoryUrl },
  ]);
  assert.deepEqual(result.errors, []);
});
