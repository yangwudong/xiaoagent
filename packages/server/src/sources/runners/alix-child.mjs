/**
 * Independent, interface-compatible runner for any-listen `.alix` extensions
 * (ADR-001 §5, ADR-003 §3 — no code copied from any-listen).
 *
 * Launched under:
 *   node --permission --allow-fs-read=<this-dir> --max-old-space-size=64
 *   (NO --allow-net; extension files & storage operations pass over IPC.)
 */
import crypto from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

const SUPPORTED_ACTIONS = new Set(['musicSearch', 'musicUrl', 'musicPic', 'musicLyric']);
const VALID_QUALITIES = new Set(['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master']);

let registeredActions = {};
let manifest = null;
let extensionFiles = {};
let configValues = {};
let httpSeq = 0;
let storageSeq = 0;
const pendingHttp = new Map();
const pendingStorage = new Map();

function sendIpc(msg) {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function ipcStorage(op, key, value) {
  const opId = `st_${++storageSeq}_${Date.now()}`;
  return new Promise((resolve, reject) => {
    pendingStorage.set(opId, { resolve, reject });
    sendIpc({ type: 'storage_op', opId, op, key: String(key), value });
  });
}

function unsupportedApi(name) {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        return () => {
          throw new Error(`Unsupported API in xiaomusic-listen: ${name}.${String(prop)}`);
        };
      },
    }
  );
}

