import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { HttpError, httpRequest } from '../src/http.js';

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('httpRequest: GET, redirect, header respons, dan 404', async () => {
  await withServer(
    (req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/ok' });
        res.end();
        return;
      }
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json', 'retry-after': '7' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('tidak ada');
    },
    async (baseUrl) => {
      const response = await httpRequest({ url: `${baseUrl}/redirect`, timeoutMs: 5000 });
      assert.equal(response.ok, true);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('retry-after'), '7');
      assert.deepEqual(JSON.parse(response.body), { ok: true });

      const missing = await httpRequest({ url: `${baseUrl}/tidak-ada`, timeoutMs: 5000 });
      assert.equal(missing.ok, false);
      assert.equal(missing.status, 404);
      assert.equal(missing.body, 'tidak ada');
    },
  );
});

test('httpRequest: POST body dan header diteruskan ke server', async () => {
  await withServer(
    (req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            method: req.method,
            body,
            contentType: req.headers['content-type'],
            custom: req.headers['x-custom'],
            userAgent: req.headers['user-agent'],
          }),
        );
      });
    },
    async (baseUrl) => {
      const payload = JSON.stringify({ chat_id: '1', text: 'halo' });
      const response = await httpRequest({
        url: `${baseUrl}/echo`,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-custom': 'ya', 'user-agent': 'TesBot/1.0' },
        body: payload,
        timeoutMs: 5000,
      });
      const echoed = JSON.parse(response.body);
      assert.equal(echoed.method, 'POST');
      assert.equal(echoed.body, payload);
      assert.equal(echoed.contentType, 'application/json');
      assert.equal(echoed.custom, 'ya');
      assert.equal(echoed.userAgent, 'TesBot/1.0');
    },
  );
});

test('httpRequest: batas ukuran respons dan curl yang tidak ada', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(5000));
    },
    async (baseUrl) => {
      await assert.rejects(
        () => httpRequest({ url: baseUrl, maxBytes: 1000, timeoutMs: 5000 }),
        (error) => error instanceof HttpError && error.code === 'MAX_BYTES',
      );
      await assert.rejects(
        () => httpRequest({ url: baseUrl, curlBin: 'curl-yang-tidak-ada-xyz', timeoutMs: 5000 }),
        (error) => error instanceof HttpError && ['ENOENT', 'EACCES'].includes(error.code),
      );
    },
  );
});
