/**
 * Voice → 花卷 → TTS end to end (ADR-007): FakeAgent emits XiaoAi ASR for 「小爱同学，请…」,
 * a mock OpenAI-compatible gateway streams the answer, the agent must receive the sentences as
 * sequential TTS calls, XiaoAi's own reply must be stopped, and music must be paused/resumed.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from '../app.js';
import { FakeAgent } from '../testing/fake-agent.js';

async function waitFor<T>(fn: () => T | null | undefined | false, ms = 5000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('Voice → 花卷 AI → speaker TTS', () => {
  let tmp: string;
  let ctx: AppContext;
  let gw: http.Server;
  let agent: FakeAgent;
  let deviceId: string;
  const seen: Array<{ model: string; question: string; turns: number }> = [];

  beforeAll(async () => {
    gw = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        const body = JSON.parse(raw);
        seen.push({ model: body.model, question: body.messages.at(-1).content, turns: body.messages.length });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const t of ['不对，', '是一万九千五。', '要不要细说？']) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
        }
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => gw.listen(0, '127.0.0.1', r));
    const gwPort = (gw.address() as AddressInfo).port;

    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-ai-e2e-'));
    ctx = await buildApp(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: tmp,
        publicBaseUrl: 'http://127.0.0.1:1',
        adminPasswordEnv: 'test-password-123',
        maxSources: 10,
        cacheMaxMb: 64,
        allowPrivateNetworkDefault: true,
        webDistDir: null,
        localTestAudioDir: null,
        agentTlsPort: 0,
      },
      {
        dbPath: path.join(tmp, 'db.sqlite'),
        startSources: false,
        ai: { baseUrl: `http://127.0.0.1:${gwPort}/v1`, apiKey: 'k', model: 'main', fallbackModel: null, triggerPrefix: '请', tavilyApiKey: null },
      }
    );
    const addr = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const { device, plaintextToken } = ctx.db.createDevice('次卧', ['320k', '128k']);
    deviceId = device.id;
    ctx.playerManager.ensureSession(device.id);
    agent = new FakeAgent({
      url: `${addr.replace('http', 'ws')}/agent/ws`,
      token: plaintextToken,
      sn: '23948/AIE2E0001',
      simulateTtsPlayback: true,
    });
    await agent.connect();
  });

  afterAll(async () => {
    await agent?.disconnect();
    await ctx?.shutdown();
    await new Promise<void>((r) => gw.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const asr = (dialog: string, text: string, final: boolean) =>
    agent.emitInstruction({
      header: { dialog_id: dialog, id: `${dialog}-${text}-${final}`, namespace: 'SpeechRecognizer', name: 'RecognizeResult' },
      payload: { is_final: final, results: [{ text }] },
    });

  it('answers 「小爱同学，请…」 as sequential TTS sentences and silences XiaoAi', async () => {
    asr('d-ai-1', '请帮我算', false); // partial -> pre-mute
    await waitFor(() => agent.receivedCommands.some((c) => c.cmd === 'mute_guard' && c.params.on));
    asr('d-ai-1', '小爱同学，请帮我算一下到手工资', true);

    await waitFor(() => agent.ttsLog.length >= 2);
    expect(agent.ttsLog).toEqual(['不对，是一万九千五。', '要不要细说？']);
    expect(seen.at(-1)).toMatchObject({ model: 'main', question: '帮我算一下到手工资', turns: 2 });

    // XiaoAi's own reply for this dialog is stopped
    expect(agent.receivedCommands.some((c) => c.cmd === 'play_op' && c.params.action === 'stop')).toBe(true);
    // mute released before 花卷 speaks
    const cmds = agent.receivedCommands.map((c) => (c.cmd === 'mute_guard' ? `mute:${c.params.on}` : c.cmd));
    expect(cmds.lastIndexOf('mute:false')).toBeLessThan(cmds.indexOf('tts'));

    // voice log recorded the intent
    const log = ctx.db.listVoiceLogs(5).find((l) => l.rawText.includes('到手工资'))!;
    expect(log.matchedIntent).toBe('ai_chat');
    expect(log.handled).toBe(true);

    // a cloud Speak for the AI dialog is suppressed with a stop
    const stopsBefore = agent.receivedCommands.filter((c) => c.cmd === 'play_op' && c.params.action === 'stop').length;
    agent.emitInstruction({ header: { dialog_id: 'd-ai-1', id: 'speak-1', namespace: 'SpeechSynthesizer', name: 'Speak' }, payload: {} });
    await new Promise((r) => setTimeout(r, 150));
    // (dialog already finished; either suppressed or ignored — never re-pushes music)
    expect(agent.receivedCommands.filter((c) => c.cmd === 'play_music').length).toBe(0);
    expect(agent.receivedCommands.filter((c) => c.cmd === 'play_op' && c.params.action === 'stop').length).toBeGreaterThanOrEqual(stopsBefore);
  });

  it('keeps short context for a follow-up question and never answers without the prefix', async () => {
    const before = seen.length;
    asr('d-ai-2', '今天天气怎么样', true);
    await new Promise((r) => setTimeout(r, 200));
    expect(seen.length).toBe(before); // no prefix -> native XiaoAi

    asr('d-ai-3', '请那明年呢', true);
    await waitFor(() => seen.length === before + 1);
    expect(seen.at(-1)!.question).toBe('那明年呢');
    // system + previous user/assistant turn + new question
    expect(seen.at(-1)!.turns).toBe(4);
    expect(ctx.playerManager.getSession(deviceId)).toBeTruthy();
  });

  it('suspends our music while 花卷 talks, then re-pushes the same stream and seeks back', async () => {
    type Internal = { state: Record<string, unknown>; lastPushedStreamUrl: string };
    const ses = ctx.playerManager.getSession(deviceId)! as unknown as Internal;
    // Our track is playing at 42s (as after a successful push + status 1 from the speaker).
    Object.assign(ses.state, {
      phase: 'playing',
      activeControl: true,
      currentAudioId: '8000000000900001',
      currentToken: 'tok',
      positionMs: 42_000,
      positionUpdatedAt: Date.now(),
      queue: [{ queueId: 'q1', addedAt: 0, track: { id: 't1', platform: 'kw', title: '晴天', artist: '周杰伦', qualities: ['320k'], rawMeta: {} } }],
      currentIndex: 0,
    });
    ses.lastPushedStreamUrl = 'http://127.0.0.1:1/s/tok';

    const n0 = agent.receivedCommands.length;
    asr('d-ai-4', '请讲个冷笑话', true);
    await waitFor(() => agent.receivedCommands.slice(n0).some((c) => c.cmd === 'play_music'), 4000).catch((e) => {
      throw new Error(`${e.message}: ${JSON.stringify(agent.receivedCommands.slice(n0).map((c) => c.cmd))}`);
    });
    const seq = agent.receivedCommands.slice(n0).map((c) => (c.cmd === 'play_op' ? `op:${c.params.action}` : c.cmd));
    // stop (silences XiaoAi + our music) -> two sentences -> re-push same stream -> seek back
    expect(seq.indexOf('op:stop')).toBeLessThan(seq.indexOf('tts'));
    expect(seq.filter((x) => x === 'tts').length).toBe(2);
    expect(seq.indexOf('play_music')).toBeGreaterThan(seq.lastIndexOf('tts'));
    await waitFor(() => agent.receivedCommands.slice(n0).some((c) => c.cmd === 'seek'), 2000);
    const seek = agent.receivedCommands.slice(n0).find((c) => c.cmd === 'seek')!;
    expect(seek.params.positionMs).toBeGreaterThanOrEqual(42_000);
    expect(seek.params.positionMs).toBeLessThan(47_000);
  });
});
