import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import tar from 'tar-stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppDatabase } from '../db/index.js';
import { CircuitBreakerManager } from '../resolver/circuit-breaker.js';
import { assertTofuPinning, unpackAlixArchive } from '../sources/alix-unpacker.js';
import { SourceHost } from '../sources/host.js';

async function buildTar(entries: Record<string, Buffer | string>): Promise<Buffer> {
  const pack = tar.pack();
  for (const [name, content] of Object.entries(entries)) {
    pack.entry({ name }, typeof content === 'string' ? Buffer.from(content, 'utf8') : content);
  }
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const c of pack) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

async function buildSignedAlix(
  manifest: Record<string, unknown>,
  code: string,
  keyPair?: { publicKey: string; privateKey: string }
): Promise<Buffer> {
  const innerTar = await buildTar({
    'manifest.json': JSON.stringify(manifest),
    [String(manifest.main)]: code,
  });
  const extTgz = zlib.gzipSync(innerTar);
  const outerEntries: Record<string, Buffer> = { 'ext.tgz': extTgz };
  if (keyPair) {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(extTgz);
    signer.end();
    const signature = signer.sign(keyPair.privateKey).toString('base64');
    outerEntries.sig = Buffer.from(JSON.stringify({ publicKey: keyPair.publicKey, signature }));
  }
  return buildTar(outerEntries);
}

