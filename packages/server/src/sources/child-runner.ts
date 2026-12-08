import { fork, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  SourceHealth,
  SourcePlatformCapability,
  SourceUpdateAlert,
} from '@xiaomusic-listen/shared';
import type { AppDatabase, SourceRow } from '../db/index.js';
import type { BridgeHttpRequest, RequestBridge } from './request-bridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNERS_DIR = path.join(__dirname, 'runners');
const INIT_TIMEOUT_MS = 10_000;
const MAX_CONSECUTIVE_INIT_FAILURES = 3;

interface PendingCall {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface RunnerEventHandlers {
  onDeclaredSources: (sourceId: string, declared: Record<string, SourcePlatformCapability>) => void;
  onUpdateAlert: (sourceId: string, alert: SourceUpdateAlert) => void;
  onHealthChange: (sourceId: string, health: SourceHealth, lastError: string | null) => void;
}

/**
 * Manages a single isolated child process for one LX script or any-listen extension (ADR-003 §1).
 * Spawns Node 26 with:
 *   --permission --allow-fs-read=<runners-dir> --max-old-space-size=64
 *   NO --allow-net (blocks direct fetch/network), empty env: {} (no leaked credentials).
 */
export class SourceChildRunner {
  private child: ChildProcess | null = null;
  private pendingCalls = new Map<string, PendingCall>();
  private health: SourceHealth = 'disabled';
  private lastError: string | null = null;
  private consecutiveInitFailures = 0;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private initPromise: Promise<void> | null = null;
  private declaredSources: Record<string, SourcePlatformCapability> = {};

  constructor(
    private source: SourceRow,
    private readonly db: AppDatabase,
    private readonly bridge: RequestBridge,
    private readonly handlers: RunnerEventHandlers
  ) {
    this.declaredSources = source.declaredSources ?? {};
  }

