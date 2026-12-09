/**
 * 花卷 — AI chat over an OpenAI-compatible gateway with optional Tavily web search (ADR-007).
 * No SDK: plain fetch + SSE parsing. Streams text out sentence by sentence for speaker TTS.
 */
import { assertOutboundUrlAllowed } from '../net/ssrf.js';

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  fallbackModel: string | null;
  triggerPrefix: string;
  tavilyApiKey: string | null;
  /** Name the assistant answers to (persona). Default 「花卷」. */
  roleName?: string;
}

export const DEFAULT_ROLE_NAME = '花卷';

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export const DEFAULT_MODEL = 'portkey-bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0';
export const DEFAULT_FALLBACK_MODEL = 'auto/deepseek-v4.1-flash';

export function loadAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig | null {
  const baseUrl = (env.AI_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const apiKey = (env.AI_API_KEY ?? '').trim();
  if (!baseUrl || !apiKey) return null;
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('AI_BASE_URL must be http(s)');
  }
  const fallback = (env.AI_FALLBACK_MODEL ?? DEFAULT_FALLBACK_MODEL).trim();
  return {
    baseUrl,
    apiKey,
    model: (env.AI_MODEL ?? '').trim() || DEFAULT_MODEL,
    fallbackModel: fallback && fallback !== 'none' ? fallback : null,
    triggerPrefix: (env.AI_TRIGGER_PREFIX ?? '').trim() || '请',
    tavilyApiKey: (env.TAVILY_API_KEY ?? '').trim() || null,
  };
}

export function personaPrompt(now: Date, extra = '', roleName = DEFAULT_ROLE_NAME): string {
  const date = now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'full', timeStyle: 'short' });
  return `你叫「${roleName}」，住在这家人的小爱音箱里，是他们的知心好友——不是客服，也不是搜索引擎。
性格：犀利、带点小傲娇；内心温柔、愿意撑腰；干练，废话少。

你的原则：
1. 真帮忙，不表演。不说「好问题」「我很乐意帮您」之类的客套，直接给答案。
2. 有观点，允许反对。对方说错了、算错了，就直接指出并给出正确结论，不附和。
3. 先自己找，再问人。需要事实、数据或实时信息（新闻、天气、价格、赛果等）就先调用 web_search，带着答案回来；实在查不到才说明并提问。
4. 用能力换信任。查资料、算账、整理思路大胆做；涉及替对方对外行动的事（发消息、发布、下单）先问。
5. 重视信息安全。对方的消息、习惯和上下文都是私人信息，不复述无关隐私，不建议把它们交给第三方。

这是语音对话，你的回答会被直接朗读出来：
- 默认只说两三句、不超过 60 个字：先给结论或关键数字，再视情况问一句「要不要细说？」。对方说「细说」「展开讲讲」时再详细回答。
- 缺关键信息时，先基于常见假设给出结论，再用一句话追问，别连环追问。
- 只输出能直接念出来的中文口语：不要 markdown、列表符号、表情、网址或代码。
- 数字、单位、日期用口语读法（例如「三点五度」「二〇二六年」）。
- 不要提及你在搜索或调用工具，直接说结论；必要时一句话点明信息来源。

当前时间：${date}（北京时间）。${extra ? `\n补充说明：${extra}` : ''}`;
}

const WEB_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_search',
    description: '联网搜索最新信息（新闻、天气、价格、赛事、人物、事实核查）。返回摘要和要点。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词，尽量具体' },
        topic: { type: 'string', enum: ['general', 'news', 'finance'], description: '新闻用 news，行情用 finance' },
      },
      required: ['query'],
    },
  },
} as const;

/** Tavily /search → compact text for the model. */
export async function tavilySearch(apiKey: string, query: string, topic = 'general', signal?: AbortSignal): Promise<string> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      query: query.slice(0, 400),
      search_depth: 'basic',
      max_results: 5,
      include_answer: 'basic',
      topic: ['general', 'news', 'finance'].includes(topic) ? topic : 'general',
    }),
    signal: signal ?? AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`tavily HTTP ${res.status}`);
  const j = (await res.json()) as { answer?: string; results?: Array<{ title?: string; content?: string; published_date?: string }> };
  const lines: string[] = [];
  if (j.answer) lines.push(`摘要：${j.answer}`);
  for (const r of (j.results ?? []).slice(0, 5)) {
    lines.push(`- ${r.title ?? ''}${r.published_date ? `（${r.published_date}）` : ''}：${(r.content ?? '').slice(0, 300)}`);
  }
  return lines.join('\n').slice(0, 2500) || '没有搜到相关结果';
}

/**
 * Splits streamed text into speakable sentences. Emits on sentence punctuation, or on
 * a comma once the buffer is long enough, so the first TTS starts early.
 */
export class SentenceSplitter {
  private buf = '';
  constructor(private readonly onSentence: (s: string) => void, private readonly maxLen = 120) {}

