/** "测试连接" for the AI settings card (ADR-008): list models + one tiny completion. */
import { assertOutboundUrlAllowed } from '../net/ssrf.js';

export interface AiProbeResult {
  ok: boolean;
  latencyMs?: number;
  models?: string[];
  error?: string;
}

export async function testAiConnection(opts: { baseUrl: string; apiKey: string; model: string }): Promise<AiProbeResult> {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` };
  try {
    const u = new URL(opts.baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'Base URL 必须是 http(s)' };
  } catch {
    return { ok: false, error: 'Base URL 格式不正确' };
  }
  let models: string[] | undefined;
  try {
    const url = await assertOutboundUrlAllowed(`${opts.baseUrl}/models`, true);
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(6000) });
    if (res.status === 401 || res.status === 403) return { ok: false, error: `Key 被拒绝（HTTP ${res.status}）` };
    if (res.ok) {
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      models = (body.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x)).slice(0, 300);
    }
  } catch (e) {
    return { ok: false, error: `连不上网关：${(e as Error).message}` };
  }
  if (!opts.model) return { ok: true, models };
  const t0 = Date.now();
  try {
    const url = await assertOutboundUrlAllowed(`${opts.baseUrl}/chat/completions`, true);
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: opts.model, max_tokens: 8, messages: [{ role: 'user', content: '回复「好」' }] }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const t = (await res.text()).slice(0, 160);
      return { ok: false, models, error: `模型 ${opts.model} 调用失败：HTTP ${res.status} ${t}` };
    }
    await res.json();
    return { ok: true, latencyMs: Date.now() - t0, models };
  } catch (e) {
    return { ok: false, models, error: `模型 ${opts.model} 调用失败：${(e as Error).message}` };
  }
}
