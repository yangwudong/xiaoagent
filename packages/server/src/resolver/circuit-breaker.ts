const WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const OPEN_DURATION_MS = 5 * 60 * 1000; // 5 minutes
const MIN_SAMPLES = 5;
const FAILURE_RATE_THRESHOLD = 0.5;
const DEFAULT_QPS = 2;

interface Sample {
  t: number;
  ok: boolean;
}

interface SourceBreakerState {
  samples: Sample[];
  openUntil: number | null;
  halfOpenProbeInFlight: boolean;
  qpsTimestamps: number[];
}

export interface BreakerStats {
  requests: number;
  failures: number;
  failureRate: number;
  openUntil: number | null;
}

/**
 * Per-source circuit breaker (>50% error in 5m with >=5 samples -> open 5m -> half-open probe),
 * QPS rate limiter (default 2 QPS), and cross-speaker in-flight request coalescing (ADR-003 §4.3).
 */
export class CircuitBreakerManager {
  private states = new Map<string, SourceBreakerState>();
  private inFlight = new Map<string, Promise<unknown>>();

  constructor(private readonly maxQps = DEFAULT_QPS) {}

  private getState(sourceId: string): SourceBreakerState {
    let st = this.states.get(sourceId);
    if (!st) {
      st = { samples: [], openUntil: null, halfOpenProbeInFlight: false, qpsTimestamps: [] };
      this.states.set(sourceId, st);
    }
    return st;
  }

  private prune(st: SourceBreakerState, now: number): void {
    const cutoff = now - WINDOW_MS;
    while (st.samples.length > 0 && st.samples[0].t < cutoff) {
      st.samples.shift();
    }
    const qpsCutoff = now - 1000;
    while (st.qpsTimestamps.length > 0 && st.qpsTimestamps[0] < qpsCutoff) {
      st.qpsTimestamps.shift();
    }
  }

  canAttempt(sourceId: string, now = Date.now()): boolean {
    const st = this.getState(sourceId);
    this.prune(st, now);
    if (st.openUntil !== null) {
      if (now < st.openUntil) return false;
      // Half-open: allow one probe at a time
      if (st.halfOpenProbeInFlight) return false;
    }
    return true;
  }

  async acquireQpsPermit(sourceId: string): Promise<void> {
    const st = this.getState(sourceId);
    while (true) {
      const now = Date.now();
      this.prune(st, now);
      if (st.qpsTimestamps.length < this.maxQps) {
        st.qpsTimestamps.push(now);
        return;
      }
      const waitMs = Math.max(25, 1000 - (now - st.qpsTimestamps[0]) + 10);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  markProbeStart(sourceId: string, now = Date.now()): void {
    const st = this.getState(sourceId);
    if (st.openUntil !== null && now >= st.openUntil) {
      st.halfOpenProbeInFlight = true;
    }
  }

  recordOutcome(sourceId: string, ok: boolean, now = Date.now()): void {
    const st = this.getState(sourceId);
    this.prune(st, now);

    if (st.halfOpenProbeInFlight) {
      st.halfOpenProbeInFlight = false;
      if (ok) {
        st.openUntil = null;
        st.samples = [{ t: now, ok: true }];
        return;
      } else {
        st.openUntil = now + OPEN_DURATION_MS;
        st.samples.push({ t: now, ok: false });
        return;
      }
    }

    st.samples.push({ t: now, ok });
    const total = st.samples.length;
    if (total >= MIN_SAMPLES) {
      const failures = st.samples.filter((s) => !s.ok).length;
      if (failures / total > FAILURE_RATE_THRESHOLD) {
        st.openUntil = now + OPEN_DURATION_MS;
      }
    }
  }

  getStats(sourceId: string, now = Date.now()): BreakerStats {
    const st = this.states.get(sourceId);
    if (!st) return { requests: 0, failures: 0, failureRate: 0, openUntil: null };
    this.prune(st, now);
    const requests = st.samples.length;
    const failures = st.samples.filter((s) => !s.ok).length;
    const openUntil = st.openUntil !== null && st.openUntil > now ? st.openUntil : null;
    return {
      requests,
      failures,
      failureRate: requests > 0 ? failures / requests : 0,
      openUntil,
    };
  }

  reset(sourceId: string): void {
    this.states.delete(sourceId);
  }

  /**
   * Coalesces identical concurrent resolve calls (e.g. both speakers requesting the same track).
   */
  coalesce<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const p = fn().finally(() => {
      if (this.inFlight.get(key) === p) {
        this.inFlight.delete(key);
      }
    });
    this.inFlight.set(key, p);
    return p;
  }
}
