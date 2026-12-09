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

const PLATFORM_META: Record<
  string,
  { name: string; dot: string; badgeClass: string; activePillClass: string }
> = {
  wy: {
    name: '网易云音乐',
    dot: '#E60026',
    badgeClass: 'bg-[#E60026]/15 text-[#FF6B7E] border border-[#E60026]/35',
    activePillClass: 'bg-[#E60026]/25 text-white border-[#E60026]/60',
  },
  tx: {
    name: 'QQ音乐',
    dot: '#31C27C',
    badgeClass: 'bg-[#31C27C]/15 text-[#4CE09A] border border-[#31C27C]/35',
    activePillClass: 'bg-[#31C27C]/25 text-white border-[#31C27C]/60',
  },
  kg: {
    name: '酷狗音乐',
    dot: '#169AF3',
    badgeClass: 'bg-[#169AF3]/15 text-[#64C4FF] border border-[#169AF3]/35',
    activePillClass: 'bg-[#169AF3]/25 text-white border-[#169AF3]/60',
  },
  kw: {
    name: '酷我音乐',
    dot: '#FFCC00',
    badgeClass: 'bg-[#FFCC00]/15 text-[#FFE066] border border-[#FFCC00]/35',
    activePillClass: 'bg-[#FFCC00]/25 text-white border-[#FFCC00]/60',
  },
  mg: {
    name: '咪咕音乐',
    dot: '#E6006B',
    badgeClass: 'bg-[#E6006B]/15 text-[#FF69AF] border border-[#E6006B]/35',
    activePillClass: 'bg-[#E6006B]/25 text-white border-[#E6006B]/60',
  },
  local: {
    name: '本地曲库',
    dot: '#34D399',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35',
    activePillClass: 'bg-emerald-500/25 text-white border-emerald-400/60',
  },
  audio: {
    name: '本地有声',
    dot: '#F59E0B',
    badgeClass: 'bg-amber-500/15 text-amber-300 border border-amber-500/35',
    activePillClass: 'bg-amber-500/25 text-white border-amber-400/60',
  },
  podcast: {
    name: '播客',
    dot: '#A855F7',
    badgeClass: 'bg-purple-500/15 text-purple-300 border border-purple-500/35',
    activePillClass: 'bg-purple-500/25 text-white border-purple-400/60',
  },
};

export function platformLabel(platform: string): string {
  return PLATFORM_META[platform]?.name ?? platform;
}

export function platformStyle(platform: string): {
  name: string;
  dot: string;
  badgeClass: string;
  activePillClass: string;
} {
  return (
    PLATFORM_META[platform] ?? {
      name: platform,
      dot: '#818CF8',
      badgeClass: 'bg-indigo-500/15 text-indigo-300 border border-indigo-500/35',
      activePillClass: 'bg-indigo-500/25 text-white border-indigo-400/60',
    }
  );
}

export function qualityBadge(q: string): { label: string; cls: string } {
  switch (q) {
    case 'flac24bit':
      return { label: 'HR', cls: 'border-amber-400/40 bg-amber-500/15 text-amber-300' };
    case 'flac':
      return { label: 'SQ', cls: 'border-yellow-400/35 bg-yellow-500/10 text-yellow-300' };
    case '320k':
      return { label: 'HQ', cls: 'border-sky-400/35 bg-sky-500/10 text-sky-300' };
    default:
      return { label: q.toUpperCase(), cls: 'border-slate-700 bg-slate-800/80 text-slate-400' };
  }
}

export function formatUptime(connectedAt: number | null | undefined, nowMs: number): string {
  if (!connectedAt) return '-';
  const sec = Math.max(0, Math.floor((nowMs - connectedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m`;
  const days = Math.floor(hr / 24);
  return `${days}d ${hr % 24}h`;
}

export function formatRelativeSec(ts: number | null | undefined, nowMs: number): string {
  if (!ts) return '-';
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 3) return '刚刚';
  if (sec < 60) return `${sec}s 前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m 前`;
  return `${Math.floor(min / 60)}h 前`;
}
