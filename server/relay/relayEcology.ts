export type RelayEcologyState = 'active' | 'probation' | 'quarantined';
export type RelaySampleKind = 'signal' | 'noise' | 'neutral';

export interface RelayEcologySnapshot {
  ecologyState: RelayEcologyState;
  rawSamples: number;
  noiseSamples: number;
  signalSamples: number;
  noiseRatePct: number;
  signalRatePct: number;
  quarantineCount: number;
  quarantineUntil: number | null;
}

export interface RelayEcologyOptions {
  windowMs?: number;
  bucketMs?: number;
  minSamplesForQuarantine?: number;
  quarantineNoiseRate?: number;
  quarantineMaxSignalRate?: number;
  extremeNoiseRate?: number;
  probationDurationMs?: number;
  probationSampleTarget?: number;
  probationPassNoiseRate?: number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  logger?: (line: string) => void;
}

interface EcologyBucket {
  ts: number;
  raw: number;
  noise: number;
  signal: number;
}

interface RelayRecord {
  url: string;
  label: string;
  region: 'global' | 'jp';
  state: RelayEcologyState;
  buckets: Map<number, EcologyBucket>;
  quarantineCount: number;
  quarantineUntil: number | null;
  cooldownMs: number;
  probationStartedAt: number | null;
}

export interface EcologyTransition {
  url: string;
  label: string;
  from: RelayEcologyState;
  to: RelayEcologyState;
  action: 'pause' | 'resume' | 'none';
  reason: string;
}

const DEFAULT_WINDOW_MS = 6 * 3600 * 1000; // 6-hour sliding window
const DEFAULT_BUCKET_MS = 5 * 60 * 1000; // 5-minute buckets
const DEFAULT_MIN_SAMPLES = 500;
const DEFAULT_QUARANTINE_NOISE_RATE = 0.88;
const DEFAULT_QUARANTINE_MAX_SIGNAL_RATE = 0.06;
const DEFAULT_EXTREME_NOISE_RATE = 0.93;
const DEFAULT_PROBATION_DURATION_MS = 10 * 60 * 1000;
const DEFAULT_PROBATION_SAMPLE_TARGET = 300;
const DEFAULT_PROBATION_PASS_NOISE_RATE = 0.85;
const DEFAULT_BASE_COOLDOWN_MS = 6 * 3600 * 1000;
const DEFAULT_MAX_COOLDOWN_MS = 24 * 3600 * 1000;

/**
 * Layer 0: Pure-math Relay Natural Selection (Ecology).
 * Evaluates each relay's sliding signal-to-noise ratio without any manual blacklist:
 * - Noisy/spam-flooded relays are automatically quarantined (disconnected with exponential cooldown)
 * - Periodically re-tested via probation; restored if cleaned up
 * - Regional survival guard ensures at least 1 relay per region stays non-quarantined.
 */
export class RelayEcology {
  private readonly records = new Map<string, RelayRecord>();
  private readonly windowMs: number;
  private readonly bucketMs: number;
  private readonly minSamplesForQuarantine: number;
  private readonly quarantineNoiseRate: number;
  private readonly quarantineMaxSignalRate: number;
  private readonly extremeNoiseRate: number;
  private readonly probationDurationMs: number;
  private readonly probationSampleTarget: number;
  private readonly probationPassNoiseRate: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly log: (line: string) => void;

