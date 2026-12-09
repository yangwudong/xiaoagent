import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  PROTOCOL_VERSION,
  parseAgentMessage,
  type ServerToAgentMessage,
} from '@xiaoagent/protocol';
import { AppDatabase, hashToken } from '../db/index.js';
import { AgentWsAdapter } from './agent-ws-adapter.js';
import type { DeviceAdapter } from './adapter.js';

const HELLO_TIMEOUT_MS = 5000;
/** Agent pings every 15s (ADR-002 §1.3); 3 missed pings => dead link (power loss, Wi-Fi drop). */
export const AGENT_IDLE_TIMEOUT_MS = 45_000;
const LIVENESS_CHECK_MS = 5_000;

export class DeviceGateway {
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly adapters = new Map<string, AgentWsAdapter>();
  private readonly deviceCreatedListeners = new Set<(adapter: DeviceAdapter) => void>();

  constructor(
    private readonly db: AppDatabase,
    private readonly log: { info: (m: string) => void; warn: (m: string) => void } = console,
    private readonly idleTimeoutMs = AGENT_IDLE_TIMEOUT_MS
  ) {
    for (const dev of db.listDevices()) {
      this.ensureAdapter(dev.id);
    }
  }

  ensureAdapter(deviceId: string): AgentWsAdapter {
    let adapter = this.adapters.get(deviceId);
    if (!adapter) {
      adapter = new AgentWsAdapter(deviceId, this.log);
      this.adapters.set(deviceId, adapter);
      for (const cb of this.deviceCreatedListeners) {
        cb(adapter);
      }
    }
    return adapter;
  }

  getAdapter(deviceId: string): AgentWsAdapter | undefined {
    return this.adapters.get(deviceId);
  }

  removeAdapter(deviceId: string): void {
    this.adapters.delete(deviceId);
  }

  onAdapterCreated(cb: (adapter: DeviceAdapter) => void): () => void {
    this.deviceCreatedListeners.add(cb);
    return () => this.deviceCreatedListeners.delete(cb);
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, secure = false): void {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const device = this.db.getDeviceByTokenHash(hashToken(token));
    if (!device) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const rawIp = req.socket.remoteAddress ?? null;
    const remoteIp = rawIp?.startsWith('::ffff:') ? rawIp.slice(7) : rawIp;

    // TCP-level backstop for half-open links (kernel probes after 30s idle).
    (socket as import('node:net').Socket).setKeepAlive?.(true, 30_000);

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.handleConnection(device.id, ws, remoteIp, secure);
    });
  }

  private handleConnection(deviceId: string, ws: WebSocket, remoteIp: string | null, secure: boolean): void {
    const adapter = this.ensureAdapter(deviceId);
    let handshakeDone = false;

    // Liveness over the existing long-lived socket: any inbound frame (agent ping, event, res)
    // refreshes it. Silence beyond the idle timeout means the speaker vanished without a FIN,
    // so terminate() to flip it offline immediately instead of waiting for TCP to give up.
    let lastSeen = Date.now();
    const touch = () => {
      lastSeen = Date.now();
    };
    ws.on('ping', touch);
    ws.on('pong', touch);
    const livenessTimer = setInterval(() => {
      if (Date.now() - lastSeen > this.idleTimeoutMs) {
        this.log.warn(`[gateway:${deviceId}] no frames for ${this.idleTimeoutMs / 1000}s; dropping dead connection`);
        clearInterval(livenessTimer);
        ws.terminate();
      }
    }, Math.min(LIVENESS_CHECK_MS, this.idleTimeoutMs));
    livenessTimer.unref?.();

    const helloTimer = setTimeout(() => {
      if (!handshakeDone) {
        this.sendControl(ws, {
          type: 'error',
          code: 'E_HELLO_TIMEOUT',
          message: 'hello handshake timed out',
        });
        ws.close(4001, 'hello timeout');
      }
    }, HELLO_TIMEOUT_MS);

    ws.on('message', (data, isBinary) => {
      touch();
      if (isBinary) return;
      let raw: unknown;
      try {
        raw = JSON.parse(data.toString('utf8'));
      } catch {
        this.log.warn(`[gateway:${deviceId}] malformed JSON from agent`);
        return;
      }

      const msg = parseAgentMessage(raw);
      if (!msg) {
        this.log.warn(`[gateway:${deviceId}] schema-invalid message from agent`);
        return;
      }

      if (!handshakeDone) {
        if (msg.type !== 'hello') {
          this.sendControl(ws, {
            type: 'error',
            code: 'E_EXPECT_HELLO',
            message: 'first message must be hello',
          });
          ws.close(4002, 'expect hello');
          return;
        }
        if (msg.proto !== PROTOCOL_VERSION) {
          this.sendControl(ws, {
            type: 'error',
            code: 'E_UNSUPPORTED_PROTO',
            message: `unsupported protocol version ${msg.proto}; expected ${PROTOCOL_VERSION}`,
          });
          ws.close(4003, 'unsupported proto');
          return;
        }
        const bind = this.db.bindDeviceHello(deviceId, {
          sn: msg.sn,
          model: msg.model,
          rom: msg.rom,
          agentVersion: msg.agentVersion,
        });
        if (!bind.ok) {
          this.sendControl(ws, {
            type: 'error',
            code: 'E_SN_MISMATCH',
            message: bind.reason,
          });
          ws.close(4004, 'sn mismatch');
          return;
        }

        handshakeDone = true;
        clearTimeout(helloTimer);
        this.sendControl(ws, {
          type: 'welcome',
          proto: PROTOCOL_VERSION,
          serverTime: Date.now(),
        });
        const reportedIp =
          typeof msg.localIp === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(msg.localIp) ? msg.localIp : null;
        this.log.info(
          `[gateway:${deviceId}] agent online (sn=${msg.sn}, model=${msg.model}, rom=${msg.rom}, ${secure ? 'wss' : 'ws'}, ip=${reportedIp ?? remoteIp ?? '-'}${reportedIp && remoteIp && reportedIp !== remoteIp ? ` via ${remoteIp}` : ''}, agent=v${msg.agentVersion})`
        );
        adapter.attachSocket(ws, msg.bootId, msg.status, {
          remoteIp: reportedIp ?? remoteIp,
          proto: msg.proto,
          secure,
        });
        return;
      }

      if (msg.type === 'event') {
        adapter.handleEvent(msg);
      } else if (msg.type === 'res') {
        adapter.handleResponse(msg);
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      clearInterval(livenessTimer);
      if (handshakeDone) {
        adapter.detachSocket(ws);
      }
    });

    ws.on('error', () => {
      clearTimeout(helloTimer);
      clearInterval(livenessTimer);
    });
  }

  private sendControl(ws: WebSocket, msg: ServerToAgentMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore
    }
  }

  close(): void {
    for (const client of this.wss.clients) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
    this.wss.close();
  }
}