function createAnyListenApi() {
  const grants = new Set(Array.isArray(manifest?.grant) ? manifest.grant : []);
  const hasInternet = grants.has('internet');

  const api = {
    env: Object.freeze({
      extensionId: manifest.id,
      name: manifest.name,
      version: manifest.version,
      engineVersion: '1.5.0',
    }),
    logcat: {
      info: (...args) => sendIpc({ type: 'log', level: 'info', message: args.map(String).join(' ') }),
      warn: (...args) => sendIpc({ type: 'log', level: 'warn', message: args.map(String).join(' ') }),
      error: (...args) => sendIpc({ type: 'log', level: 'error', message: args.map(String).join(' ') }),
      debug: (...args) => sendIpc({ type: 'log', level: 'info', message: args.map(String).join(' ') }),
    },
    configuration: {
      get(key, defaultValue) {
        return Object.prototype.hasOwnProperty.call(configValues, key)
          ? configValues[key]
          : defaultValue;
      },
      getAll() {
        return { ...configValues };
      },
    },
    storage: {
      async get(key) {
        return ipcStorage('get', key);
      },
      async set(key, value) {
        const serialized = typeof value === 'string' ? value : JSON.stringify(value);
        await ipcStorage('set', key, serialized);
      },
      async delete(key) {
        await ipcStorage('delete', key);
      },
    },
    registerResourceAction(handlers) {
      if (!handlers || typeof handlers !== 'object') {
        throw new Error('registerResourceAction requires an object of handler functions');
      }
      for (const [action, fn] of Object.entries(handlers)) {
        if (typeof fn === 'function' && SUPPORTED_ACTIONS.has(action)) {
          registeredActions[action] = fn;
        }
      }
    },
    registerListProviderAction() {
      throw new Error('Unsupported API in xiaomusic-listen: registerListProviderAction');
    },
    app: unsupportedApi('app'),
    player: unsupportedApi('player'),
    musicList: unsupportedApi('musicList'),
    command: unsupportedApi('command'),
    musicUtils: unsupportedApi('musicUtils'),
    utils: {
      crypto: {
        md5(str) {
          return crypto.createHash('md5').update(String(str)).digest('hex');
        },
        sha256(str) {
          return crypto.createHash('sha256').update(String(str)).digest('hex');
        },
        aesEncrypt(buffer, mode, key, iv) {
          const cipher = crypto.createCipheriv(mode, key, iv);
          return Buffer.concat([cipher.update(buffer), cipher.final()]);
        },
        aesDecrypt(buffer, mode, key, iv) {
          const decipher = crypto.createDecipheriv(mode, key, iv);
          return Buffer.concat([decipher.update(buffer), decipher.final()]);
        },
        rsaEncrypt(buffer, key) {
          return crypto.publicEncrypt(
            { key, padding: crypto.constants.RSA_NO_PADDING },
            Buffer.from(buffer)
          );
        },
        randomBytes(n) {
          return crypto.randomBytes(n);
        },
      },
      zlib: {
        inflate: (buf) =>
          new Promise((resolve, reject) =>
            zlib.inflate(buf, (err, res) => (err ? reject(err) : resolve(res)))
          ),
        deflate: (buf) =>
          new Promise((resolve, reject) =>
            zlib.deflate(buf, (err, res) => (err ? reject(err) : resolve(res)))
          ),
        gunzip: (buf) =>
          new Promise((resolve, reject) =>
            zlib.gunzip(buf, (err, res) => (err ? reject(err) : resolve(res)))
          ),
      },
      iconv: {
        decode(buf, encoding = 'utf-8') {
          return new TextDecoder(encoding).decode(buf);
        },
        encode(str) {
          return Buffer.from(String(str), 'utf8');
        },
      },
    },
  };

  if (hasInternet) {
    api.request = function request(url, options = {}) {
      const httpId = `al_${++httpSeq}_${Date.now()}`;
      let abortSent = false;
      const promise = new Promise((resolve, reject) => {
        pendingHttp.set(httpId, (res) => {
          if (!res.ok) {
            reject(new Error(res.error || 'request failed'));
            return;
          }
          const rawBuf = Buffer.from(res.rawBase64 || '', 'base64');
          resolve({
            statusCode: res.statusCode,
            statusMessage: res.statusMessage || '',
            headers: res.headers || {},
            body: res.body,
            raw: rawBuf,
          });
        });
        sendIpc({
          type: 'http_req',
          req: {
            httpId,
            url: String(url),
            method: options?.method ?? 'GET',
            timeout: options?.timeout,
            headers: options?.headers,
            body: options?.body,
            form: options?.form,
            formData: options?.formData,
            followRedirect: options?.followRedirect ?? true,
          },
        });
      });

      const cancel = () => {
        if (!abortSent && pendingHttp.delete(httpId)) {
          abortSent = true;
          sendIpc({ type: 'http_abort', httpId });
        }
      };

      // Support both `await request(url, opts)` and `{ promise, cancel }` styles
      promise.promise = promise;
      promise.cancel = cancel;
      return promise;
    };
  } else {
    api.request = () => {
      throw new Error('Permission denied: extension manifest does not declare "internet" grant');
    };
  }

  return api;
}

function createModuleLoader(ctx, api) {
  const cache = new Map();

  function resolveRelative(fromFile, spec) {
    const baseDir = path.posix.dirname(fromFile);
    const joined = path.posix.normalize(path.posix.join(baseDir, spec));
    const candidates = [joined, `${joined}.js`, `${joined}.cjs`, `${joined}.json`, `${joined}/index.js`];
    for (const c of candidates) {
      if (Object.prototype.hasOwnProperty.call(extensionFiles, c)) return c;
    }
    throw new Error(`Module not found in extension bundle: ${spec}`);
  }

  function loadFile(relPath) {
    if (cache.has(relPath)) return cache.get(relPath).exports;
    const code = extensionFiles[relPath];
    if (typeof code !== 'string') {
      throw new Error(`Extension file missing: ${relPath}`);
    }
    if (relPath.endsWith('.json')) {
      const parsed = JSON.parse(code);
      cache.set(relPath, { exports: parsed });
      return parsed;
    }
    const mod = { exports: {} };
    cache.set(relPath, mod);

    const localRequire = (spec) => {
      if (spec === 'any-listen') return api;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        return loadFile(resolveRelative(relPath, spec));
      }
      throw new Error(`Module require('${spec}') is not allowed in extension sandbox`);
    };

    const wrapped = `(function(exports, require, module, __filename, __dirname) {\n${code}\n})`;
    const fn = vm.runInContext(wrapped, ctx, { filename: relPath, timeout: 5000 });
    fn(mod.exports, localRequire, mod, relPath, path.posix.dirname(relPath));
    return mod.exports;
  }

  return loadFile;
}

