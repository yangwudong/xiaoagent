export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const LEVEL_LABEL: Record<LogLevel, string> = {
  debug: 'DEBUG',
  info: 'INFO ',
  warn: 'WARN ',
  error: 'ERROR',
};

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  gray: '\x1b[90m',
};

const LEVEL_COLOR: Record<LogLevel, string> = {
  debug: ANSI.gray,
  info: ANSI.green,
  warn: ANSI.yellow,
  error: ANSI.red,
};

export interface Logger {
  debug(tag: string, msg: string): void;
  info(tag: string, msg: string): void;
  warn(tag: string, msg: string): void;
  error(tag: string, msg: string): void;
}

function formatLocalTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function createLogger(opts: {
  enabled?: boolean;
  level?: LogLevel;
  format?: 'text' | 'json';
  color?: boolean;
  /** Applied to every message before writing (ADR-008: secrets never reach the log). */
  redact?: (msg: string) => string;
} = {}): Logger {
  const enabled = opts.enabled ?? true;
  const envLevel = (process.env.LOG_LEVEL ?? 'info').toLowerCase() as LogLevel;
  const minLevel: LogLevel = opts.level ?? (envLevel in LEVEL_WEIGHT ? envLevel : 'info');
  const format = opts.format ?? (process.env.LOG_FORMAT === 'json' ? 'json' : 'text');
  // Auto-enable ANSI colors only on interactive TTY unless LOG_COLOR explicitly set
  const color =
    opts.color ??
    (process.env.LOG_COLOR === 'true'
      ? true
      : process.env.LOG_COLOR === 'false'
        ? false
        : Boolean(process.stdout.isTTY));

  const write = (level: LogLevel, tag: string, msg: string) => {
    if (!enabled) return;
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[minLevel]) return;
    if (opts.redact) msg = opts.redact(msg);

    const now = new Date();
    let line: string;

    if (format === 'json') {
      line = JSON.stringify({
        time: now.toISOString(),
        level,
        tag,
        msg,
      });
    } else {
      const ts = formatLocalTimestamp(now);
      const lvl = LEVEL_LABEL[level];
      if (color) {
        line = `${ANSI.dim}${ts}${ANSI.reset} ${LEVEL_COLOR[level]}${lvl}${ANSI.reset} ${ANSI.cyan}[${tag}]${ANSI.reset} ${msg}`;
      } else {
        line = `${ts} ${lvl} [${tag}] ${msg}`;
      }
    }

    if (level === 'error') {
      process.stderr.write(line + '\n');
    } else {
      process.stdout.write(line + '\n');
    }
  };

  return {
    debug: (tag, msg) => write('debug', tag, msg),
    info: (tag, msg) => write('info', tag, msg),
    warn: (tag, msg) => write('warn', tag, msg),
    error: (tag, msg) => write('error', tag, msg),
  };
}
