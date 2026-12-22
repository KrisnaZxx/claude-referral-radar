import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const STATUS_MARKER = '\n__REFERRAL_BOT_HTTP_STATUS__:';

export class HttpError extends Error {
  constructor(message, { code = null, status = 0, stderr = '' } = {}) {
    super(message);
    this.name = 'HttpError';
    this.code = code;
    this.status = status;
    this.stderr = stderr;
  }
}

function parseLastHeaderBlock(rawHeaders) {
  const headers = new Headers();
  const blocks = String(rawHeaders).split(/\r?\n\r?\n/);
  let last = null;
  for (const block of blocks) {
    if (/^HTTP\/[\d.]+\s+\d{3}/i.test(block.trimStart())) last = block.trim();
  }
  if (!last) return headers;

  const lines = last.split(/\r?\n/);
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    try {
      headers.append(name, value);
    } catch {
      // Header tidak valid dari server; abaikan.
    }
  }
  return headers;
}

/**
 * HTTP request memakai binary curl. curl dipakai (alih-alih fetch bawaan Node)
 * karena endpoint claude.ai berada di balik Cloudflare dan menolak TLS
 * fingerprint fetch bawaan Node.
 *
 * @returns {Promise<{ok: boolean, status: number, headers: Headers, body: string}>}
 */
export async function httpRequest({
  url,
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 20000,
  maxBytes = 5 * 1024 * 1024,
  maxRedirects = 5,
  curlBin = 'curl',
}) {
  if (method !== 'GET' && method !== 'POST') {
    throw new HttpError(`Method HTTP tidak didukung: ${method}`, { code: 'BAD_METHOD' });
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'referral-bot-'));
  const headerFile = path.join(tmpDir, 'headers.txt');

  try {
    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const args = [
      '-sS',
      '-L',
      '--compressed',
      // Windows curl (Schannel) gagal jika server revokasi sertifikat tidak terjangkau.
      ...(process.platform === 'win32' ? ['--ssl-no-revoke'] : []),
      '--max-redirs',
      String(maxRedirects),
      '--max-time',
      timeoutMs.toFixed(3),
      '--connect-timeout',
      String(Math.min(15, timeoutSec)),
      '-D',
      headerFile,
      '-w',
      `${STATUS_MARKER}%{http_code}`,
    ];

    for (const [name, value] of Object.entries(headers)) {
      if (value == null) continue;
      args.push('-H', `${name}: ${value}`);
    }

    if (body != null) {
      args.push('--data-binary', '@-');
    } else if (method !== 'GET') {
      args.push('-X', method);
    }

    // --url mencegah URL yang diawali '-' dianggap sebagai opsi curl.
    args.push('--url', url);

    const { exitCode, signal, stdout, stderr, exceeded } = await new Promise((resolve, reject) => {
      const child = spawn(curlBin, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = [];
      let size = 0;
      let stderrText = '';
      let exceededLimit = false;
      let settled = false;

      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        reject(
          new HttpError(
            `Tidak bisa menjalankan "${curlBin}" (${error.message}). Pastikan curl tersedia di PATH atau atur CURL_BIN.`,
            { code: error.code ?? 'ENOENT' },
          ),
        );
      });

      child.stdout.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          exceededLimit = true;
          child.kill();
          return;
        }
        chunks.push(chunk);
      });

      child.stderr.on('data', (chunk) => {
        if (stderrText.length < 8192) stderrText += chunk.toString('utf8');
      });

      child.on('close', (code, closeSignal) => {
        if (settled) return;
        settled = true;
        resolve({
          exitCode: code,
          signal: closeSignal,
          stdout: Buffer.concat(chunks).toString('utf8'),
          stderr: stderrText.trim(),
          exceeded: exceededLimit,
        });
      });

      child.stdin.on('error', () => {});
      if (body != null) child.stdin.end(body);
      else child.stdin.end();
    });

    if (exceeded) {
      throw new HttpError(`Respons melebihi batas ${maxBytes} byte.`, { code: 'MAX_BYTES' });
    }

    const markerAt = stdout.lastIndexOf(STATUS_MARKER);
    if (markerAt === -1) {
      const detail = stderr || (exitCode === 0 ? 'respons tidak lengkap' : `exit code ${exitCode}`);
      throw new HttpError(`Request curl gagal: ${detail}`, {
        code: exitCode === 0 ? 'BAD_CURL_OUTPUT' : 'CURL_FAILED',
        stderr,
      });
    }

    const status = Number(stdout.slice(markerAt + STATUS_MARKER.length).trim());
    const responseBody = stdout.slice(0, markerAt);

    if (exitCode !== 0) {
      const suffix = signal ? `, signal ${signal}` : '';
      throw new HttpError(
        `Request curl gagal (exit ${exitCode}${suffix}, HTTP ${status || '?'}): ${stderr || 'tanpa pesan'}`,
        { code: exitCode ?? 'CURL_FAILED', status: Number.isInteger(status) ? status : 0, stderr },
      );
    }

    if (!Number.isInteger(status) || status < 100) {
      throw new HttpError('Status HTTP tidak bisa dibaca dari respons curl.', { code: 'BAD_STATUS', stderr });
    }

    let rawHeaders = '';
    try {
      rawHeaders = await readFile(headerFile, 'utf8');
    } catch {
      // Header hanya dipakai untuk Retry-After; boleh kosong.
    }

    return {
      ok: status >= 200 && status < 300,
      status,
      headers: parseLastHeaderBlock(rawHeaders),
      body: responseBody,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
