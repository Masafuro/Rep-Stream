import { describe, expect, it } from 'vitest';
import { RelayEcology } from '../relayEcology';

describe('RelayEcology Layer 0 Natural Selection (v3 M2)', () => {
  it('quarantines a 95% noise relay, re-tests via probation after cooldown, and restores if clean', () => {
    const logs: string[] = [];
    const eco = new RelayEcology(
      [
        { url: 'wss://clean.example', label: 'clean', region: 'global', enabled: true },
        { url: 'wss://spam.example', label: 'spam', region: 'global', enabled: true },
      ],
      {
        minSamplesForQuarantine: 100,
        baseCooldownMs: 10_000,
        maxCooldownMs: 40_000,
        probationDurationMs: 5_000,
        probationSampleTarget: 50,
        logger: (l) => logs.push(l),
      },
    );

    const t0 = 1_000_000;
    // Feed clean relay: 40% signal, 50% neutral, 10% noise -> stays active
    for (let i = 0; i < 120; i++) {
      const kind = i < 48 ? 'signal' : i < 108 ? 'neutral' : 'noise';
      eco.recordSample('wss://clean.example', kind, t0);
    }
    // Feed spam relay: 95% noise, 2% signal, 3% neutral -> must be quarantined
    for (let i = 0; i < 120; i++) {
      const kind = i < 114 ? 'noise' : i < 116 ? 'signal' : 'neutral';
      eco.recordSample('wss://spam.example', kind, t0);
    }

    const tr1 = eco.evaluate(t0 + 1000);
    expect(tr1).toHaveLength(1);
    expect(tr1[0]).toMatchObject({
      url: 'wss://spam.example',
      from: 'active',
      to: 'quarantined',
      action: 'pause',
    });
    expect(eco.getState('wss://spam.example')).toBe('quarantined');
    expect(eco.getState('wss://clean.example')).toBe('active');
    expect(eco.getSnapshot('wss://spam.example', t0 + 1000).quarantineCount).toBe(1);

    // Before cooldown expires -> still quarantined
    expect(eco.evaluate(t0 + 5_000)).toHaveLength(0);
    expect(eco.getState('wss://spam.example')).toBe('quarantined');

    // After cooldown expires -> enters probation and resumes socket
    const tr2 = eco.evaluate(t0 + 12_000);
    expect(tr2).toHaveLength(1);
    expect(tr2[0]).toMatchObject({
      url: 'wss://spam.example',
      from: 'quarantined',
      to: 'probation',
      action: 'resume',
    });
    expect(eco.getState('wss://spam.example')).toBe('probation');

    // During probation, relay now sends clean traffic (20% noise, 30% signal)
    for (let i = 0; i < 60; i++) {
      const kind = i < 12 ? 'noise' : i < 30 ? 'signal' : 'neutral';
      eco.recordSample('wss://spam.example', kind, t0 + 13_000);
    }
    const tr3 = eco.evaluate(t0 + 14_000);
    expect(tr3).toHaveLength(1);
    expect(tr3[0]).toMatchObject({
      url: 'wss://spam.example',
      from: 'probation',
      to: 'active',
      action: 'none',
    });
    expect(eco.getState('wss://spam.example')).toBe('active');
    expect(logs.some((l) => l.includes('active->quarantined'))).toBe(true);
    expect(logs.some((l) => l.includes('probation->active'))).toBe(true);
  });

  it('never quarantines the last surviving relay in a region (minimum survival guard)', () => {
    const eco = new RelayEcology(
      [{ url: 'wss://only-jp.example', label: 'only-jp', region: 'jp', enabled: true }],
      {
        minSamplesForQuarantine: 50,
        logger: () => {},
      },
    );

    const t0 = 2_000_000;
    for (let i = 0; i < 100; i++) {
      eco.recordSample('wss://only-jp.example', 'noise', t0);
    }
    expect(eco.evaluate(t0 + 1000)).toHaveLength(0);
    expect(eco.getState('wss://only-jp.example')).toBe('active');
  });
});