  constructor(
    relays: Array<{ url: string; label: string; region: 'global' | 'jp'; enabled: boolean }>,
    options: RelayEcologyOptions = {},
  ) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.bucketMs = options.bucketMs ?? DEFAULT_BUCKET_MS;
    this.minSamplesForQuarantine = options.minSamplesForQuarantine ?? DEFAULT_MIN_SAMPLES;
    this.quarantineNoiseRate = options.quarantineNoiseRate ?? DEFAULT_QUARANTINE_NOISE_RATE;
    this.quarantineMaxSignalRate =
      options.quarantineMaxSignalRate ?? DEFAULT_QUARANTINE_MAX_SIGNAL_RATE;
    this.extremeNoiseRate = options.extremeNoiseRate ?? DEFAULT_EXTREME_NOISE_RATE;
    this.probationDurationMs = options.probationDurationMs ?? DEFAULT_PROBATION_DURATION_MS;
    this.probationSampleTarget = options.probationSampleTarget ?? DEFAULT_PROBATION_SAMPLE_TARGET;
    this.probationPassNoiseRate =
      options.probationPassNoiseRate ?? DEFAULT_PROBATION_PASS_NOISE_RATE;
    this.baseCooldownMs = options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS;
    this.maxCooldownMs = options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
    this.log = options.logger ?? ((line) => console.log(line));

