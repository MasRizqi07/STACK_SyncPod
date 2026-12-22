import { socraticHintSchema, type SocraticHint } from '@syncpod/shared';

const CODE_MARKERS = [
  ';',
  '{',
  '}',
  '=>',
  'def ',
  'function ',
  '#include',
  'public static',
  'for (',
  'for(',
  'while (',
  'while(',
  'return ',
  'import ',
  'class ',
  'int main',
  'console.log',
  'printf(',
] as const;

const URL_PATTERN = /\bhttps?:\/\/\S+|\bwww\.\S+/i;

function stripAllowedInlineCode(text: string): string {
  // Single-backtick inline tokens <= 40 chars (e.g. `dist[v]`) are allowed by DESIGN B9.
  return text.replace(/`([^`\n]{1,40})`/g, ' ');
}

function hasForbiddenCodePatterns(text: string): boolean {
  if (text.includes('```')) {
    return true;
  }

  // Reject long inline code blocks (> 40 chars inside backticks).
  if (/`[^`\n]{41,}`/.test(text)) {
    return true;
  }

  const sanitized = stripAllowedInlineCode(text);
  const lines = sanitized.split(/\r?\n/);

  for (const line of lines) {
    let markerHits = 0;
    const lower = line.toLowerCase();
    for (const marker of CODE_MARKERS) {
      if (lower.includes(marker.toLowerCase())) {
        markerHits += 1;
        if (markerHits >= 2) {
          return true;
        }
      }
    }
  }

  return false;
}

export interface GuardrailEvaluation {
  ok: boolean;
  hint?: SocraticHint;
  reason?: string;
}

export function evaluateSocraticGuardrail(raw: unknown): GuardrailEvaluation {
  const parsed = socraticHintSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: 'SCHEMA_INVALID' };
  }

  const hint = parsed.data;
  const textFields: string[] = [
    hint.concept,
    ...hint.guidingQuestions,
    hint.analogy,
    ...(hint.docHint ? [hint.docHint.source, hint.docHint.searchFor] : []),
  ];

  for (const field of textFields) {
    if (hasForbiddenCodePatterns(field)) {
      return { ok: false, reason: 'CODE_PATTERN_DETECTED' };
    }
    if (URL_PATTERN.test(field)) {
      return { ok: false, reason: 'URL_NOT_ALLOWED' };
    }
  }

  return { ok: true, hint };
}

/**
 * Generic fallback returned when the guardrail blocks twice, or on timeout/error.
 * Per D12, callers must NEVER persist this fallback into Question.aiHint.
 */
export function createGenericFallbackHint(moduleTitle: string): SocraticHint {
  return {
    concept: `Fokuskan kembali analisis pada definisi dasar dan kondisi batas di modul ${moduleTitle}.`,
    guidingQuestions: [
      'Asumsi atau syarat awal apa yang wajib terpenuhi sebelum langkah utama metode ini dijalankan?',
      'Pada kasus uji paling sederhana, di titik mana hasil yang kamu harapkan mulai berbeda dari perhitunganmu?',
      'Fakta apa di catatan pod saat ini yang bisa dipakai untuk memverifikasi langkah tersebut tanpa menebak?',
    ],
    analogy:
      'Seperti menelusuri peta rute dari titik awal ke tujuan: pastikan dulu arah di persimpangan pertama sudah benar sebelum menghitung jarak keseluruhan.',
  };
}