function initExtension(msg) {
  manifest = msg.manifest;
  extensionFiles = msg.files || {};
  configValues = msg.config || {};
  registeredActions = {};

  const api = createAnyListenApi();
  const sandbox = {
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  try {
    const loadFile = createModuleLoader(ctx, api);
    loadFile(manifest.main);

    const declaredSources = {};
    for (const r of manifest.contributes?.resource ?? []) {
      declaredSources[r.id] = {
        actions: r.resource.filter((a) => typeof registeredActions[a] === 'function'),
        qualitys: ['128k', '320k', 'flac'],
      };
    }
    sendIpc({ type: 'init_result', ok: true, declaredSources });
  } catch (err) {
    sendIpc({
      type: 'init_result',
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function sanitizeMusicUrlResult(res, requestedQuality) {
  if (!res || typeof res !== 'object') {
    throw new Error('musicUrl handler must return { url, quality }');
  }
  const url = res.url;
  if (typeof url !== 'string' || url.length > 2048 || !/^https?:\/\//.test(url)) {
    throw new Error('Invalid url returned by extension musicUrl');
  }
  const quality = VALID_QUALITIES.has(res.quality) ? res.quality : requestedQuality || '320k';
  return { url, quality };
}

function sanitizeSearchResult(res, source) {
  const list = Array.isArray(res?.list) ? res.list : [];
  const cleaned = [];
  for (const item of list.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.slice(0, 200) : '';
    if (!name) continue;
    cleaned.push({
      id: String(item.id ?? item.meta?.musicId ?? `${source}_${cleaned.length}`),
      name,
      singer: typeof item.singer === 'string' ? item.singer.slice(0, 200) : '',
      interval: typeof item.interval === 'string' ? item.interval.slice(0, 16) : '',
      meta: {
        ...(item.meta && typeof item.meta === 'object' ? item.meta : {}),
        source,
      },
    });
  }
  return {
    list: cleaned,
    total: typeof res?.total === 'number' ? res.total : cleaned.length,
    page: typeof res?.page === 'number' ? res.page : 1,
    limit: typeof res?.limit === 'number' ? res.limit : cleaned.length,
  };
}

async function handleAction(msg) {
  const { callId, action, params } = msg;
  const handler = registeredActions[action];
  if (typeof handler !== 'function') {
    sendIpc({ type: 'call_result', callId, ok: false, error: `Action not registered: ${action}` });
    return;
  }
  try {
    const result = await handler({
      extensionId: manifest.id,
      ...(params || {}),
    });
    if (action === 'musicUrl') {
      sendIpc({
        type: 'call_result',
        callId,
        ok: true,
        data: sanitizeMusicUrlResult(result, params?.quality),
      });
      return;
    }
    if (action === 'musicSearch') {
      sendIpc({
        type: 'call_result',
        callId,
        ok: true,
        data: sanitizeSearchResult(result, params?.source),
      });
      return;
    }
    sendIpc({ type: 'call_result', callId, ok: true, data: result });
  } catch (err) {
    sendIpc({
      type: 'call_result',
      callId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'init') {
    initExtension(msg);
  } else if (msg.type === 'call') {
    void handleAction(msg);
  } else if (msg.type === 'http_res') {
    const cb = pendingHttp.get(msg.res.httpId);
    if (cb) {
      pendingHttp.delete(msg.res.httpId);
      cb(msg.res);
    }
  } else if (msg.type === 'storage_res') {
    const entry = pendingStorage.get(msg.opId);
    if (entry) {
      pendingStorage.delete(msg.opId);
      if (msg.ok) entry.resolve(msg.data);
      else entry.reject(new Error(msg.error || 'storage error'));
    }
  }
});

sendIpc({ type: 'ready' });
