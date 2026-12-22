import {
  assertPodLeader,
  assertPodMember,
  AuthzError,
  db,
  Prisma,
} from '@syncpod/db';
import {
  BOT_ACCOUNTS,
  BOT_EMAIL_SET,
  socraticHintSchema,
  type PodPhase,
  type PodRole,
  type QuestionDTO,
  type SocraticHint,
  type Urgency,
  type WaitingRequest,
} from '@syncpod/shared';
import type {
  CreatePodFromRequestsInput,
  RealtimeStore,
  StoredModuleInfo,
  StoredPodMember,
  StoredPodRecord,
} from './types.js';

const MATCHER_XACT_LOCK_KEY = 71642027n;

function isSimulatedEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return BOT_EMAIL_SET.has(normalized) || normalized.endsWith('@bot.syncpod.local');
}

function parseAiHint(raw: unknown): SocraticHint | null {
  if (raw === null || raw === undefined) return null;
  const parsed = socraticHintSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function resolveModulePath(moduleId: string): Promise<StoredModuleInfo | null> {
  const mod = await db.module.findUnique({
    where: { id: moduleId },
    include: {
      course: true,
      parent: {
        include: {
          parent: true,
        },
      },
    },
  });
  if (!mod) return null;

  const pathParts: string[] = [mod.course.title];
  if (mod.parent?.parent) pathParts.push(mod.parent.parent.title);
  if (mod.parent) pathParts.push(mod.parent.title);
  pathParts.push(mod.title);

  return {
    id: mod.id,
    title: mod.title,
    path: pathParts,
    isLeaf: mod.isLeaf,
  };
}

async function hydratePodRecord(podId: string): Promise<StoredPodRecord | null> {
  const pod = await db.sprintPod.findUnique({
    where: { id: podId },
    include: {
      members: {
        include: { user: true },
        orderBy: { joinedAt: 'asc' },
      },
      questions: {
        include: { author: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  if (!pod) return null;

  const modInfo = await resolveModulePath(pod.moduleId);
  const members: StoredPodMember[] = pod.members.map((m) => ({
    userId: m.userId,
    name: m.user.name,
    universityName: m.user.universityName,
    role: m.role,
    status: 'DISCONNECTED',
    isSimulated: isSimulatedEmail(m.user.email) ? true : undefined,
    focusedSec: m.focusedSec,
    joinedAt: m.joinedAt.getTime(),
  }));

  const leader = members.find((m) => m.role === 'LEADER') ?? members[0];
  const questions: QuestionDTO[] = pod.questions.map((q) => ({
    id: q.id,
    podId: q.podId,
    authorId: q.authorId,
    authorName: q.author.name,
    text: q.text,
    aiHint: parseAiHint(q.aiHint),
    resolved: q.resolved,
    createdAt: q.createdAt.getTime(),
  }));

  return {
    podId: pod.id,
    module: {
      id: pod.moduleId,
      title: modInfo?.title ?? pod.moduleId,
      path: modInfo?.path ?? [pod.moduleId],
    },
    phase: pod.phase,
    round: pod.round,
    phaseEndsAt: pod.phaseEndsAt ? pod.phaseEndsAt.getTime() : null,
    pausedRemainingMs: pod.pausedRemainingMs ?? null,
    focusDurationSec: pod.focusDurationSec,
    breakDurationSec: pod.breakDurationSec,
    leaderId: leader?.userId ?? '',
    notesSnapshot: pod.notesSnapshot,
    yjsState: pod.yjsState ? new Uint8Array(pod.yjsState) : null,
    startedAt: pod.startedAt ? pod.startedAt.getTime() : null,
    endedAt: pod.endedAt ? pod.endedAt.getTime() : null,
    members,
    questions,
  };
}

export class PrismaRealtimeStore implements RealtimeStore {
  public async getModuleInfo(moduleId: string): Promise<StoredModuleInfo | null> {
    return resolveModulePath(moduleId);
  }

  public async getActivePodIdForUser(userId: string): Promise<string | null> {
    const active = await db.podMember.findFirst({
      where: {
        userId,
        pod: {
          phase: { not: 'COMPLETED' },
        },
      },
      select: { podId: true },
      orderBy: { joinedAt: 'desc' },
    });
    return active?.podId ?? null;
  }

  public async createMatchRequest(input: {
    userId: string;
    moduleId: string;
    urgency: Urgency;
    windowStart: Date;
    windowEnd: Date;
    now: Date;
  }): Promise<{ ok: true; request: WaitingRequest } | { ok: false; code: 'ALREADY_MATCHING' }> {
    try {
      const created = await db.matchRequest.create({
        data: {
          userId: input.userId,
          moduleId: input.moduleId,
          urgency: input.urgency,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          status: 'WAITING',
          graceStartedAt: input.now,
        },
      });

      return {
        ok: true,
        request: {
          id: created.id,
          userId: created.userId,
          moduleId: created.moduleId,
          urgency: created.urgency,
          windowStart: created.windowStart,
          windowEnd: created.windowEnd,
          graceStartedAt: created.graceStartedAt,
          createdAt: created.createdAt,
        },
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { ok: false, code: 'ALREADY_MATCHING' };
      }
      throw err;
    }
  }

  public async cancelMatchRequest(userId: string): Promise<boolean> {
    const result = await db.matchRequest.updateMany({
      where: { userId, status: 'WAITING' },
      data: { status: 'CANCELLED' },
    });
    return result.count > 0;
  }

  public async listWaitingRequests(): Promise<WaitingRequest[]> {
    const rows = await db.matchRequest.findMany({
      where: { status: 'WAITING' },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      moduleId: r.moduleId,
      urgency: r.urgency,
      windowStart: r.windowStart,
      windowEnd: r.windowEnd,
      graceStartedAt: r.graceStartedAt,
      createdAt: r.createdAt,
    }));
  }

  public async resetGraceStartedAt(requestIds: readonly string[], now: Date): Promise<void> {
    if (requestIds.length === 0) return;
    await db.matchRequest.updateMany({
      where: { id: { in: [...requestIds] }, status: 'WAITING' },
      data: { graceStartedAt: now },
    });
  }

  public async createPodFromMatchRequests(
    input: CreatePodFromRequestsInput,
  ): Promise<StoredPodRecord | null> {
    if (input.requestIds.length === 0) return null;

    const podId = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${MATCHER_XACT_LOCK_KEY})`;

      const reqs = await tx.matchRequest.findMany({
        where: {
          id: { in: [...input.requestIds] },
          status: 'WAITING',
        },
        orderBy: { createdAt: 'asc' },
      });

      if (reqs.length !== input.requestIds.length) {
        return null;
      }

      const moduleId = reqs[0]!.moduleId;
      if (reqs.some((r) => r.moduleId !== moduleId)) {
        return null;
      }

      const pod = await tx.sprintPod.create({
        data: {
          moduleId,
          phase: 'LOBBY',
          round: 0,
          focusDurationSec: input.focusDurationSec,
          breakDurationSec: input.breakDurationSec,
          members: {
            create: reqs.map((req, idx) => ({
              userId: req.userId,
              role: idx === 0 ? 'LEADER' : 'MEMBER',
            })),
          },
        },
      });

      await tx.matchRequest.updateMany({
        where: { id: { in: reqs.map((r) => r.id) } },
        data: {
          status: 'MATCHED',
          podId: pod.id,
        },
      });

      return pod.id;
    });

    if (!podId) return null;
    return hydratePodRecord(podId);
  }

  public async createBotPodForUser(input: {
    userId: string;
    focusDurationSec: number;
    breakDurationSec: number;
  }): Promise<StoredPodRecord | null> {
    const podId = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${MATCHER_XACT_LOCK_KEY})`;

      const waiting = await tx.matchRequest.findFirst({
        where: { userId: input.userId, status: 'WAITING' },
      });
      if (!waiting) return null;

      const botUsers = await tx.user.findMany({
        where: {
          email: { in: BOT_ACCOUNTS.map((b) => b.email) },
        },
        orderBy: { email: 'asc' },
        take: 3,
      });

      const pod = await tx.sprintPod.create({
        data: {
          moduleId: waiting.moduleId,
          phase: 'LOBBY',
          round: 0,
          focusDurationSec: input.focusDurationSec,
          breakDurationSec: input.breakDurationSec,
          members: {
            create: [
              { userId: input.userId, role: 'LEADER' },
              ...botUsers.map((bot) => ({ userId: bot.id, role: 'MEMBER' as const })),
            ],
          },
        },
      });

      await tx.matchRequest.update({
        where: { id: waiting.id },
        data: { status: 'MATCHED', podId: pod.id },
      });

      return pod.id;
    });

    if (!podId) return null;
    return hydratePodRecord(podId);
  }

  public async listActivePods(): Promise<StoredPodRecord[]> {
    const active = await db.sprintPod.findMany({
      where: { phase: { not: 'COMPLETED' } },
      select: { id: true },
    });
    const records: StoredPodRecord[] = [];
    for (const item of active) {
      const hydrated = await hydratePodRecord(item.id);
      if (hydrated) records.push(hydrated);
    }
    return records;
  }

  public async getPod(podId: string): Promise<StoredPodRecord | null> {
    return hydratePodRecord(podId);
  }

  public async assertMember(userId: string, podId: string): Promise<{ role: PodRole }> {
    const membership = await assertPodMember(podId, userId);
    return { role: membership.role };
  }

  public async assertLeader(userId: string, podId: string): Promise<void> {
    await assertPodLeader(podId, userId);
  }

  public async savePodTimerState(input: {
    podId: string;
    phase: PodPhase;
    round: number;
    phaseEndsAt: number | null;
    pausedRemainingMs: number | null;
    startedAt?: number | null;
    endedAt?: number | null;
    notesSnapshot?: string;
  }): Promise<void> {
    await db.sprintPod.update({
      where: { id: input.podId },
      data: {
        phase: input.phase,
        round: input.round,
        phaseEndsAt: input.phaseEndsAt !== null ? new Date(input.phaseEndsAt) : null,
        pausedRemainingMs: input.pausedRemainingMs,
        ...(input.startedAt !== undefined
          ? { startedAt: input.startedAt !== null ? new Date(input.startedAt) : null }
          : {}),
        ...(input.endedAt !== undefined
          ? { endedAt: input.endedAt !== null ? new Date(input.endedAt) : null }
          : {}),
        ...(input.notesSnapshot !== undefined ? { notesSnapshot: input.notesSnapshot } : {}),
      },
    });
  }

  public async updateMemberRole(podId: string, userId: string, role: PodRole): Promise<void> {
    await db.podMember.update({
      where: { podId_userId: { podId, userId } },
      data: { role },
    });
  }

  public async incrementFocusedSec(
    podId: string,
    increments: ReadonlyMap<string, number>,
  ): Promise<void> {
    const ops = [];
    for (const [userId, delta] of increments.entries()) {
      const wholeSec = Math.floor(delta);
      if (wholeSec <= 0) continue;
      ops.push(
        db.podMember.update({
          where: { podId_userId: { podId, userId } },
          data: { focusedSec: { increment: wholeSec } },
        }),
      );
    }
    if (ops.length > 0) {
      await db.$transaction(ops);
    }
  }

  public async saveYjsState(podId: string, yjsState: Uint8Array): Promise<void> {
    await db.sprintPod.update({
      where: { id: podId },
      data: { yjsState: Buffer.from(yjsState) },
    });
  }

  public async saveNotesSnapshot(podId: string, notesSnapshot: string): Promise<void> {
    await db.sprintPod.update({
      where: { id: podId },
      data: { notesSnapshot },
    });
  }

  public async addQuestion(input: {
    podId: string;
    authorId: string;
    text: string;
  }): Promise<{ ok: true; question: QuestionDTO } | { ok: false; code: 'QUESTION_LIMIT' }> {
    try {
      const created = await db.question.create({
        data: {
          podId: input.podId,
          authorId: input.authorId,
          text: input.text,
        },
        include: { author: true },
      });

      return {
        ok: true,
        question: {
          id: created.id,
          podId: created.podId,
          authorId: created.authorId,
          authorName: created.author.name,
          text: created.text,
          aiHint: null,
          resolved: created.resolved,
          createdAt: created.createdAt.getTime(),
        },
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { ok: false, code: 'QUESTION_LIMIT' };
      }
      throw err;
    }
  }

  public async resolveQuestion(podId: string, questionId: string): Promise<QuestionDTO | null> {
    const existing = await db.question.findFirst({
      where: { id: questionId, podId },
      include: { author: true },
    });
    if (!existing) return null;

    const updated = await db.question.update({
      where: { id: existing.id },
      data: { resolved: true },
      include: { author: true },
    });

    return {
      id: updated.id,
      podId: updated.podId,
      authorId: updated.authorId,
      authorName: updated.author.name,
      text: updated.text,
      aiHint: parseAiHint(updated.aiHint),
      resolved: updated.resolved,
      createdAt: updated.createdAt.getTime(),
    };
  }

  public async getQuestion(podId: string, questionId: string): Promise<QuestionDTO | null> {
    const existing = await db.question.findFirst({
      where: { id: questionId, podId },
      include: { author: true },
    });
    if (!existing) return null;
    return {
      id: existing.id,
      podId: existing.podId,
      authorId: existing.authorId,
      authorName: existing.author.name,
      text: existing.text,
      aiHint: parseAiHint(existing.aiHint),
      resolved: existing.resolved,
      createdAt: existing.createdAt.getTime(),
    };
  }

  public async saveQuestionAiHint(questionId: string, hint: SocraticHint): Promise<void> {
    await db.question.update({
      where: { id: questionId },
      data: { aiHint: hint as unknown as Prisma.InputJsonValue },
    });
  }

  public async giveEndorsement(input: {
    podId: string;
    fromUserId: string;
    toUserId: string;
  }): Promise<{ ok: true; created: boolean }> {
    const existing = await db.endorsement.findUnique({
      where: {
        podId_fromUserId_toUserId: {
          podId: input.podId,
          fromUserId: input.fromUserId,
          toUserId: input.toUserId,
        },
      },
    });
    if (existing) {
      return { ok: true, created: false };
    }

    await db.endorsement.create({
      data: {
        podId: input.podId,
        fromUserId: input.fromUserId,
        toUserId: input.toUserId,
      },
    });
    return { ok: true, created: true };
  }

  public async getUserKarma(userId: string): Promise<number> {
    return db.endorsement.count({ where: { toUserId: userId } });
  }
}

export { AuthzError };
