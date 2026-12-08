import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { type AddressInfo } from 'ws';
import { PROTOCOL_VERSION } from '@xiaoagent/protocol';
import { AppDatabase } from '../db/index.js';
import { DeviceGateway } from '../device/gateway.js';

/**
 * Long-lived connection hygiene: the gateway must detect a silent (half-open) agent link and
 * drop it, and agent `log` events must land in the server log (speaker keeps no logs on flash).
 */
describe('Agent gateway liveness & log shipping', () => {
  let tmpDir: string;
  let db: AppDatabase;
  let gateway: DeviceGateway;
  let server: http.Server;
  let port: number;
  const logs: string[] = [];

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-gw-'));
    db = new AppDatabase(path.join(tmpDir, 'gw.db'));
    const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
    gateway = new DeviceGateway(db, log, 400);
    server = http.createServer();
    server.on('upgrade', (req, socket, head) => gateway.handleUpgrade(req, socket, head));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    gateway.close();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function connectRaw(token: string, sn: string, localIp?: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent/ws`, {
      headers: { Authorization: `Bearer ${token}` },
      autoPong: false, // simulate a frozen peer that never answers anything
    });
    const welcomed = new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (d) => {
        if (JSON.parse(d.toString()).type === 'welcome') resolve();
      });
    });
    ws.once('open', () =>
      ws.send(
        JSON.stringify({
          type: 'hello',
          proto: PROTOCOL_VERSION,
          sn,
          model: 'LX06',
          rom: '1.94.13',
          agentVersion: '0.2.0',
          bootId: 'b1',
          t: 0,
          status: { status: 0 },
          ...(localIp ? { localIp } : {}),
        })
      )
    );
    return { ws, welcomed };
  }

  it('terminates a silent agent after the idle timeout and marks it offline', async () => {
    const { device, plaintextToken: token } = db.createDevice('次卧', ['320k', '128k']);
    const { ws, welcomed } = connectRaw(token, 'SN/LIVENESS', '10.20.30.208');
    await welcomed;
    const adapter = gateway.getAdapter(device.id)!;
    expect(adapter.isOnline()).toBe(true);
    expect(adapter.getTelemetry().remoteIp).toBe('10.20.30.208'); // reported localIp wins

    const closed = new Promise<void>((r) => ws.once('close', () => r()));
    await closed; // agent sends nothing -> server must cut it (idle timeout 400ms in this test)
    expect(adapter.isOnline()).toBe(false);
    expect(logs.some((l) => l.includes('dropping dead connection'))).toBe(true);
  });

  it('keeps a chatty agent alive and forwards its log events to the server log', async () => {
    const { device, plaintextToken: token } = db.createDevice('客厅', ['320k', '128k']);
    const { ws, welcomed } = connectRaw(token, 'SN/CHATTY');
    await welcomed;
    const adapter = gateway.getAdapter(device.id)!;

    // Agent pings every 150ms (< 400ms idle timeout) for ~1s -> must stay connected
    const pinger = setInterval(() => ws.ping(), 150);
    ws.send(
      JSON.stringify({ type: 'event', seq: 1, t: 1, event: 'log', data: { level: 'warn', msg: 'pong timeout (>45s)' } })
    );
    await new Promise((r) => setTimeout(r, 1000));
    clearInterval(pinger);
    expect(adapter.isOnline()).toBe(true);
    expect(logs.some((l) => l.includes(`[agent:${device.id}] pong timeout (>45s)`))).toBe(true);
    ws.close();
  });
});
