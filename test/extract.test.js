import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractCodes,
  isValidCode,
  parseCandidate,
  referralLink,
} from '../src/extract.js';

test('extractCodes: path relatif tidak diambil dari halaman umum (rawan false positive)', () => {
  const text = `
    Lihat https://claude.ai/referral/1_p8te87aA
    dan https://claude.ai/refferal/JHSFtvi3jA?utm_source=share
    serta claude.ai/referral/18tu0-9FlA.
    Markdown: [link](https://www.claude.ai/referral/Markdown_1)
    Relative: <a href="/referral/Relative_1">x</a>
    Query: https://evil.example/?next=/referral/Relative_2
  `;
  assert.deepEqual(extractCodes(text), ['1_p8te87aA', 'JHSFtvi3jA', '18tu0-9FlA', 'Markdown_1']);
});

test('extractCodes: escaped, entity, URL-encoded, dan duplikat', () => {
  const text = String.raw`
    JSON: "https:\/\/claude.ai\/referral\/Escaped_1" "https:\u002F\u002Fclaude.ai\u002Freferral\u002FEscaped_2"
    HTML: https://claude.ai&#x2F;referral&#x2F;Entity_1
    Encoded: https%3A%2F%2Fclaude.ai%2Freferral%2FEncoded_1
    Duplikat: https://claude.ai/referral/Escaped_1
  `;
  const codes = extractCodes(text);
  for (const expected of ['Escaped_1', 'Escaped_2', 'Entity_1', 'Encoded_1']) {
    assert.ok(codes.includes(expected), `harus menemukan ${expected}; dapat: ${codes}`);
  }
  assert.equal(codes.filter((code) => code === 'Escaped_1').length, 1);
});

test('extractCodes: domain palsu dan path API tidak dianggap kandidat', () => {
  const text = `
    https://notclaude.ai/referral/Palsu_1
    https://claude.ai.evil.example/referral/Palsu_2
    https://evil.example/?next=/referral/Palsu_3
    https://claude.ai/api/referral/code/Palsu_4
    /api/referral/code/Palsu_5
    /api/referral/tawny_finch
    /api/organizations/abc/referral/tawny_finch
    https://claude.ai/referral/ab
    referral/Palsu_6
  `;
  assert.deepEqual(extractCodes(text), []);
});

test('extractCodes: menerima kode di dalam query string yang di-URL-encode', () => {
  const text = 'https://example.com/redirect?u=https%3A%2F%2Fclaude.ai%2Freferral%2FQuery_Code1%3Futm%3Dx';
  assert.deepEqual(extractCodes(text), ['Query_Code1']);
});

test('parseCandidate: kode polos, link, dan input tidak valid', () => {
  assert.equal(parseCandidate('  ABC_def-123  '), 'ABC_def-123');
  assert.equal(parseCandidate('https://claude.ai/referral/18tu0-9FlA?x=1'), '18tu0-9FlA');
  assert.equal(parseCandidate('https://claude.ai/refferal/JHSFtvi3jA'), 'JHSFtvi3jA');
  assert.equal(parseCandidate('/referral/Relative_1'), 'Relative_1');
  assert.equal(parseCandidate('bukan kode!'), null);
  assert.equal(parseCandidate(''), null);
  assert.equal(parseCandidate(null), null);
  assert.equal(parseCandidate('a'.repeat(129)), null);
  assert.equal(parseCandidate('https://claude.ai/referral/'), null);
});

test('referralLink dan isValidCode', () => {
  assert.equal(referralLink('18tu0-9FlA'), 'https://claude.ai/referral/18tu0-9FlA');
  assert.equal(isValidCode('ab'), true);
  assert.equal(isValidCode('a b'), false);
  assert.equal(isValidCode(''), false);
  assert.throws(() => referralLink('tidak valid'), /tidak valid/i);
});