describe('Node 26 --permission Child Isolation, LX Runtime, and .alix TOFU Runtime', () => {
  let mockHttp: http.Server;
  let mockPort = 0;

  beforeAll(async () => {
    mockHttp = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'https://cdn.example.com/final.mp3' });
        res.end();
        return;
      }
      if (req.url === '/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ url: 'https://cdn.example.com/song320.mp3' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockHttp.listen(0, '127.0.0.1', resolve));
    mockPort = (mockHttp.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockHttp.close(() => resolve()));
  });

  it('blocks direct fetch inside --permission child and enforces SSRF + redirect:manual on lx.request', async () => {
    const db = new AppDatabase(':memory:');
    let allowPrivate = false;
    const host = new SourceHost(db, new CircuitBreakerManager(), () => 10, () => allowPrivate);

    const script = `/*
 * @name MockLX
 * @version 1.0.0
 * @author tester
 * @description Tests permission isolation, redirect:manual, crypto/zlib utils
 */
const { EVENT_NAMES, on, send, request, utils } = globalThis.lx;

on(EVENT_NAMES.request, async ({ source, action, info }) => {
  if (info.musicInfo.songmid === 'direct-fetch') {
    // Must fail with ERR_ACCESS_DENIED because child has NO --allow-net
    await fetch('http://127.0.0.1:${mockPort}/json');
    return 'https://should-not-succeed.example/a.mp3';
  }
  if (info.musicInfo.songmid === 'redirect-test') {
    return await new Promise((resolve, reject) => {
      request('http://127.0.0.1:${mockPort}/redirect', { method: 'get' }, (err, resp) => {
        if (err) return reject(err);
        if (resp.statusCode === 302 && resp.headers.location) return resolve(resp.headers.location);
        reject(new Error('expected 302 manual redirect, got ' + resp.statusCode));
      });
    });
  }
  if (info.musicInfo.songmid === 'json-test') {
    const md5 = utils.crypto.md5('hello');
    const def = await utils.zlib.deflate(Buffer.from('ok'));
    const inf = await utils.zlib.inflate(def);
    if (md5.length !== 32 || inf.toString() !== 'ok') throw new Error('utils failed');
    return await new Promise((resolve, reject) => {
      request('http://127.0.0.1:${mockPort}/json', { method: 'get' }, (err, resp, body) => {
        if (err) return reject(err);
        resolve(body.url);
      });
    });
  }
  if (info.musicInfo.songmid === 'bad-url') {
    return 'javascript:alert(1)';
  }
  return 'https://cdn.example.com/default.mp3';
});

send(EVENT_NAMES.updateAlert, { log: 'new version available', updateUrl: 'https://example.com/v2.js' });
send(EVENT_NAMES.inited, {
  sources: {
    kw: { type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] }
  }
});
`;

    try {
      const summary = await host.importLxSource({ script });
      expect(summary.health).toBe('healthy');
      expect(summary.declaredSources.kw?.qualitys).toEqual(['128k', '320k']);
      expect(summary.updateAlert?.log).toBe('new version available');

      const mkTrack = (songmid: string) => ({
        id: songmid,
        platform: 'kw',
        title: 'Test',
        artist: 'Tester',
        qualities: ['320k' as const],
        rawMeta: { songmid },
      });

      // 1. Direct fetch inside child is blocked (either ReferenceError or ERR_ACCESS_DENIED)
      await expect(
        host.resolveMusicUrl(summary.id, mkTrack('direct-fetch'), '320k', 3000)
      ).rejects.toThrow();

      // 2. SSRF blocks 127.0.0.1 when allowPrivateNetwork=false
      await expect(
        host.resolveMusicUrl(summary.id, mkTrack('json-test'), '320k', 3000)
      ).rejects.toThrow(/blocked/i);

      // 3. When allowPrivateNetwork=true, IPC request bridge works with redirect:manual & JSON auto-parse
      allowPrivate = true;
      const redir = await host.resolveMusicUrl(summary.id, mkTrack('redirect-test'), '320k', 3000);
      expect(redir.url).toBe('https://cdn.example.com/final.mp3');

      const jsonRes = await host.resolveMusicUrl(summary.id, mkTrack('json-test'), '320k', 3000);
      expect(jsonRes.url).toBe('https://cdn.example.com/song320.mp3');

      // 4. Invalid musicUrl scheme rejected
      await expect(
        host.resolveMusicUrl(summary.id, mkTrack('bad-url'), '320k', 3000)
      ).rejects.toThrow(/Invalid musicUrl/i);
    } finally {
      await host.stopAll();
      db.close();
    }
  });

  it('unpacks signed .alix, enforces TOFU key pinning & path traversal protection, and executes musicSearch/musicUrl', async () => {
    const kp1 = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const kp2 = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    // Reject path traversal
    const evilTar = await buildTar({ '../escape.js': 'evil' });
    await expect(unpackAlixArchive(evilTar)).rejects.toThrow(/Path traversal/i);

    const manifest = {
      id: 'demo.ext',
      name: 'Demo Alix Ext',
      version: '1.0.0',
      main: 'index.js',
      grant: ['internet'],
      contributes: {
        resource: [{ id: 'demo', name: 'Demo', resource: ['musicSearch', 'musicUrl'] }],
      },
    };
    const code = `
      const { registerResourceAction, storage } = require('any-listen');
      registerResourceAction({
        async musicSearch({ name }) {
          await storage.set('last_q', name);
          return {
            list: [{ id: 'd1', name: name + ' Song', singer: 'Demo Artist', interval: '03:30', meta: { qualitys: { '320k': {} } } }],
            total: 1, page: 1, limit: 10
          };
        },
        async musicUrl({ quality }) {
          const saved = await storage.get('last_q');
          return { url: 'https://cdn.example.com/' + encodeURIComponent(saved || 'x') + '.mp3', quality };
        }
      });
    `;

    const pkg1 = await buildSignedAlix(manifest, code, kp1);
    const pkg1UpdatedSameKey = await buildSignedAlix({ ...manifest, version: '1.1.0' }, code, kp1);
    const pkg2DiffKey = await buildSignedAlix({ ...manifest, version: '1.2.0' }, code, kp2);
    const pkgUnsigned = await buildSignedAlix({ ...manifest, version: '1.3.0' }, code);

    // TOFU checks
    const u1 = await unpackAlixArchive(pkg1);
    const u2 = await unpackAlixArchive(pkg2DiffKey);
    expect(u1.signed).toBe(true);
    expect(() =>
      assertTofuPinning(
        { signed: u1.signed, pubkeyFingerprint: u1.pubkeyFingerprint },
        { signed: u2.signed, pubkeyFingerprint: u2.pubkeyFingerprint }
      )
    ).toThrow(/公钥变更/);

    const db = new AppDatabase(':memory:');
    const host = new SourceHost(db, new CircuitBreakerManager(), () => 10, () => true);
    try {
      const s1 = await host.importAlixExtension(pkg1);
      expect(s1.health).toBe('healthy');
      expect(s1.signed).toBe(true);
      expect(s1.pubkeyFingerprint).toBe(u1.pubkeyFingerprint);

      // Update with same key succeeds
      const s1b = await host.importAlixExtension(pkg1UpdatedSameKey);
      expect(s1b.version).toBe('1.1.0');

      // Update with different key or unsigned rejected
      await expect(host.importAlixExtension(pkg2DiffKey)).rejects.toThrow(/公钥变更/);
      await expect(host.importAlixExtension(pkgUnsigned)).rejects.toThrow(/TOFU/);

      // Execute search + storage + musicUrl
      const tracks = await host.searchAlixExtensions('晴天', 5, 3000);
      expect(tracks).toHaveLength(1);
      expect(tracks[0].title).toBe('晴天 Song');

      const resolved = await host.resolveMusicUrl(s1.id, tracks[0], '320k', 3000);
      expect(resolved.url).toContain(encodeURIComponent('晴天'));
    } finally {
      await host.stopAll();
      db.close();
    }
  });
});
