import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { answer, cleanForSpeech, loadAiConfig, personaPrompt, SentenceSplitter, type AiConfig } from '../ai/huajuan.js';

type Handler = (body: { model: string; messages: Array<{ role: string; content?: string }>; tools?: unknown[] }) => string[] | { status: number };

describe('花卷 AI chat (ADR-007)', () => {
  let server: http.Server;
  let port: number;
  let handler: Handler = () => [];
  const requests: Array<{ model: string; tools: boolean; messages: Array<{ role: string; content?: string }> }> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        const body = JSON.parse(raw);
        requests.push({ model: body.model, tools: Boolean(body.tools), messages: body.messages });
        if (req.headers.authorization !== 'Bearer test-key') {
          res.writeHead(401).end('bad key');
          return;
        }
        const out = handler(body);
        if (!Array.isArray(out)) {
          res.writeHead(out.status).end('boom');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const chunk of out) res.write(`data: ${chunk}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const cfg = (over: Partial<AiConfig> = {}): AiConfig => ({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test-key',
    model: 'main',
    fallbackModel: 'backup',
    triggerPrefix: '请',
    tavilyApiKey: null,
    ...over,
  });
  const text = (s: string) => JSON.stringify({ choices: [{ delta: { content: s } }] });

  it('loads config only when base url + key are set; defaults model, fallback and prefix', () => {
    expect(loadAiConfig({})).toBeNull();
    expect(loadAiConfig({ AI_BASE_URL: 'http://gw:3425/v1/' })).toBeNull();
    const c = loadAiConfig({ AI_BASE_URL: 'http://gw:3425/v1/', AI_API_KEY: 'k' })!;
    expect(c.baseUrl).toBe('http://gw:3425/v1');
    expect(c.model).toContain('claude-haiku-4-5');
    expect(c.fallbackModel).toBe('auto/deepseek-v4.1-flash');
    expect(c.triggerPrefix).toBe('请');
    expect(c.tavilyApiKey).toBeNull();
    expect(loadAiConfig({ AI_BASE_URL: 'http://gw/v1', AI_API_KEY: 'k', AI_FALLBACK_MODEL: 'none' })!.fallbackModel).toBeNull();
  });

  it('persona carries name, principles and voice constraints', () => {
    const p = personaPrompt(new Date('2026-12-09T08:00:00Z'));
    expect(p).toContain('花卷');
    expect(p).toContain('不是客服');
    expect(p).toContain('不要 markdown');
    expect(p).toContain('要不要细说');
    expect(p).toContain('2026');
    expect(personaPrompt(new Date(), '', '豆包')).toContain('你叫「豆包」');
  });

  it('splits streamed text into speakable sentences early and strips markdown/urls/emoji', () => {
    const out: string[] = [];
    const sp = new SentenceSplitter((s) => out.push(s));
    for (const ch of '**结论**：蓝光波长短，被空气散射得最多。所以天空看起来是蓝的😄 详见 https://x.y/z') sp.push(ch);
    sp.flush();
    expect(out).toEqual(['结论：蓝光波长短，被空气散射得最多。', '所以天空看起来是蓝的 详见']);
    expect(cleanForSpeech('- 第一点\n2. 第二点')).toBe('第一点 第二点');
  });

  it('streams an answer sentence by sentence', async () => {
    handler = () => [text('嗯，'), text('因为蓝光'), text('散射最强。'), text('要不要细说？')];
    const said: string[] = [];
    const full = await answer(cfg(), { history: [], question: '天空为什么是蓝的', onSentence: (s) => said.push(s), signal: new AbortController().signal });
    expect(said).toEqual(['嗯，因为蓝光散射最强。', '要不要细说？']);
    expect(full).toBe('嗯，因为蓝光散射最强。要不要细说？');
    expect(requests.at(-1)!.tools).toBe(false); // no tavily key -> no tools offered
    expect(requests.at(-1)!.messages[0].content).toContain('花卷');
  });

  it('falls back to the backup model when the main model errors before speaking', async () => {
    requests.length = 0;
    handler = (b) => (b.model === 'main' ? { status: 502 } : [text('备用模型回答。')]);
    const said: string[] = [];
    await answer(cfg(), { history: [], question: 'x', onSentence: (s) => said.push(s), signal: new AbortController().signal });
    expect(requests.map((r) => r.model)).toEqual(['main', 'backup']);
    expect(said).toEqual(['备用模型回答。']);
  });

  it('executes web_search tool calls (via Tavily) and feeds results back', async () => {
    requests.length = 0;
    let round = 0;
    handler = () => {
      round++;
      if (round === 1) {
        return [
          JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'web_search', arguments: '{"query":"杭州' } }] } }] }),
          JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '天气"}' } }] } }] }),
        ];
      }
      return [text('杭州今天小雨，十二度。')];
    };
    // Tavily is external; point it at an unroutable key and assert the tool result is fed back
    const said: string[] = [];
    await answer(cfg({ tavilyApiKey: 'tvly-invalid' }), { history: [], question: '今天杭州天气', onSentence: (s) => said.push(s), signal: new AbortController().signal });
    expect(requests[0].tools).toBe(true);
    const toolMsg = requests[1].messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toMatch(/搜索失败|摘要|没有搜到/);
    expect(said).toEqual(['杭州今天小雨，十二度。']);
  });
});
