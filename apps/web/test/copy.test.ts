import { describe, expect, it } from 'vitest';
import { errorCodeSchema, podPhaseSchema } from '@syncpod/shared';
import { COPY, ERROR_COPY, getErrorCopy } from '../src/copy.js';
import { buildDeterministicSocraticHint, buildModuleInitialNotes } from '../src/features/realtime/constants.js';

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectStrings(entry, out);
  }
  return out;
}

describe('web copy, D27 error mapping, and R-02 copywriting hygiene', () => {
  it('provides Indonesian UI strings matching DESIGN A7 without em dashes', () => {
    expect(COPY.brand.name).toBe('SyncPod');
    expect(COPY.matchmaking.startMatching).toBe('Cari pod');
    expect(COPY.cockpit.guidePrivacy).toBe(
      'Catatan pod dikirim ke Gemini saat kamu bertanya.',
    );
    expect(COPY.demo.simulatedBadge).toBe('Simulasi');

    const allCopyStrings = collectStrings(COPY);
    for (const text of allCopyStrings) {
      expect(text).not.toContain('\u2014');
      expect(text).not.toContain('Anda');
    }

    const demoNotes = buildModuleInitialNotes('Ruang Vektor');
    const hintDijkstra = buildDeterministicSocraticHint('edge negatif dijkstra');
    const hintGeneric = buildDeterministicSocraticHint('bagaimana membuktikan invariant');
    expect(demoNotes).not.toContain('\u2014');
    expect(hintDijkstra.docHint?.source ?? '').not.toContain('\u2014');
    expect(hintGeneric.docHint?.source ?? '').not.toContain('\u2014');
  });

  it('exhaustively maps every shared ErrorCode in ERROR_COPY (D27)', () => {
    for (const code of errorCodeSchema.options) {
      const entry = getErrorCopy(code);
      expect(entry.message.trim().length).toBeGreaterThan(0);
      expect(entry.message).not.toContain('\u2014');
      expect(ERROR_COPY[code]).toBe(entry);
    }
    expect(ERROR_COPY.ALREADY_IN_POD.actionLabel).toBe(COPY.matchmaking.returnToPod);
  });

  it('parses shared pod phases cleanly', () => {
    expect(podPhaseSchema.parse('FOCUS')).toBe('FOCUS');
  });
});
