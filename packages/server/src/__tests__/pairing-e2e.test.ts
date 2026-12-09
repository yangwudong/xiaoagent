/**
 * Real cross-language end-to-end pairing (ADR-006): the compiled Rust agent (debug build) in
 * pairing mode, with stubbed LX06 CLIs on PATH (`ubus` records TTS so the test can "hear" the
 * code), against the real Node server. Then the agent must reconnect over pinned wss.
 *
 * Skipped automatically when the agent binary hasn't been built (`cargo build` in speaker-agent).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from '../app.js';
import { PairingSession, probe } from '../pairing/client.js';


const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const agentBin = path.join(repoRoot, 'packages/speaker-agent/target/debug/xiaoagent-speaker');
const stubs = path.join(here, 'fixtures/agent-stubs');
const hasAgent = fs.existsSync(agentBin);
if (!hasAgent && process.env.XA_REQUIRE_AGENT_E2E === '1') {
  throw new Error(`XA_REQUIRE_AGENT_E2E=1 but agent binary not found at ${agentBin}`);
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

async function waitFor<T>(fn: () => T | null | undefined | Promise<T | null | undefined>, ms = 8000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!hasAgent)('E2E pairing: Rust agent <-> Node server, then pinned wss', () => {
  let tmp: string;
  let ctx: AppContext;
  let agent: ChildProcess;
  let pairPort: number;
  let ttsLog: string;
  let cfgPath: string;
  let agentOut = '';

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-pair-e2e-'));
    ttsLog = path.join(tmp, 'tts.log');
    cfgPath = path.join(tmp, 'config.json');
    const httpPort = await freePort();
    const tlsPort = await freePort();
    pairPort = await freePort();
    ctx = await buildApp(
      {
        host: '127.0.0.1',
        port: httpPort,
        dataDir: tmp,
        publicBaseUrl: `http://127.0.0.1:${httpPort}`,
        adminPasswordEnv: 'test-password-123',
        maxSources: 10,
        cacheMaxMb: 64,
        allowPrivateNetworkDefault: true,
        webDistDir: null,
        localTestAudioDir: null,
        agentTlsPort: tlsPort,
        agentTlsPublicPort: tlsPort,
        pairPort,
      },
      { dbPath: path.join(tmp, 'db.sqlite'), startSources: false }
    );
    await ctx.app.listen({ host: '127.0.0.1', port: httpPort });

    agent = spawn(agentBin, [cfgPath], {
      env: {
        ...process.env,
        PATH: `${stubs}:${process.env.PATH}`,
        XA_TTS_LOG: ttsLog,
        XA_SN: '23948/E2ETEST01',
        XIAOAGENT_PAIR_PORT: String(pairPort),
        XIAOAGENT_STDERR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    agent.stderr!.on('data', (d) => (agentOut += d.toString()));
    await waitFor(() => probe('127.0.0.1', pairPort, 300));
  });

  afterAll(async () => {
    agent?.kill('SIGTERM');
    await ctx?.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('wrong code is rejected and burns that code (speaker announces failure)', async () => {
    const s = new PairingSession('127.0.0.1', 'XiaoAgent', pairPort);
    await s.open();
    const spoken = await waitFor(() => (fs.existsSync(ttsLog) ? fs.readFileSync(ttsLog, 'utf8') : null));
    const code = /配对码 (\d) (\d) (\d)，(\d) (\d) (\d)/.exec(spoken)!.slice(1).join('');
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    await expect(s.submitCode(wrong, () => ({ server_url: 'x', public_base_url: 'x', token: 'x', cert_sha256: 'x', device_id: 'x' }))).rejects.toMatchObject({
      code: 'E_BAD_CODE',
    });
    expect(fs.existsSync(cfgPath)).toBe(false);
    await waitFor(() => fs.readFileSync(ttsLog, 'utf8').includes('配对码错误'));
    fs.rmSync(ttsLog);
  });

  it('pairs with the spoken code via the HTTP API, writes 0600 config, then connects over pinned wss', async () => {
    const base = `http://127.0.0.1:${(ctx.app.server.address() as net.AddressInfo).port}`;
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-123' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const H = { 'Content-Type': 'application/json', Cookie: cookie };

    // LAN scan finds the speaker in pairing mode (no code is spoken by a scan)
    const scan = (await (await fetch(`${base}/api/pairing/scan`, { method: 'POST', headers: H, body: JSON.stringify({ subnet: '127.0.0.0/30' }) })).json()) as {
      speakers: Array<{ ip: string; model: string; snTail: string }>;
    };
    // Linux answers on all of 127.0.0.0/8 (the agent binds 0.0.0.0), macOS only on 127.0.0.1.
    expect(scan.speakers).toContainEqual(expect.objectContaining({ ip: '127.0.0.1', model: 'LX06', snTail: 'EST01' }));
    expect(fs.existsSync(ttsLog)).toBe(false);

    const start = (await (await fetch(`${base}/api/pairing/start`, { method: 'POST', headers: H, body: JSON.stringify({ ip: '127.0.0.1' }) })).json()) as {
      pairingId: string;
      speaker: { snTail: string };
    };
    expect(start.speaker.snTail).toBe('EST01');
    const spoken = await waitFor(() => (fs.existsSync(ttsLog) ? fs.readFileSync(ttsLog, 'utf8') : null));
    const code = /配对码 (\d) (\d) (\d)，(\d) (\d) (\d)/.exec(spoken)!.slice(1).join('');

    const info = (await (await fetch(`${base}/api/pairing/info`, { headers: H })).json()) as { certSha256: string; wssUrl: string };
    const confirm = await fetch(`${base}/api/pairing/confirm`, { method: 'POST', headers: H, body: JSON.stringify({ pairingId: start.pairingId, code, name: '客厅' }) });
    const confirmBody = (await confirm.json()) as { ok?: boolean; deviceId: string; error?: string };
    expect(confirmBody.error).toBeUndefined();
    expect(confirm.status).toBe(200);
    const device = { id: confirmBody.deviceId };

    await waitFor(() => fs.existsSync(cfgPath), 3000).catch(() => {
      throw new Error(`agent did not write config. agent log:\n${agentOut}`);
    });
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(cfg.server_url).toBe(info.wssUrl);
    expect(cfg.cert_sha256).toBe(info.certSha256);
    expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600);

    // Agent proceeds to connect over wss with the pinned cert
    const adapter = await waitFor(() => {
      const a = ctx.gateway.getAdapter(device.id);
      return a?.isOnline() ? a : null;
    }, 10_000);
    expect(adapter.isSecure()).toBe(true);
    const devices = (await (await fetch(`${base}/api/devices`, { headers: H })).json()) as {
      devices: Array<{ id: string; sn: string; player: { online: boolean; telemetry?: { secure?: boolean } } }>;
    };
    const d = devices.devices.find((x) => x.id === device.id)!;
    expect(d.sn).toBe('23948/E2ETEST01');
    expect(d.player.online).toBe(true);
    expect(d.player.telemetry?.secure).toBe(true);

    // Pairing port is closed once paired
    expect(await probe('127.0.0.1', pairPort, 300)).toBeNull();

    // Deleting the device unpairs the agent: config removed, agent exits for supervise to restart
    const del = (await (await fetch(`${base}/api/devices/${device.id}`, { method: 'DELETE', headers: { Cookie: cookie } })).json()) as {
      unpaired: boolean;
    };
    if (!del.unpaired) throw new Error(`unpair failed. agent log:\n${agentOut}`);
    await waitFor(() => !fs.existsSync(cfgPath));
    await waitFor(() => agent.exitCode !== null, 5000);
  }, 30_000);
});
