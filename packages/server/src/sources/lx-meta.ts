export interface LxScriptMeta {
  name: string;
  description: string;
  author: string;
  homepage: string;
  version: string;
}

const MAX_LENGTHS: Record<keyof LxScriptMeta, number> = {
  name: 48,
  description: 120,
  author: 64,
  homepage: 1024,
  version: 36,
};

/**
 * Parses LX Music custom source JSDoc header comment (`/* ... * /`).
 */
export function parseLxScriptMeta(scriptRaw: string): LxScriptMeta {
  const headerMatch = /^\/\*[\s\S]+?\*\//.exec(scriptRaw.trimStart());
  if (!headerMatch) {
    throw new Error('无效的洛雪自定义源文件：缺少头部注释块 /* ... */');
  }
  const meta: LxScriptMeta = {
    name: '',
    description: '',
    author: '',
    homepage: '',
    version: '',
  };
  const lineRx = /^\s*\*?\s*@(\w+)\s+(.+)$/;
  for (const line of headerMatch[0].split(/\r?\n/)) {
    const m = lineRx.exec(line);
    if (!m) continue;
    const key = m[1] as keyof LxScriptMeta;
    if (!(key in MAX_LENGTHS)) continue;
    let val = m[2].trim();
    const maxLen = MAX_LENGTHS[key];
    if (val.length > maxLen) val = val.slice(0, maxLen) + '...';
    meta[key] = val;
  }
  if (!meta.name) {
    meta.name = `lx_source_${Date.now()}`;
  }
  return meta;
}