    for (const r of relays) {
      if (!r.enabled) continue;
      this.records.set(r.url, {
        url: r.url,
        label: r.label,
        region: r.region,
        state: 'active',
        buckets: new Map(),
        quarantineCount: 0,
        quarantineUntil: null,
        cooldownMs: this.baseCooldownMs,
        probationStartedAt: null,
      });
    }
  }

  recordSample(url: string, kind: RelaySampleKind, nowMs = Date.now()): void {
    const rec = this.records.get(url);
    if (!rec) return;
    const bucketTs = Math.floor(nowMs / this.bucketMs) * this.bucketMs;
    let bucket = rec.buckets.get(bucketTs);
    if (!bucket) {
      bucket = { ts: bucketTs, raw: 0, noise: 0, signal: 0 };
      rec.buckets.set(bucketTs, bucket);
    }
    bucket.raw += 1;
    if (kind === 'noise') bucket.noise += 1;
    else if (kind === 'signal') bucket.signal += 1;
  }

  getState(url: string): RelayEcologyState {
    return this.records.get(url)?.state ?? 'active';
  }

  getSnapshot(url: string, nowMs = Date.now()): RelayEcologySnapshot {
    const rec = this.records.get(url);
    if (!rec) {
      return {
        ecologyState: 'active',
        rawSamples: 0,
        noiseSamples: 0,
        signalSamples: 0,
        noiseRatePct: 0,
        signalRatePct: 0,
        quarantineCount: 0,
        quarantineUntil: null,
      };
    }
    const agg = this.aggregateWindow(rec, nowMs);
    const noiseRatePct = agg.raw > 0 ? Number(((agg.noise / agg.raw) * 100).toFixed(1)) : 0;
    const signalRatePct = agg.raw > 0 ? Number(((agg.signal / agg.raw) * 100).toFixed(1)) : 0;
    return {
      ecologyState: rec.state,
      rawSamples: agg.raw,
      noiseSamples: agg.noise,
      signalSamples: agg.signal,
      noiseRatePct,
      signalRatePct,
      quarantineCount: rec.quarantineCount,
      quarantineUntil: rec.quarantineUntil,
    };
  }

  /**
   * Evaluate all relays and return state transitions to apply to RelayPool sockets.
   */
  evaluate(nowMs = Date.now()): EcologyTransition[] {
    const transitions: EcologyTransition[] = [];

    for (const rec of this.records.values()) {
      this.pruneBuckets(rec, nowMs);

      if (rec.state === 'quarantined') {
        if (rec.quarantineUntil !== null && nowMs >= rec.quarantineUntil) {
          rec.state = 'probation';
          rec.quarantineUntil = null;
          rec.probationStartedAt = nowMs;
          rec.buckets.clear();
          const reason = 'cooldown_expired';
          this.log(`[ecology] ${rec.label} quarantined->probation reason=${reason}`);
          transitions.push({
            url: rec.url,
            label: rec.label,
            from: 'quarantined',
            to: 'probation',
            action: 'resume',
            reason,
          });
        }
        continue;
      }

      const agg = this.aggregateWindow(rec, nowMs);
      const noiseRate = agg.raw > 0 ? agg.noise / agg.raw : 0;
      const signalRate = agg.raw > 0 ? agg.signal / agg.raw : 0;

      if (rec.state === 'probation') {
        const elapsed = rec.probationStartedAt !== null ? nowMs - rec.probationStartedAt : 0;
        const enoughSamples = agg.raw >= this.probationSampleTarget;
        const timeUp = elapsed >= this.probationDurationMs;
        if (!enoughSamples && !timeUp) continue;

        const failedProbation =
          agg.raw > 0 &&
          ((noiseRate >= this.probationPassNoiseRate &&
            signalRate <= this.quarantineMaxSignalRate) ||
            noiseRate >= this.extremeNoiseRate);

        if (failedProbation && this.canQuarantine(rec.region, rec.url)) {
          rec.state = 'quarantined';
          rec.probationStartedAt = null;
          rec.quarantineCount += 1;
          rec.cooldownMs = Math.min(this.maxCooldownMs, rec.cooldownMs * 2);
          rec.quarantineUntil = nowMs + rec.cooldownMs;
          const reason = `probation_failed(noise=${(noiseRate * 100).toFixed(1)}%,signal=${(signalRate * 100).toFixed(1)}%)`;
          this.log(
            `[ecology] ${rec.label} probation->quarantined ${reason} cooldownMs=${rec.cooldownMs}`,
          );
          transitions.push({
            url: rec.url,
            label: rec.label,
            from: 'probation',
            to: 'quarantined',
            action: 'pause',
            reason,
          });
        } else {
          rec.state = 'active';
          rec.probationStartedAt = null;
          rec.cooldownMs = this.baseCooldownMs;
          const reason = `probation_passed(noise=${(noiseRate * 100).toFixed(1)}%,signal=${(signalRate * 100).toFixed(1)}%)`;
          this.log(`[ecology] ${rec.label} probation->active ${reason}`);
          transitions.push({
            url: rec.url,
            label: rec.label,
            from: 'probation',
            to: 'active',
            action: 'none',
            reason,
          });
        }
        continue;
      }

      // Active relay check
      if (agg.raw < this.minSamplesForQuarantine) continue;
      const isPolluted =
        (noiseRate >= this.quarantineNoiseRate && signalRate <= this.quarantineMaxSignalRate) ||
        noiseRate >= this.extremeNoiseRate;

      if (isPolluted && this.canQuarantine(rec.region, rec.url)) {
        rec.state = 'quarantined';
        rec.quarantineCount += 1;
        rec.quarantineUntil = nowMs + rec.cooldownMs;
        const reason = `high_noise(noise=${(noiseRate * 100).toFixed(1)}%,signal=${(signalRate * 100).toFixed(1)}%,n=${agg.raw})`;
        this.log(
          `[ecology] ${rec.label} active->quarantined ${reason} cooldownMs=${rec.cooldownMs}`,
        );
        transitions.push({
          url: rec.url,
          label: rec.label,
          from: 'active',
          to: 'quarantined',
          action: 'pause',
          reason,
        });
      }
    }

    return transitions;
  }

  /** Regional minimum survival guard: never quarantine the last remaining non-quarantined relay in a region */
  private canQuarantine(region: 'global' | 'jp', targetUrl: string): boolean {
    let survivingOthers = 0;
    for (const rec of this.records.values()) {
      if (rec.region === region && rec.url !== targetUrl && rec.state !== 'quarantined') {
        survivingOthers += 1;
      }
    }
    return survivingOthers >= 1;
  }

  private pruneBuckets(rec: RelayRecord, nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    for (const ts of rec.buckets.keys()) {
      if (ts < cutoff) rec.buckets.delete(ts);
    }
  }

  private aggregateWindow(
    rec: RelayRecord,
    nowMs: number,
  ): { raw: number; noise: number; signal: number } {
    const cutoff = nowMs - this.windowMs;
    let raw = 0;
    let noise = 0;
    let signal = 0;
    for (const [ts, b] of rec.buckets) {
      if (ts < cutoff) continue;
      raw += b.raw;
      noise += b.noise;
      signal += b.signal;
    }
    return { raw, noise, signal };
  }
}