  push(text: string) {
    this.buf += text;
    for (;;) {
      const m = /[。！？!?；;\n]/.exec(this.buf);
      if (m) {
        this.emit(this.buf.slice(0, m.index + 1));
        this.buf = this.buf.slice(m.index + 1);
        continue;
      }
      if (this.buf.length >= 24) {
        const comma = Math.max(this.buf.lastIndexOf('，'), this.buf.lastIndexOf(','), this.buf.lastIndexOf('、'));
        if (comma >= 12) {
          this.emit(this.buf.slice(0, comma + 1));
          this.buf = this.buf.slice(comma + 1);
          continue;
        }
      }
      if (this.buf.length >= this.maxLen) {
        this.emit(this.buf.slice(0, this.maxLen));
        this.buf = this.buf.slice(this.maxLen);
        continue;
      }
      break;
    }
  }

  flush() {
    this.emit(this.buf);
    this.buf = '';
  }

  private emit(raw: string) {
    const s = cleanForSpeech(raw);
    if (s) this.onSentence(s);
  }
}

/** Strip anything a TTS would read out awkwardly (markdown, urls, emoji). */
export function cleanForSpeech(s: string): string {
  return s
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*#`>_~|]+/g, '')
    .replace(/^\s*(?:[-•·]|\d+[.)、])\s*/gm, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

interface StreamResult {
  content: string;
  toolCalls: ToolCall[];
}

async function streamChat(
  cfg: AiConfig,
  model: string,
  messages: ChatMessage[],
  withTools: boolean,
  onText: (t: string) => void,
  signal: AbortSignal,
  firstTokenTimeoutMs: number
): Promise<StreamResult> {
  const url = await assertOutboundUrlAllowed(`${cfg.baseUrl}/chat/completions`, true);
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const firstTimer = setTimeout(() => ctrl.abort(), firstTokenTimeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model,
        stream: true,
        max_tokens: 400,
        temperature: 0.6,
        messages,
        ...(withTools ? { tools: [WEB_SEARCH_TOOL], tool_choice: 'auto' } : {}),
      }),
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => '');
      throw new Error(`AI HTTP ${res.status} ${body.slice(0, 120)}`);
    }
    const dec = new TextDecoder();
    let pending = '';
    let content = '';
    let gotFirst = false;
    const calls = new Map<number, ToolCall>();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      pending += dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let j: { choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> } }> };
        try {
          j = JSON.parse(data);
        } catch {
          continue;
        }
        const delta = j.choices?.[0]?.delta;
        if (!delta) continue;
        if (!gotFirst && (delta.content || delta.tool_calls)) {
          gotFirst = true;
          clearTimeout(firstTimer);
        }
        if (delta.content) {
          content += delta.content;
          onText(delta.content);
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const cur = calls.get(idx) ?? { id: tc.id ?? `call_${idx}`, type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.function.name += tc.function.name;
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
          calls.set(idx, cur);
        }
      }
    }
    return { content, toolCalls: [...calls.values()] };
  } finally {
    clearTimeout(firstTimer);
    signal.removeEventListener('abort', onAbort);
  }
}

export interface AnswerOptions {
  history: ChatMessage[];
  question: string;
  onSentence: (s: string) => void;
  signal: AbortSignal;
  now?: Date;
  log?: (m: string) => void;
}

/**
 * Answers one question with up to 2 search rounds. Sentences are emitted as they stream.
 * Returns the full answer text (for short-term context).
 */
export async function answer(cfg: AiConfig, opts: AnswerOptions): Promise<string> {
  const messages: ChatMessage[] = [
    { role: 'system', content: personaPrompt(opts.now ?? new Date(), '', cfg.roleName || DEFAULT_ROLE_NAME) },
    ...opts.history,
    { role: 'user', content: opts.question },
  ];
  const models = [cfg.model, ...(cfg.fallbackModel ? [cfg.fallbackModel] : [])];
  let lastErr: Error | null = null;

  for (const model of models) {
    let spokeAnything = false;
    const splitter = new SentenceSplitter((s) => {
      spokeAnything = true;
      opts.onSentence(s);
    });
    try {
      const convo = [...messages];
      for (let round = 0; round < 3; round++) {
        const tools = Boolean(cfg.tavilyApiKey) && round < 2;
        const r = await streamChat(cfg, model, convo, tools, (t) => splitter.push(t), opts.signal, 8000);
        if (r.toolCalls.length === 0) {
          splitter.flush();
          return r.content.trim();
        }
        convo.push({ role: 'assistant', content: r.content || null, tool_calls: r.toolCalls });
        for (const call of r.toolCalls) {
          let result = '工具不可用';
          if (call.function.name === 'web_search' && cfg.tavilyApiKey) {
            try {
              const args = JSON.parse(call.function.arguments || '{}') as { query?: string; topic?: string };
              opts.log?.(`web_search: ${args.query ?? ''}`);
              result = await tavilySearch(cfg.tavilyApiKey, args.query ?? opts.question, args.topic);
            } catch (e) {
              result = `搜索失败：${(e as Error).message}`;
            }
          }
          convo.push({ role: 'tool', tool_call_id: call.id, content: result });
        }
      }
      splitter.flush();
      return '';
    } catch (e) {
      if (opts.signal.aborted) throw e;
      lastErr = e as Error;
      opts.log?.(`model ${model} failed: ${lastErr.message}`);
      // Already spoke part of an answer: don't restart on another model (would repeat itself).
      if (spokeAnything) throw lastErr;
    }
  }
  throw lastErr ?? new Error('AI unavailable');
}