  getHealth(): SourceHealth {
    return this.health;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getDeclaredSources(): Record<string, SourcePlatformCapability> {
    return this.declaredSources;
  }

  updateSourceRow(source: SourceRow): void {
    this.source = source;
  }

  async start(): Promise<void> {
    this.stopping = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (!this.source.enabled) {
      this.setHealth('disabled', null);
      return;
    }
    await this.spawnAndInit();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.killChild('stopped');
    this.setHealth(this.source.enabled ? 'unhealthy' : 'disabled', null);
  }

  async reload(updatedSource: SourceRow): Promise<void> {
    this.source = updatedSource;
    this.consecutiveInitFailures = 0;
    this.killChild('reloading');
    if (updatedSource.enabled) {
      this.stopping = false;
      await this.spawnAndInit();
    } else {
      this.stopping = true;
      this.setHealth('disabled', null);
    }
  }

  async callLx(
    source: string,
    action: string,
    info: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    if (this.health !== 'healthy' || !this.child) {
      throw new Error(`Source ${this.source.name} is not healthy (${this.health})`);
    }
    return this.sendCall({ source, action, info }, timeoutMs);
  }

  async callAlix(
    action: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    if (this.health !== 'healthy' || !this.child) {
      throw new Error(`Extension ${this.source.name} is not healthy (${this.health})`);
    }
    return this.sendCall({ action, params }, timeoutMs);
  }

  private sendCall(payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (!this.child || !this.child.connected) {
      return Promise.reject(new Error('source child process disconnected'));
    }
    const callId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(callId);
        reject(new Error(`Source call timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingCalls.set(callId, { resolve, reject, timer });
      try {
        this.child!.send({ type: 'call', callId, ...payload });
      } catch (e) {
        clearTimeout(timer);
        this.pendingCalls.delete(callId);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private async spawnAndInit(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.setHealth('initializing', null);

    const runnerScript =
      this.source.type === 'lx'
        ? path.join(RUNNERS_DIR, 'lx-child.mjs')
        : path.join(RUNNERS_DIR, 'alix-child.mjs');

    this.initPromise = new Promise<void>((resolve) => {
      const child = fork(runnerScript, [], {
        execArgv: [
          '--permission',
          `--allow-fs-read=${RUNNERS_DIR}`,
          '--max-old-space-size=64',
        ],
        env: {},
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      this.child = child;

      let initSettled = false;
      const finishInit = (ok: boolean, error: string | null) => {
        if (initSettled) return;
        initSettled = true;
        clearTimeout(initTimer);
        this.initPromise = null;
        if (ok) {
          this.consecutiveInitFailures = 0;
          this.setHealth('healthy', null);
        } else {
          this.consecutiveInitFailures += 1;
          this.setHealth('unhealthy', error ?? 'init failed');
          this.killChild(error ?? 'init failed');
          this.scheduleRestartIfAllowed();
        }
        resolve();
      };

      const initTimer = setTimeout(() => {
        finishInit(false, `Source initialization timed out (${INIT_TIMEOUT_MS}ms)`);
      }, INIT_TIMEOUT_MS);

      let stderrBuf = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-2048);
      });

      child.on('message', (msg: Record<string, unknown>) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          this.sendInitPayload(child);
        } else if (msg.type === 'init_result') {
          if (msg.ok) {
            const declared = (msg.declaredSources ?? {}) as Record<string, SourcePlatformCapability>;
            this.declaredSources = declared;
            this.handlers.onDeclaredSources(this.source.id, declared);
            finishInit(true, null);
          } else {
            finishInit(false, String(msg.error ?? 'init failed'));
          }
        } else if (msg.type === 'call_result') {
          const entry = this.pendingCalls.get(String(msg.callId));
          if (entry) {
            this.pendingCalls.delete(String(msg.callId));
            clearTimeout(entry.timer);
            if (msg.ok) entry.resolve(msg.data);
            else entry.reject(new Error(String(msg.error ?? 'call failed')));
          }
        } else if (msg.type === 'http_req') {
          const req = msg.req as BridgeHttpRequest;
          void this.bridge.execute(this.source.id, req).then((res) => {
            if (child.connected) {
              child.send({ type: 'http_res', res });
            }
          });
        } else if (msg.type === 'http_abort') {
          this.bridge.abort(String(msg.httpId));
        } else if (msg.type === 'storage_op') {
          this.handleStorageOp(child, msg);
        } else if (msg.type === 'update_alert') {
          const alert: SourceUpdateAlert = {
            log: String(msg.log ?? ''),
            updateUrl: typeof msg.updateUrl === 'string' ? msg.updateUrl : undefined,
            receivedAt: Date.now(),
          };
          this.handlers.onUpdateAlert(this.source.id, alert);
        }
      });

      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null;
        }
        this.rejectAllCalls(`source child exited (code=${code}, signal=${signal})`);
        if (!initSettled) {
          finishInit(
            false,
            `child exited during init (code=${code}, signal=${signal})${stderrBuf ? `: ${stderrBuf.trim()}` : ''}`
          );
          return;
        }
        if (!this.stopping) {
          this.setHealth('unhealthy', `process crashed (code=${code}, signal=${signal})`);
          this.scheduleRestartIfAllowed();
        }
      });

      child.on('error', (err) => {
        if (!initSettled) {
          finishInit(false, err.message);
        }
      });
    });

    return this.initPromise;
  }

  private sendInitPayload(child: ChildProcess): void {
    if (this.source.type === 'lx') {
      child.send({
        type: 'init',
        sourceId: this.source.id,
        script: this.source.codeOrPath,
        meta: {
          name: this.source.name,
          description: this.source.description,
          version: this.source.version,
          author: this.source.author,
          homepage: this.source.homepage,
        },
      });
    } else {
      const files = JSON.parse(this.source.codeOrPath) as Record<string, string>;
      child.send({
        type: 'init',
        sourceId: this.source.id,
        manifest: this.source.manifestJson,
        files,
        config: this.source.configJson,
      });
    }
  }

  private handleStorageOp(child: ChildProcess, msg: Record<string, unknown>): void {
    const opId = String(msg.opId);
    const op = String(msg.op);
    const key = String(msg.key);
    try {
      let data: unknown = null;
      if (op === 'get') {
        data = this.db.getAlixStorage(this.source.id, key);
      } else if (op === 'set') {
        this.db.setAlixStorage(this.source.id, key, String(msg.value ?? ''));
      } else if (op === 'delete') {
        this.db.deleteAlixStorage(this.source.id, key);
      }
      if (child.connected) child.send({ type: 'storage_res', opId, ok: true, data });
    } catch (e) {
      if (child.connected) {
        child.send({
          type: 'storage_res',
          opId,
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  private scheduleRestartIfAllowed(): void {
    if (this.stopping || !this.source.enabled) return;
    if (this.consecutiveInitFailures >= MAX_CONSECUTIVE_INIT_FAILURES) {
      // ADR-003 §1: stop auto-restarting after 3 consecutive init failures; mark unhealthy
      return;
    }
    const delayMs = Math.min(2000 * 2 ** this.consecutiveInitFailures, 30_000);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopping && this.source.enabled) {
        void this.spawnAndInit();
      }
    }, delayMs);
  }

  private killChild(reason: string): void {
    this.rejectAllCalls(reason);
    if (this.child) {
      const c = this.child;
      this.child = null;
      try {
        c.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  private rejectAllCalls(reason: string): void {
    for (const [id, entry] of this.pendingCalls) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pendingCalls.delete(id);
    }
  }

  private setHealth(health: SourceHealth, error: string | null): void {
    this.health = health;
    this.lastError = error;
    this.handlers.onHealthChange(this.source.id, health, error);
  }
}
