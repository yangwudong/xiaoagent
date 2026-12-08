import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from '../app.js';
import { FakeAgent } from '../testing/fake-agent.js';

describe('End-to-End Integration: Auth, 2 Independent FakeAgents, Voice Playback & Reconciliation', () => {
  let ctx: AppContext;
  let tmpDir: string;
  let serverPort: number;
  let audioUpstream: http.Server;
  let audioPort: number;
  const audioBytes = Buffer.alloc(4096, 0x55);

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xl-e2e-'));

    audioUpstream = http.createServer((req, res) => {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      const s = m ? Number(m[1]) : 0;
      const e = m && m[2] ? Number(m[2]) : audioBytes.length - 1;
      res.writeHead(m ? 206 : 200, {
        'Content-Type': 'audio/mpeg',
        'Accept-Ranges': 'bytes',
        'Content-Length': e - s + 1,
        ...(m ? { 'Content-Range': `bytes ${s}-${e}/${audioBytes.length}` } : {}),
      });
      res.end(audioBytes.subarray(s, e + 1));
    });
    await new Promise<void>((r) => audioUpstream.listen(0, '127.0.0.1', r));
    audioPort = (audioUpstream.address() as { port: number }).port;

    ctx = await buildApp(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: tmpDir,
        publicBaseUrl: 'http://127.0.0.1:0',
        adminPasswordEnv: null, // tests random initial password + forced change!
        maxSources: 10,
        cacheMaxMb: 128,
        allowPrivateNetworkDefault: true,
        webDistDir: null,
        localTestAudioDir: null,
      },
      { dbPath: path.join(tmpDir, 'test.db'), startSources: true, pauseReleaseMs: 400 }
    );

    const addr = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    serverPort = new URL(addr).port ? Number(new URL(addr).port) : 3000;
    // Patch publicBaseUrl on playerManager via re-init? Simpler: update config before listen — wait:
    // Let's check actual server address and verify stream URL works!
  });

  afterAll(async () => {
    await ctx.shutdown();
    await new Promise<void>((r) => audioUpstream.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces mandatory auth + initial password change, binds 2 independent speakers, rejects SN mismatch, and plays via mock LX source', async () => {
    const base = `http://127.0.0.1:${serverPort}`;

    // 1. Unauthenticated access rejected; /healthz allowed
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/api/devices`)).status).toBe(401);

    // 2. Login with generated initial password -> mustChangePassword blocks /api/devices with 428
    expect(ctx.generatedInitialPassword).toBeTruthy();
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ctx.generatedInitialPassword }),
    });
    expect(loginRes.status).toBe(200);
    const cookieHeader = loginRes.headers.get('set-cookie')!.split(';')[0];

    expect(
      (await fetch(`${base}/api/devices`, { headers: { Cookie: cookieHeader } })).status
    ).toBe(428);

    // 3. Change password -> now /api/devices returns 200
    const chgRes = await fetch(`${base}/api/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        oldPassword: ctx.generatedInitialPassword,
        newPassword: 'TestAdminPass123!',
      }),
    });
    expect(chgRes.status).toBe(200);

    // 4. Create 2 independent devices
    const createDev = async (name: string) => {
      const r = await fetch(`${base}/api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: JSON.stringify({ name }),
      });
      expect(r.status).toBe(201);
      return (await r.json()) as { device: { id: string }; token: string };
    };
    const bedroom = await createDev('次卧');
    const living = await createDev('客厅');

    // 5. Reject bad token, unsupported proto, and SN mismatch
    const wsUrl = `ws://127.0.0.1:${serverPort}/agent/ws`;
    const badTokenAgent = new FakeAgent({ url: wsUrl, token: 'wrong', sn: 'SN-X' });
    await expect(badTokenAgent.connect()).rejects.toThrow(/403/);

    const badProtoAgent = new FakeAgent({ url: wsUrl, token: bedroom.token, sn: 'SN-1', proto: 99 });
    await expect(badProtoAgent.connect()).rejects.toThrow(/E_UNSUPPORTED_PROTO/);

    // Connect both valid speakers
    const agentBedroom = new FakeAgent({ url: wsUrl, token: bedroom.token, sn: '12345/BEDROOM' });
    const agentLiving = new FakeAgent({ url: wsUrl, token: living.token, sn: '12345/LIVING' });
    await agentBedroom.connect();
    await agentLiving.connect();

    // Another agent with bedroom's token but wrong SN must be rejected!
    const rogueAgent = new FakeAgent({ url: wsUrl, token: bedroom.token, sn: '12345/ROGUE' });
    await expect(rogueAgent.connect()).rejects.toThrow(/E_SN_MISMATCH/);

    // 6. Import mock LX source script
    const lxScript = `/*
 * @name E2EMockSource
 * @version 1.0.0
 * @author test
 */
const { EVENT_NAMES, on, send } = globalThis.lx;
on(EVENT_NAMES.request, async () => 'http://127.0.0.1:${audioPort}/song.mp3');
send(EVENT_NAMES.inited, {
  sources: { kw: { type: 'music', actions: ['musicUrl'], qualitys: ['320k', '128k'] } }
});
`;
    const srcRes = await fetch(`${base}/api/sources/lx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ script: lxScript }),
    });
    expect(srcRes.status).toBe(201);

    // 7. Play a track on bedroom via API; verify living room stays idle!
    const playRes = await fetch(`${base}/api/devices/${bedroom.device.id}/play`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        track: {
          id: 'song-1',
          platform: 'kw',
          title: '晴天',
          artist: '周杰伦',
          durationSec: 269,
          qualities: ['320k'],
          rawMeta: { songmid: 'song-1' },
        },
      }),
    });
    expect(playRes.status).toBe(200);

    // Wait briefly for async resolve + play_music RPC + FakeAgent auto status:1
    await new Promise((r) => setTimeout(r, 250));

    const playCmd = agentBedroom.receivedCommands.find((c) => c.cmd === 'play_music');
    expect(playCmd).toBeTruthy();
    expect(agentLiving.receivedCommands.filter((c) => c.cmd === 'play_music')).toHaveLength(0);

    const devsAfter = (await (
      await fetch(`${base}/api/devices`, { headers: { Cookie: cookieHeader } })
    ).json()) as { devices: Array<{ id: string; player: { phase: string; online: boolean } }> };

    const bedState = devsAfter.devices.find((d) => d.id === bedroom.device.id)!;
    const livState = devsAfter.devices.find((d) => d.id === living.device.id)!;
    expect(bedState.player.online).toBe(true);
    expect(bedState.player.phase).toBe('playing');
    expect(livState.player.online).toBe(true);
    expect(livState.player.phase).toBe('idle');

    // 8. Voice control "暂停一下" on bedroom while active -> pauses bedroom only
    agentBedroom.emitInstruction({
      header: { dialog_id: 'd-pause', id: 'i-p1', namespace: 'SpeechRecognizer', name: 'RecognizeResult' },
      payload: { is_final: true, results: [{ text: '暂停一下' }] },
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(
      agentBedroom.receivedCommands.some((c) => c.cmd === 'play_op' && c.params.action === 'pause')
    ).toBe(true);

    // 8b. Long pause releases the speaker player (pauseReleaseMs=400 in this test), keeps queue,
    //     and resume re-pushes a fresh URL and seeks back to the paused position.
    agentBedroom.emitPlayStatus({ ...agentBedroom.status, status: 2, positionMs: 22_286 });
    await new Promise((r) => setTimeout(r, 700));
    const stopCmd = agentBedroom.receivedCommands.find((c) => c.cmd === 'play_op' && c.params.action === 'stop');
    expect(stopCmd).toBeTruthy();
    const relState = (await (
      await fetch(`${base}/api/devices`, { headers: { Cookie: cookieHeader } })
    ).json()) as { devices: Array<{ id: string; player: { phase: string; alert: string | null; queue: unknown[] } }> };
    const bedRel = relState.devices.find((d) => d.id === bedroom.device.id)!;
    expect(bedRel.player.phase).toBe('paused');
    expect(bedRel.player.queue).toHaveLength(1);
    expect(bedRel.player.alert).toContain('00:22');

    const pushesBefore = agentBedroom.receivedCommands.filter((c) => c.cmd === 'play_music').length;
    const resumeRes = await fetch(`${base}/api/devices/${bedroom.device.id}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ action: 'resume' }),
    });
    expect(resumeRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 400));
    expect(agentBedroom.receivedCommands.filter((c) => c.cmd === 'play_music').length).toBe(pushesBefore + 1);
    const seekCmd = agentBedroom.receivedCommands.filter((c) => c.cmd === 'seek').at(-1);
    expect(seekCmd?.params).toEqual({ positionMs: 22_286 });

    // 9. Non-music utterance on living room -> ignored (zero control/playback commands sent)
    const nonProbeCmds = () => agentLiving.receivedCommands.filter((c) => c.cmd !== 'get_status').length;
    const livingCmdsBefore = nonProbeCmds();
    agentLiving.emitInstruction({
      header: { dialog_id: 'd-w', id: 'i-w1', namespace: 'SpeechRecognizer', name: 'RecognizeResult' },
      payload: { is_final: true, results: [{ text: '今天天气怎么样' }] },
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(nonProbeCmds()).toBe(livingCmdsBefore);

    await agentBedroom.disconnect();
    await agentLiving.disconnect();
  });
});
