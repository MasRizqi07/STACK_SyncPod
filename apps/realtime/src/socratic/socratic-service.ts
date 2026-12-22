import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import type { ErrorCode, SocraticHint } from '@syncpod/shared';
import { RateLimiter } from '../rate-limit/token-bucket.js';
import type { RealtimeStore } from '../store/types.js';
import { createGenericFallbackHint, evaluateSocraticGuardrail } from './guardrail.js';
import { buildSocraticUserPayload, SOCRATIC_SYSTEM_PROMPT } from './system-prompt.js';

export interface SocraticModelInput {
  modulePath: readonly string[];
  notes: string;
  question: string;
  strictRetry?: boolean;
  signal: AbortSignal;
}

export interface SocraticModelProvider {
  generate(input: SocraticModelInput): Promise<unknown>;
}

export interface SocraticServiceOptions {
  store: RealtimeStore;
  getNotesText: (podId: string) => Promise<string>;
  setMemberStatus: (podId: string, userId: string, status: 'ASKING_GEMINI' | 'RESTORE') => void;
  onResult: (podId: string, questionId: string, hint: SocraticHint) => void;
  onError: (podId: string, questionId: string, code: ErrorCode, retryAfterMs?: number) => void;
  geminiMock: boolean;
  geminiModel: string;
  geminiApiKey?: string;
  timeoutMs?: number;
  provider?: SocraticModelProvider;
  rateLimiter?: RateLimiter;
}

const USER_COOLDOWN_MS = 10_000;
const POD_SPRINT_LIMIT = 20;
const POD_SPRINT_WINDOW_MS = 4 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15_000;

function createMockSocraticHint(questionText: string): SocraticHint {
  const lower = questionText.toLowerCase();
  if (lower.includes('dijkstra') || lower.includes('negatif') || lower.includes('bellman')) {
    return {
      concept:
        'Asumsi greedy Dijkstra bergantung pada biaya jalur yang tidak pernah turun ketika sisi baru ditambahkan.',
      guidingQuestions: [
        'Mengapa simpul yang sudah dikeluarkan dari priority queue pada Dijkstra dianggap memiliki jarak final?',
        'Apa yang terjadi pada asumsi tersebut ketika ada sisi berikutnya dengan bobot negatif?',
        'Perbedaan sifat relaksasi apa yang membedakan satu langkah greedy dengan iterasi berulang Bellman-Ford?',
      ],
      analogy:
        'Seperti menghitung tarif tol tercepat saat setiap gerbang selalu menambah biaya. Begitu satu gerbang memberi potongan uang, rute yang tampak mahal di awal bisa berubah menjadi termurah.',
      docHint: {
        source: 'CP-Algorithms: Shortest Paths',
        searchFor: 'Dijkstra negative edge limitation Bellman-Ford',
      },
    };
  }

  return {
    concept:
      'Memastikan invariant inti dan kasus tepi paling kecil sebelum menuliskan langkah penyelesaian.',
    guidingQuestions: [
      'Syarat atau invariant apa yang harus tetap benar sebelum dan sesudah satu tahap proses berjalan?',
      'Contoh masukan paling kecil apa yang bisa langsung menguji apakah asumsi awalmu keliru?',
      'Bagian mana di catatan bersama yang masih perlu disepakati pod sebelum melangkah lebih jauh?',
    ],
    analogy:
      'Seperti memeriksa jembatan per segmen: uji satu sambungan utama dulu sebelum melintasi seluruh bentangan.',
    docHint: {
      source: 'MIT OpenCourseWare: Introduction to Algorithms',
      searchFor: 'loop invariant correctness proof',
    },
  };
}

class MockSocraticProvider implements SocraticModelProvider {
  public async generate(input: SocraticModelInput): Promise<unknown> {
    if (input.signal.aborted) {
      throw new Error('Request aborted');
    }
    return createMockSocraticHint(input.question);
  }
}

class GeminiSocraticProvider implements SocraticModelProvider {
  private readonly ai: GoogleGenAI;
  private readonly model: string;

  constructor(apiKey: string, model: string) {
    this.ai = new GoogleGenAI({ apiKey });
    this.model = model;
  }

  public async generate(input: SocraticModelInput): Promise<unknown> {
    const prompt = buildSocraticUserPayload({
      modulePath: input.modulePath,
      notes: input.notes,
      question: input.question,
      strictRetry: input.strictRetry,
    });

    // D15: do not pass temperature, top_p, top_k, or candidate_count; control latency via thinkingLevel=low.
    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: prompt,
      config: {
        systemInstruction: SOCRATIC_SYSTEM_PROMPT,
        responseMimeType: 'application/json',
        thinkingConfig: {
          thinkingLevel: ThinkingLevel.LOW,
        },
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            concept: { type: Type.STRING },
            guidingQuestions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              minItems: 3,
              maxItems: 3,
            },
            analogy: { type: Type.STRING },
            docHint: {
              type: Type.OBJECT,
              properties: {
                source: { type: Type.STRING },
                searchFor: { type: Type.STRING },
              },
              required: ['source', 'searchFor'],
            },
          },
          required: ['concept', 'guidingQuestions', 'analogy'],
        },
        abortSignal: input.signal,
      },
    });

    const rawText = response.text;
    if (!rawText) {
      throw new Error('Empty response from Gemini');
    }
    return JSON.parse(rawText) as unknown;
  }
}

