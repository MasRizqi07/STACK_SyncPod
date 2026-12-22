import type {
  PodMemberDTO,
  PodPhase,
  PodRole,
  QuestionDTO,
  SocraticHint,
  Urgency,
  WaitingRequest,
} from '@syncpod/shared';

export interface StoredModuleInfo {
  id: string;
  title: string;
  path: string[];
  isLeaf: boolean;
}

export interface StoredPodMember extends PodMemberDTO {
  joinedAt: number;
}

export interface StoredPodRecord {
  podId: string;
  module: {
    id: string;
    title: string;
    path: string[];
  };
  phase: PodPhase;
  round: number;
  phaseEndsAt: number | null;
  pausedRemainingMs: number | null;
  focusDurationSec: number;
  breakDurationSec: number;
  leaderId: string;
  notesSnapshot: string;
  yjsState: Uint8Array | null;
  startedAt: number | null;
  endedAt: number | null;
  members: StoredPodMember[];
  questions: QuestionDTO[];
}

export interface CreatePodFromRequestsInput {
  requestIds: readonly string[];
  focusDurationSec: number;
  breakDurationSec: number;
}

export interface RealtimeStore {
  getModuleInfo(moduleId: string): Promise<StoredModuleInfo | null>;
  getActivePodIdForUser(userId: string): Promise<string | null>;

  // Matchmaking persistence
  createMatchRequest(input: {
    userId: string;
    moduleId: string;
    urgency: Urgency;
    windowStart: Date;
    windowEnd: Date;
    now: Date;
  }): Promise<{ ok: true; request: WaitingRequest } | { ok: false; code: 'ALREADY_MATCHING' }>;
  cancelMatchRequest(userId: string): Promise<boolean>;
  listWaitingRequests(): Promise<WaitingRequest[]>;
  resetGraceStartedAt(requestIds: readonly string[], now: Date): Promise<void>;
  createPodFromMatchRequests(input: CreatePodFromRequestsInput): Promise<StoredPodRecord | null>;
  createBotPodForUser(input: {
    userId: string;
    focusDurationSec: number;
    breakDurationSec: number;
  }): Promise<StoredPodRecord | null>;

  // Pod read/write & authorization
  listActivePods(): Promise<StoredPodRecord[]>;
  getPod(podId: string): Promise<StoredPodRecord | null>;
  assertMember(userId: string, podId: string): Promise<{ role: PodRole }>;
  assertLeader(userId: string, podId: string): Promise<void>;
  savePodTimerState(input: {
    podId: string;
    phase: PodPhase;
    round: number;
    phaseEndsAt: number | null;
    pausedRemainingMs: number | null;
    startedAt?: number | null;
    endedAt?: number | null;
    notesSnapshot?: string;
  }): Promise<void>;
  updateMemberRole(podId: string, userId: string, role: PodRole): Promise<void>;
  incrementFocusedSec(podId: string, increments: ReadonlyMap<string, number>): Promise<void>;

  // Yjs persistence
  saveYjsState(podId: string, yjsState: Uint8Array): Promise<void>;
  saveNotesSnapshot(podId: string, notesSnapshot: string): Promise<void>;

  // Question queue & Socratic hints
  addQuestion(input: {
    podId: string;
    authorId: string;
    text: string;
  }): Promise<{ ok: true; question: QuestionDTO } | { ok: false; code: 'QUESTION_LIMIT' }>;
  resolveQuestion(podId: string, questionId: string): Promise<QuestionDTO | null>;
  getQuestion(podId: string, questionId: string): Promise<QuestionDTO | null>;
  saveQuestionAiHint(questionId: string, hint: SocraticHint): Promise<void>;

  // Endorsements (FR-5.2)
  giveEndorsement(input: {
    podId: string;
    fromUserId: string;
    toUserId: string;
  }): Promise<{ ok: true; created: boolean }>;
  getUserKarma(userId: string): Promise<number>;
}
