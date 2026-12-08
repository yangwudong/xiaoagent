/**
 * Isolated child process runner for LX Music custom source scripts.
 * Launched by main process with:
 *   node --permission --allow-fs-read=<this-dir> --max-old-space-size=64
 *   (NO --allow-net -> direct fetch/net is blocked by Node 26 Permission Model;
 *    all HTTP goes through IPC to the main-process RequestBridge.)
 */
import crypto from 'node:crypto';
import vm from 'node:vm';
import zlib from 'node:zlib';

const EVENT_NAMES = Object.freeze({
  request: 'request',
  inited: 'inited',
  updateAlert: 'updateAlert',
});

const ALL_SOURCES = ['kw', 'kg', 'tx', 'wy', 'mg', 'local'];
const SUPPORT_QUALITIES = {
  kw: ['128k', '320k', 'flac', 'flac24bit'],
  kg: ['128k', '320k', 'flac', 'flac24bit'],
  tx: ['128k', '320k', 'flac', 'flac24bit'],
  wy: ['128k', '320k', 'flac', 'flac24bit'],
  mg: ['128k', '320k', 'flac', 'flac24bit'],
  local: [],
};
const SUPPORT_ACTIONS = {
  kw: ['musicUrl'],
  kg: ['musicUrl'],
  tx: ['musicUrl'],
  wy: ['musicUrl'],
  mg: ['musicUrl'],
  local: ['musicUrl', 'lyric', 'pic'],
};

let isInited = false;
let updateAlertSent = false;
let requestHandler = null;
let httpSeq = 0;
const pendingHttp = new Map();

function sendIpc(msg) {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function reportInitError(message) {
  if (isInited) return;
  isInited = true;
  const text = String(message || 'unknown init error').slice(0, 1024);
  sendIpc({ type: 'init_result', ok: false, error: text });
}

process.on('uncaughtException', (err) => {
  if (!isInited) {
    reportInitError(err?.message ?? String(err));
  } else {
    sendIpc({ type: 'log', level: 'error', message: `uncaughtException: ${err?.message ?? err}` });
  }
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  if (!isInited) {
    reportInitError(msg);
  } else {
    sendIpc({ type: 'log', level: 'error', message: `unhandledRejection: ${msg}` });
  }
});

function createLxGlobal(meta, rawScript) {
  return {
    EVENT_NAMES,
    version: '2.0.0',
    env: 'desktop',
    currentScriptInfo: {
      name: meta.name ?? '',
      description: meta.description ?? '',
      version: meta.version ?? '',
      author: meta.author ?? '',
      homepage: meta.homepage ?? '',
      rawScript,
    },
    request(url, options = {}, callback) {
      if (typeof options === 'function') {
        callback = options;
        options = {};
      }
      const httpId = `lx_${++httpSeq}_${Date.now()}`;
      pendingHttp.set(httpId, (res) => {
        if (typeof callback !== 'function') return;
        try {
          if (!res.ok) {
            callback(new Error(res.error || 'request failed'), null, null);
            return;
          }
          const rawBuf = Buffer.from(res.rawBase64 || '', 'base64');
          const respObj = {
            statusCode: res.statusCode,
            statusMessage: res.statusMessage || '',
            headers: res.headers || {},
            bytes: res.bytes ?? rawBuf.byteLength,
            raw: rawBuf,
            body: res.body,
          };
          callback(null, respObj, res.body);
        } catch (err) {
          reportInitError(err?.message ?? String(err));
        }
      });

      sendIpc({
        type: 'http_req',
        req: {
          httpId,
          url: String(url),
          method: options?.method ?? 'get',
          timeout: options?.timeout,
          headers: options?.headers,
          body: options?.body,
          form: options?.form,
          formData: options?.formData,
          followRedirect: false,
        },
      });

      return () => {
        if (pendingHttp.delete(httpId)) {
          sendIpc({ type: 'http_abort', httpId });
        }
      };
    },
    send(eventName, data) {
      return new Promise((resolve, reject) => {
        if (eventName === EVENT_NAMES.inited) {
          if (isInited) return reject(new Error('Script is already inited'));
          isInited = true;
          if (!data || typeof data !== 'object') {
            sendIpc({ type: 'init_result', ok: false, error: 'Missing required parameter init info' });
            return resolve();
          }
          if (data.status === false) {
            sendIpc({
              type: 'init_result',
              ok: false,
              error: typeof data.message === 'string' && data.message ? data.message : 'Script init returned status: false',
            });
            return resolve();
          }
          if (!data.sources || typeof data.sources !== 'object') {
            sendIpc({ type: 'init_result', ok: false, error: 'Missing required parameter init info.sources' });
            return resolve();
          }
          const declaredSources = {};
          for (const source of ALL_SOURCES) {
            const userSource = data.sources[source];
            if (!userSource || userSource.type !== 'music') continue;
            const allowedActions = SUPPORT_ACTIONS[source] ?? [];
            const allowedQualities = SUPPORT_QUALITIES[source] ?? [];
            declaredSources[source] = {
              actions: Array.isArray(userSource.actions)
                ? allowedActions.filter((a) => userSource.actions.includes(a))
                : [],
              qualitys: Array.isArray(userSource.qualitys)
                ? allowedQualities.filter((q) => userSource.qualitys.includes(q))
                : [],
            };
          }
          sendIpc({ type: 'init_result', ok: true, declaredSources });
          return resolve();
        }

        if (eventName === EVENT_NAMES.updateAlert) {
          if (updateAlertSent) {
            return reject(new Error('The update alert can only be called once.'));
          }
          if (!data || typeof data !== 'object' || typeof data.log !== 'string') {
            return reject(new Error('parameter format error: log is required'));
          }
          updateAlertSent = true;
          const log = data.log.length > 1024 ? data.log.slice(0, 1024) + '...' : data.log;
          const updateUrl =
            typeof data.updateUrl === 'string' &&
            /^https?:\/\//.test(data.updateUrl) &&
            data.updateUrl.length <= 1024
              ? data.updateUrl
              : undefined;
          sendIpc({ type: 'update_alert', log, updateUrl });
          return resolve();
        }

        reject(new Error(`Unknown event name: ${eventName}`));
      });
    },
    on(eventName, handler) {
      if (eventName !== EVENT_NAMES.request) {
        return Promise.reject(new Error(`The event is not supported: ${eventName}`));
      }
      if (typeof handler !== 'function') {
        return Promise.reject(new Error('Request handler must be a function'));
      }
      requestHandler = handler;
      return Promise.resolve();
    },
    utils: {
      crypto: {
        aesEncrypt(buffer, mode, key, iv) {
          const cipher = crypto.createCipheriv(mode, key, iv);
          return Buffer.concat([cipher.update(buffer), cipher.final()]);
        },
        rsaEncrypt(buffer, key) {
          const input = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
          const padded =
            input.length < 128 ? Buffer.concat([Buffer.alloc(128 - input.length), input]) : input;
          return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_NO_PADDING }, padded);
        },
        randomBytes(size) {
          return crypto.randomBytes(size);
        },
        md5(str) {
          return crypto.createHash('md5').update(String(str)).digest('hex');
        },
      },
      buffer: {
        from(...args) {
          return Buffer.from(...args);
        },
        bufToString(buf, format) {
          return Buffer.from(buf, 'binary').toString(format);
        },
      },
      zlib: {
        inflate(buf) {
          return new Promise((resolve, reject) => {
            zlib.inflate(buf, (err, data) => {
              if (err) reject(new Error(err.message));
              else resolve(data);
            });
          });
        },
        deflate(data) {
          return new Promise((resolve, reject) => {
            zlib.deflate(data, (err, buf) => {
              if (err) reject(new Error(err.message));
              else resolve(buf);
            });
          });
        },
      },
    },
  };
}