/**
 * 5-stage Socratic pipeline (acquire -> prepare -> process -> parse -> render).
 * Enforces D5 (single-flight + idempotency), D12 (fallback never persisted), B9 rate limits & guardrails.
 */
export class SocraticService {
  private readonly store: RealtimeStore;
  private readonly getNotesText: (podId: string) => Promise<string>;
  private readonly setMemberStatus: SocraticServiceOptions['setMemberStatus'];
  private readonly onResult: SocraticServiceOptions['onResult'];
  private readonly onError: SocraticServiceOptions['onError'];
  private readonly provider: SocraticModelProvider | null;
  private readonly rateLimiter: RateLimiter;
  private readonly timeoutMs: number;
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(options: SocraticServiceOptions) {
    this.store = options.store;
    this.getNotesText = options.getNotesText;
    this.setMemberStatus = options.setMemberStatus;
    this.onResult = options.onResult;
    this.onError = options.onError;
    this.rateLimiter = options.rateLimiter ?? new RateLimiter();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    if (options.provider) {
      this.provider = options.provider;
    } else if (options.geminiMock) {
      this.provider = new MockSocraticProvider();
    } else if (options.geminiApiKey && options.geminiApiKey.trim().length > 0) {
      this.provider = new GeminiSocraticProvider(options.geminiApiKey.trim(), options.geminiModel);
    } else {
      this.provider = null;
    }
  }

  public async ask(input: {
    podId: string;
    questionId: string;
    callerUserId: string;
  }): Promise<{ ok: true } | { ok: false; code: ErrorCode; message: string; retryAfterMs?: number }> {
    const { podId, questionId, callerUserId } = input;

    const pod = await this.store.getPod(podId);
    if (!pod) {
      return { ok: false, code: 'POD_NOT_FOUND', message: 'Pod not found' };
    }

    const question = await this.store.getQuestion(podId, questionId);
    if (!question) {
      return { ok: false, code: 'VALIDATION_FAILED', message: 'Question not found in pod' };
    }

    // D5: Idempotent when validated aiHint already exists (0 model calls).
    if (question.aiHint) {
      this.onResult(podId, questionId, question.aiHint);
      return { ok: true };
    }

    // D5: Single-flight deduplication per questionId (4 simultaneous clicks = 1 call).
    const flightKey = `${podId}:${questionId}`;
    if (this.inFlight.has(flightKey)) {
      return { ok: true };
    }

    const userLimit = this.rateLimiter.consume(
      `socratic:user:${callerUserId}`,
      1,
      USER_COOLDOWN_MS,
    );
    if (!userLimit.allowed) {
      return {
        ok: false,
        code: 'RATE_LIMITED',
        message: 'Rate limit exceeded for user',
        retryAfterMs: userLimit.retryAfterMs,
      };
    }

    const podLimit = this.rateLimiter.consume(
      `socratic:pod:${podId}`,
      POD_SPRINT_LIMIT,
      POD_SPRINT_WINDOW_MS,
    );
    if (!podLimit.allowed) {
      return {
        ok: false,
        code: 'RATE_LIMITED',
        message: 'Rate limit exceeded for pod',
        retryAfterMs: podLimit.retryAfterMs,
      };
    }

    const flight = this.executePipeline({
      podId,
      moduleTitle: pod.module.title,
      modulePath: pod.module.path,
      questionId: question.id,
      questionText: question.text,
      callerUserId,
    }).finally(() => {
      this.inFlight.delete(flightKey);
    });

    this.inFlight.set(flightKey, flight);
    return { ok: true };
  }

  private async executePipeline(params: {
    podId: string;
    moduleTitle: string;
    modulePath: readonly string[];
    questionId: string;
    questionText: string;
    callerUserId: string;
  }): Promise<void> {
    const { podId, moduleTitle, modulePath, questionId, questionText, callerUserId } = params;
    this.setMemberStatus(podId, callerUserId, 'ASKING_GEMINI');

    try {
      if (!this.provider) {
        this.onError(podId, questionId, 'GEMINI_UNAVAILABLE');
        return;
      }

      // Stage 1 (Acquire): read notes strictly from server state, never from client payload.
      const notes = await this.getNotesText(podId);

      // Stage 2-4 (Prepare -> Process -> Parse) with max 1 strict retry on guardrail block.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const raw = await this.invokeWithTimeout({
          modulePath,
          notes,
          question: questionText,
          strictRetry: attempt === 1,
        });

        const verdict = evaluateSocraticGuardrail(raw);
        if (verdict.ok && verdict.hint) {
          // Stage 5 (Render): persist only validated model output.
          await this.store.saveQuestionAiHint(questionId, verdict.hint);
          this.onResult(podId, questionId, verdict.hint);
          return;
        }
      }

      // Blocked twice: log event without note content and return non-persisted generic fallback (D12).
      console.warn(`[socratic] GUARDRAIL_BLOCKED podId=${podId} questionId=${questionId}`);
      const fallback = createGenericFallbackHint(moduleTitle);
      this.onResult(podId, questionId, fallback);
    } catch {
      this.onError(podId, questionId, 'GEMINI_UNAVAILABLE');
    } finally {
      // Guarantee ASKING_GEMINI release on every path (success, guardrail block, timeout, error).
      this.setMemberStatus(podId, callerUserId, 'RESTORE');
    }
  }

  private async invokeWithTimeout(input: Omit<SocraticModelInput, 'signal'>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.provider!.generate({
        ...input,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
