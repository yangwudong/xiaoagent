import { assertOutboundUrlAllowed } from '../net/ssrf.js';

const MAX_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_CONCURRENCY_PER_SOURCE = 4;

export interface BridgeHttpRequest {
  httpId: string;
  url: string;
  method?: string;
  timeout?: number;
  headers?: Record<string, string>;
  body?: unknown;
  form?: Record<string, unknown>;
  formData?: Record<string, unknown>;
  followRedirect?: boolean;
}

export interface BridgeHttpResponse {
  httpId: string;
  ok: boolean;
  error?: string;
  statusCode?: number;
  statusMessage?: string;
  headers?: Record<string, string | string[]>;
  bytes?: number;
  rawBase64?: string;
  body?: unknown;
}

export interface RequestBridgeOptions {
  allowPrivateNetwork: () => boolean;
}

export class RequestBridge {
  private activePerSource = new Map<string, number>();
  private controllers = new Map<string, AbortController>();

  constructor(private readonly opts: RequestBridgeOptions) {}

  abort(httpId: string): void {
    const ctrl = this.controllers.get(httpId);
    if (ctrl) {
      ctrl.abort();
      this.controllers.delete(httpId);
    }
  }

  abortAllForPrefix(prefix: string): void {
    for (const [id, ctrl] of this.controllers) {
      if (id.startsWith(prefix)) {
        ctrl.abort();
        this.controllers.delete(id);
      }
    }
  }

  async execute(sourceId: string, req: BridgeHttpRequest): Promise<BridgeHttpResponse> {
    const current = this.activePerSource.get(sourceId) ?? 0;
    if (current >= MAX_CONCURRENCY_PER_SOURCE) {
      return {
        httpId: req.httpId,
        ok: false,
        error: `Concurrency limit (${MAX_CONCURRENCY_PER_SOURCE}) exceeded for source ${sourceId}`,
      };
    }

    this.activePerSource.set(sourceId, current + 1);
    const controller = new AbortController();
    const timeoutMs =
      typeof req.timeout === 'number' && req.timeout > 0
        ? Math.min(req.timeout, MAX_TIMEOUT_MS)
        : MAX_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(new Error(`Request timed out (${timeoutMs}ms)`)), timeoutMs);
    this.controllers.set(req.httpId, controller);

    try {
      const parsedUrl = await assertOutboundUrlAllowed(req.url, this.opts.allowPrivateNetwork());
      const method = (req.method || 'GET').toUpperCase();
      const headers = new Headers();
      if (req.headers) {
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined && v !== null) headers.set(k, String(v));
        }
      }

      let fetchBody: BodyInit | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        if (req.body !== undefined && req.body !== null) {
          if (typeof req.body === 'string') {
            fetchBody = req.body;
          } else {
            fetchBody = JSON.stringify(req.body);
            if (!headers.has('content-type')) {
              headers.set('content-type', 'application/json');
            }
          }
        } else if (req.form && typeof req.form === 'object') {
          const params = new URLSearchParams();
          for (const [k, v] of Object.entries(req.form)) {
            if (v !== undefined && v !== null) params.append(k, String(v));
          }
          fetchBody = params.toString();
          if (!headers.has('content-type')) {
            headers.set('content-type', 'application/x-www-form-urlencoded');
          }
        } else if (req.formData && typeof req.formData === 'object') {
          const fd = new FormData();
          for (const [k, v] of Object.entries(req.formData)) {
            if (v !== undefined && v !== null) fd.append(k, String(v));
          }
          fetchBody = fd;
        }
      }

      // ADR-003 §2.2: Default redirect is 'manual' so LX scripts can inspect 3xx headers.location
      const res = await fetch(parsedUrl, {
        method,
        headers,
        body: fetchBody,
        redirect: req.followRedirect ? 'follow' : 'manual',
        signal: controller.signal,
      });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      if (res.body) {
        for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_BODY_BYTES) {
            controller.abort();
            throw new Error(`Response body exceeded ${MAX_BODY_BYTES} bytes limit`);
          }
          chunks.push(Buffer.from(chunk));
        }
      }
      const rawBuf = Buffer.concat(chunks);
      const text = rawBuf.toString('utf8');
      let parsedBody: unknown = text;
      try {
        parsedBody = JSON.parse(text);
      } catch {
        // Keep string when not JSON (matches LX needle preload behavior)
      }

      const outHeaders: Record<string, string | string[]> = {};
      res.headers.forEach((value, key) => {
        outHeaders[key.toLowerCase()] = value;
      });

      return {
        httpId: req.httpId,
        ok: true,
        statusCode: res.status,
        statusMessage: res.statusText,
        headers: outHeaders,
        bytes: rawBuf.byteLength,
        rawBase64: rawBuf.toString('base64'),
        body: parsedBody,
      };
    } catch (e) {
      return {
        httpId: req.httpId,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      };
    } finally {
      clearTimeout(timer);
      this.controllers.delete(req.httpId);
      const remaining = (this.activePerSource.get(sourceId) ?? 1) - 1;
      if (remaining <= 0) this.activePerSource.delete(sourceId);
      else this.activePerSource.set(sourceId, remaining);
    }
  }
}