function initScript(msg) {
  const lx = createLxGlobal(msg.meta || {}, msg.script);
  const sandbox = {
    lx,
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    crypto: {
      randomUUID: () => crypto.randomUUID(),
      getRandomValues: (arr) => crypto.randomFillSync(arr),
    },
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    console: {
      log: (...args) => sendIpc({ type: 'log', level: 'info', message: args.map(String).join(' ') }),
      info: (...args) => sendIpc({ type: 'log', level: 'info', message: args.map(String).join(' ') }),
      debug: (...args) => sendIpc({ type: 'log', level: 'info', message: args.map(String).join(' ') }),
      warn: (...args) => sendIpc({ type: 'log', level: 'warn', message: args.map(String).join(' ') }),
      error: (...args) => sendIpc({ type: 'log', level: 'error', message: args.map(String).join(' ') }),
      group: () => {},
      groupCollapsed: () => {},
      groupEnd: () => {},
      time: () => {},
      timeEnd: () => {},
      table: () => {},
      dir: () => {},
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;

  // ADR-003 §1: codeGeneration stays default (allowed) for obfuscated LX scripts;
  // isolation relies on Node 26 --permission child process + container boundary.
  const ctx = vm.createContext(sandbox);
  try {
    vm.runInContext(msg.script, ctx, { filename: `${msg.sourceId || 'lx-source'}.js`, timeout: 5000 });
  } catch (err) {
    reportInitError(err?.message ?? String(err));
  }
}

async function handleAction(msg) {
  const { callId, source, action, info } = msg;
  if (!requestHandler) {
    sendIpc({ type: 'call_result', callId, ok: false, error: 'Request event is not defined' });
    return;
  }
  try {
    const result = await requestHandler({ source, action, info });
    if (action === 'musicUrl') {
      if (typeof result !== 'string' || result.length > 2048 || !/^https?:/.test(result)) {
        throw new Error('Invalid musicUrl returned by script (must be https?:// and <= 2048 chars)');
      }
      sendIpc({
        type: 'call_result',
        callId,
        ok: true,
        data: { url: result, type: info?.type },
      });
      return;
    }
    if (action === 'pic') {
      if (typeof result !== 'string' || result.length > 2048 || !/^https?:/.test(result)) {
        throw new Error('Invalid pic url returned by script');
      }
      sendIpc({ type: 'call_result', callId, ok: true, data: result });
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
    initScript(msg);
  } else if (msg.type === 'call') {
    void handleAction(msg);
  } else if (msg.type === 'http_res') {
    const cb = pendingHttp.get(msg.res.httpId);
    if (cb) {
      pendingHttp.delete(msg.res.httpId);
      cb(msg.res);
    }
  }
});

sendIpc({ type: 'ready' });
