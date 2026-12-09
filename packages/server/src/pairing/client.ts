/**
 * Server side of zero-touch pairing (ADR-006 §2–§3): LAN scan + PAKE pairing session.
 * The server is the CPace initiator; the speaker (agent pairing mode) is the responder.
 */
import crypto from 'node:crypto';
import net from 'node:net';
import { CpaceInitiator, transcriptIr } from './cpace.js';
import { adB, channelId, confirmMac, deriveKeys, sealProvision, verifyConfirm } from './keys.js';

export const PAIR_PORT = 58099;
const MAX_LINE = 4096;

export interface PairHello {
  xiaoagent: 'pair';
  v: number;
  model: string;
  snTail: string;
  agent: string;
  rom: string;
}

export interface DiscoveredSpeaker extends PairHello {
  ip: string;
}

export interface ProvisionBundle {
  server_url: string;
  public_base_url: string;
  token: string;
  cert_sha256: string;
  device_id: string;
}

function isPairHello(v: unknown): v is PairHello {
  const o = v as Record<string, unknown>;
  return (
    !!o &&
    o.xiaoagent === 'pair' &&
    o.v === 1 &&
    typeof o.model === 'string' &&
    typeof o.snTail === 'string' &&
    typeof o.agent === 'string' &&
    typeof o.rom === 'string'
  );
}

/** Line-oriented JSON over one TCP socket with per-read timeouts. */
class LineConn {
  private buf = Buffer.alloc(0);
  private queue: Array<{ msg: unknown; raw: string }> = [];
  /** Raw text of the most recently returned frame (used to bind the hello line into CPace CI). */
  lastRaw = '';
  private waiter: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;

  private closedErr: Error | null = null;

  constructor(readonly sock: net.Socket) {
    sock.on('data', (d: Buffer) => this.onData(d));
    sock.on('close', () => this.fail(new Error('connection closed by speaker')));
    sock.on('error', (e) => this.fail(e));
  }

  private onData(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d]);
    if (this.buf.length > MAX_LINE * 4) return this.fail(new Error('frame too large'));
    let i: number;
    while ((i = this.buf.indexOf(0x0a)) >= 0) {
      const line = this.buf.subarray(0, i).toString('utf8');
      this.buf = this.buf.subarray(i + 1);
      if (line.length > MAX_LINE) return this.fail(new Error('line too long'));
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return this.fail(new Error('malformed frame from speaker'));
      }
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        clearTimeout(w.timer);
        this.lastRaw = line;
        w.resolve(msg);
      } else {
        this.queue.push({ msg, raw: line });
      }
    }
  }

  private fail(e: Error) {
    if (this.closedErr) return;
    this.closedErr = e;
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      this.waiter.reject(e);
      this.waiter = null;
    }
  }

  read<T = Record<string, unknown>>(timeoutMs: number): Promise<T> {
    const queued = this.queue.shift();
    if (queued) {
      this.lastRaw = queued.raw;
      return Promise.resolve(queued.msg as T);
    }
    if (this.closedErr) return Promise.reject(this.closedErr);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error('speaker did not respond in time'));
      }, timeoutMs);
      this.waiter = { resolve: resolve as (v: unknown) => void, reject, timer };
    });
  }

  send(obj: unknown) {
    this.sock.write(`${JSON.stringify(obj)}\n`);
  }

  close() {
    this.sock.destroy();
  }
}

function connect(ip: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: ip, port });
    sock.setNoDelay(true);
    const t = setTimeout(() => {
      sock.destroy();
      reject(new Error('connect timeout'));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(t);
      resolve(sock);
    });
    sock.once('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

/** Probe one IP; resolves the speaker's hello or null. Closes before `start` (no code spoken). */
export async function probe(ip: string, port = PAIR_PORT, timeoutMs = 400): Promise<DiscoveredSpeaker | null> {
  let sock: net.Socket;
  try {
    sock = await connect(ip, port, timeoutMs);
  } catch {
    return null;
  }
  const conn = new LineConn(sock);
  try {
    const hello = await conn.read(timeoutMs * 2);
    return isPairHello(hello) ? { ...hello, ip } : null;
  } catch {
    return null;
  } finally {
    conn.close();
  }
}

/** Expand "a.b.c.d/24" (only /24..../30 accepted to keep scans small). */
export function expandSubnet(cidr: string): string[] {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr.trim());
  if (!m) throw new Error('网段格式应为 a.b.c.d/24');
  const bits = Number(m[5]);
  if (bits < 24 || bits > 30) throw new Error('仅支持 /24 – /30 网段');
  const oct = m.slice(1, 5).map(Number);
  if (oct.some((o) => o > 255)) throw new Error('无效 IP');
  const base = ((oct[0] << 24) | (oct[1] << 16) | (oct[2] << 8) | oct[3]) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const net0 = (base & mask) >>> 0;
  const size = 2 ** (32 - bits);
  const out: string[] = [];
  for (let i = 1; i < size - 1; i++) {
    const v = net0 + i;
    out.push([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.'));
  }
  return out;
}

export async function scanSubnet(cidr: string, opts: { port?: number; concurrency?: number; timeoutMs?: number } = {}) {
  const ips = expandSubnet(cidr);
  const found: DiscoveredSpeaker[] = [];
  let next = 0;
  const worker = async () => {
    while (next < ips.length) {
      const ip = ips[next++];
      const r = await probe(ip, opts.port ?? PAIR_PORT, opts.timeoutMs ?? 400);
      if (r) found.push(r);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 32 }, worker));
  return found.sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }));
}

