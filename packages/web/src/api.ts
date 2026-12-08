export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export async function api<T = unknown>(
  url: string,
  options: RequestInit = {}
): Promise<T> {
  const headers: Record<string, string> = {};
  if (!(options.body instanceof FormData) && options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: { ...headers, ...(options.headers as Record<string, string> | undefined) },
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const rawErr =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new ApiError(res.status, rawErr);
  }
  return data as T;
}

export function formatMs(ms?: number): string {
  if (!ms || ms <= 0) return '00:00';
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const PLATFORM_NAMES: Record<string, string> = {
  kw: '酷我音乐',
  tx: 'QQ音乐',
  wy: '网易云音乐',
  kg: '酷狗音乐',
  mg: '咪咕音乐',
  local: '本地',
};

export function platformLabel(platform: string): string {
  return PLATFORM_NAMES[platform] ?? platform;
}
