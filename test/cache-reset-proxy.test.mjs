import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from '../src/server.mjs';
import { resolveCacheReset } from '../src/proxy.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(resolve);
  });
}

function request(options, body) {
  const bodyBuf = body === undefined || body === null
    ? null
    : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const headers = {
    ...(options.headers ?? {}),
    connection: 'close',
    ...(bodyBuf ? { 'content-length': String(bodyBuf.length) } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ ...options, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

describe('resolveCacheReset', () => {
  it('absent → false', () => assert.equal(resolveCacheReset(undefined), false));
  it('"false" → false', () => assert.equal(resolveCacheReset('false'), false));
  it('"true" → true', () => assert.equal(resolveCacheReset('true'), true));
  it('"1" → true', () => assert.equal(resolveCacheReset('1'), true));
});

function repeatedLine(label, n) {
  return Array.from({ length: n }, () => `${label}: repeated content for dedup and cache-reset testing`).join('\n');
}

function makeLongConversation(totalMessages) {
  return Array.from({ length: totalMessages }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: [{ type: 'text', text: repeatedLine(`turn-${i}`, 25) }],
  }));
}

describe('cache reset disabled (default) — matches today\'s frozen-prefix behavior', () => {
  let upstreamPort, upstreamServer, proxyPort, proxyServer, receivedBody;

  before(async () => {
    upstreamServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        receivedBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"msg_1"}');
      });
    });
    upstreamPort = await listen(upstreamServer);
    proxyServer = createServer({ upstream: `http://127.0.0.1:${upstreamPort}`, compressProxy: true, cacheReset: false });
    proxyPort = await listen(proxyServer);
  });

  after(async () => { await close(proxyServer); await close(upstreamServer); });

  it('a long conversation with a rolling last-message marker is forwarded unchanged (no reset)', async () => {
    const messages = makeLongConversation(30);
    messages[messages.length - 1].content[0].cache_control = { type: 'ephemeral' };
    const inputBody = JSON.stringify({ model: 'claude-3-5-sonnet-20241022', messages });

    await request({ host: '127.0.0.1', port: proxyPort, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } }, inputBody);

    const received = JSON.parse(receivedBody);
    assert.deepStrictEqual(received.messages, messages, 'frozen-prefix guard still applies; nothing is compressed');
  });
});

describe('cache reset enabled — reanchors a compressed prefix once the epoch is reached', () => {
  let upstreamPort, upstreamServer, proxyPort, proxyServer, receivedBody;

  before(async () => {
    upstreamServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        receivedBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"msg_1"}');
      });
    });
    upstreamPort = await listen(upstreamServer);
    proxyServer = createServer({ upstream: `http://127.0.0.1:${upstreamPort}`, compressProxy: true, cacheReset: true });
    proxyPort = await listen(proxyServer);
  });

  after(async () => { await close(proxyServer); await close(upstreamServer); });

  it('a 30-message conversation with a rolling last-message marker gets re-anchored and compressed', async () => {
    const messages = makeLongConversation(30);
    messages[messages.length - 1].content[0].cache_control = { type: 'ephemeral' };
    const inputBody = JSON.stringify({ model: 'claude-3-5-sonnet-20241022', messages });

    await request({ host: '127.0.0.1', port: proxyPort, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } }, inputBody);

    const received = JSON.parse(receivedBody);
    assert.notDeepStrictEqual(received.messages, messages, 'the reset path must have rewritten the request');
    const asJson = JSON.stringify(received.messages);
    const markerCount = (asJson.match(/"cache_control"/g) ?? []).length;
    assert.equal(markerCount, 2, 'exactly one prefix anchor + one live-zone anchor, client\'s own marker replaced');
  });

  it('a short conversation (below the epoch floor) is left alone even with the flag on', async () => {
    const messages = makeLongConversation(5);
    messages[messages.length - 1].content[0].cache_control = { type: 'ephemeral' };
    const inputBody = JSON.stringify({ model: 'claude-3-5-sonnet-20241022', messages });

    await request({ host: '127.0.0.1', port: proxyPort, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } }, inputBody);

    const received = JSON.parse(receivedBody);
    assert.deepStrictEqual(received.messages, messages, 'too short to reach the first epoch — falls back to normal frozen-prefix path');
  });
});