export type PairErrorCode = 'E_UNREACHABLE' | 'E_NOT_SPEAKER' | 'E_BAD_CODE' | 'E_PROTOCOL' | 'E_TIMEOUT';
export class PairError extends Error {
  constructor(
    readonly code: PairErrorCode,
    message: string
  ) {
    super(message);
  }
}

/**
 * One interactive pairing session. Flow: open() -> speaker speaks the code -> submitCode(code)
 * runs CPace + key confirmation and delivers the encrypted bundle from `buildBundle`.
 */
export class PairingSession {
  readonly sid = crypto.randomBytes(16);
  hello: DiscoveredSpeaker | null = null;
  private helloLine = '';
  private conn: LineConn | null = null;
  private done = false;

  constructor(
    readonly ip: string,
    private readonly serverName: string,
    private readonly port = PAIR_PORT
  ) {}

  /** Connect, read hello, send `start` (the speaker then speaks a fresh code). */
  async open(): Promise<DiscoveredSpeaker> {
    let sock: net.Socket;
    try {
      sock = await connect(this.ip, this.port, 2000);
    } catch (e) {
      throw new PairError('E_UNREACHABLE', `无法连接 ${this.ip}:${this.port}（${(e as Error).message}）`);
    }
    this.conn = new LineConn(sock);
    const hello = await this.conn.read(3000).catch(() => null);
    if (!isPairHello(hello)) {
      this.close();
      throw new PairError('E_NOT_SPEAKER', '对方不是处于配对模式的 XiaoAgent 音箱');
    }
    this.hello = { ...hello, ip: this.ip };
    this.helloLine = this.conn.lastRaw;
    this.conn.send({ t: 'start', sid: this.sid.toString('hex'), serverName: this.serverName });
    const spoken = await this.conn.read(15_000).catch((e: Error) => {
      throw new PairError('E_PROTOCOL', e.message);
    });
    if ((spoken as { t?: string }).t === 'error' || (spoken as { t?: string }).t !== 'spoken') {
      this.close();
      throw new PairError('E_PROTOCOL', '音箱拒绝了配对（可能尝试过于频繁，请 1 分钟后再试）');
    }
    return this.hello;
  }

  /**
   * Run CPace with the code the human heard. CI binds the exact hello line received on this
   * connection, so a relayed/rewritten hello makes the PAKE fail. Trust comes only from the code.
   */
  async submitCode(code: string, buildBundle: () => ProvisionBundle | Promise<ProvisionBundle>) {
    if (!this.conn || !this.hello) throw new PairError('E_PROTOCOL', '配对会话未开始');
    if (this.done) throw new PairError('E_PROTOCOL', '此配对码已使用，请重新开始配对');
    this.done = true;
    if (!/^\d{6}$/.test(code)) throw new PairError('E_BAD_CODE', '配对码应为 6 位数字');
    const conn = this.conn;
    try {
      const ci = channelId(Buffer.from(this.helloLine, 'utf8'));
      const ada = Buffer.from(this.serverName);
      const a = new CpaceInitiator(Buffer.from(code), ci, this.sid);
      conn.send({ t: 'msgA', ya: a.yPub.toString('hex') });
      const msgB = await conn.read<{ t: string; yb?: string; adb?: string }>(10_000);
      if (msgB.t !== 'msgB' || typeof msgB.yb !== 'string' || typeof msgB.adb !== 'string') {
        throw new PairError('E_PROTOCOL', '音箱响应异常');
      }
      const yb = Buffer.from(msgB.yb, 'hex');
      const adb = Buffer.from(msgB.adb);
      const expectedAdb = adB(this.hello.model, this.hello.agent);
      if (!adb.equals(expectedAdb)) throw new PairError('E_PROTOCOL', '音箱身份信息不一致');
      const isk = a.finish(this.sid, yb, ada, adb);
      if (!isk) throw new PairError('E_PROTOCOL', '音箱公钥无效');
      const keys = deriveKeys(isk, this.sid, transcriptIr(a.yPub, ada, yb, adb));

      conn.send({ t: 'confirmA', mac: confirmMac(keys, 'A').toString('hex') });
      const confB = await conn.read<{ t: string; mac?: string; code?: string }>(10_000);
      if (confB.t === 'error' && confB.code === 'E_BAD_CODE') {
        throw new PairError('E_BAD_CODE', '配对码错误。音箱已作废这个配对码，请重新开始配对');
      }
      if (confB.t !== 'confirmB' || typeof confB.mac !== 'string' || !verifyConfirm(keys, 'B', Buffer.from(confB.mac, 'hex'))) {
        throw new PairError('E_BAD_CODE', '音箱确认失败（配对码不一致或遭遇中间人），已中止');
      }

      const bundle = await buildBundle();
      const { nonce, ct } = sealProvision(keys, Buffer.from(JSON.stringify(bundle)));
      conn.send({ t: 'provision', nonce: nonce.toString('hex'), ct: ct.toString('hex') });
      const done = await conn.read<{ t: string; ok?: boolean }>(10_000);
      if (done.t !== 'done' || done.ok !== true) throw new PairError('E_PROTOCOL', '音箱写入配置失败');
      return { model: this.hello.model, agent: this.hello.agent };
    } catch (e) {
      if (e instanceof PairError) throw e;
      throw new PairError('E_TIMEOUT', (e as Error).message);
    } finally {
      this.close();
    }
  }

  close() {
    this.conn?.close();
    this.conn = null;
  }
}
