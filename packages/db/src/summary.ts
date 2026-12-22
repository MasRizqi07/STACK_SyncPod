import { BOT_EMAIL_SET, socraticHintSchema, type PodSnapshot, type SocraticHint } from '@syncpod/shared';
import { db } from './index.js';

export interface SummaryProjection {
  snapshot: PodSnapshot;
  notesSnapshot: string;
  completedAtMs: number;
  endorsedToUserIds: string[];
  karmaByUserId: Record<string, number>;
}

function parseAiHint(raw: unknown): SocraticHint | null {
  if (raw === null || raw === undefined) return null;
  const parsed = socraticHintSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function isSimulatedEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return BOT_EMAIL_SET.has(normalized) || normalized.endsWith('@bot.syncpod.local');
}

/**
 * CQRS Read Model for /pod/[podId]/selesai (DESIGN B3, FR-5.1, FR-5.2).
 * Karma is derived strictly from COUNT(Endorsement) received, never a stored column.
 */
export async function getPodSummaryProjection(
  podId: string,
  viewerUserId: string,
): Promise<SummaryProjection | null> {
  const pod = await db.sprintPod.findUnique({
    where: { id: podId },
    include: {
      module: {
        include: {
          course: true,
          parent: {
            include: { parent: true },
          },
        },
      },
      members: {
        include: { user: true },
        orderBy: { joinedAt: 'asc' },
      },
      questions: {
        include: { author: true },
        orderBy: { createdAt: 'asc' },
      },
      endorsements: {
        where: { fromUserId: viewerUserId },
        select: { toUserId: true },
      },
    },
  });

  if (!pod) return null;

  const memberIds = pod.members.map((m) => m.userId);
  const karmaGroups =
    memberIds.length > 0
      ? await db.endorsement.groupBy({
          by: ['toUserId'],
          where: { toUserId: { in: memberIds } },
          _count: { _all: true },
        })
      : [];

  const karmaByUserId: Record<string, number> = {};
  for (const id of memberIds) {
    karmaByUserId[id] = 0;
  }
  for (const row of karmaGroups) {
    karmaByUserId[row.toUserId] = row._count._all;
  }

  const pathParts: string[] = [pod.module.course.title];
  if (pod.module.parent?.parent) pathParts.push(pod.module.parent.parent.title);
  if (pod.module.parent) pathParts.push(pod.module.parent.title);
  pathParts.push(pod.module.title);

  const leader = pod.members.find((m) => m.role === 'LEADER') ?? pod.members[0];

  const snapshot: PodSnapshot = {
    podId: pod.id,
    module: {
      id: pod.module.id,
      title: pod.module.title,
      path: pathParts,
    },
    phase: pod.phase,
    round: pod.round,
    phaseEndsAt: pod.phaseEndsAt ? pod.phaseEndsAt.getTime() : null,
    pausedRemainingMs: pod.pausedRemainingMs ?? null,
    phaseDurationSec: pod.phase === 'BREAK' ? pod.breakDurationSec : pod.focusDurationSec,
    serverNow: Date.now(),
    leaderId: leader?.userId ?? '',
    members: pod.members.map((m) => ({
      userId: m.userId,
      name: m.user.name,
      universityName: m.user.universityName,
      role: m.role,
      status: 'DISCONNECTED',
      isSimulated: isSimulatedEmail(m.user.email) ? true : undefined,
      focusedSec: m.focusedSec,
    })),
    questions: pod.questions.map((q) => ({
      id: q.id,
      podId: q.podId,
      authorId: q.authorId,
      authorName: q.author.name,
      text: q.text,
      aiHint: parseAiHint(q.aiHint),
      resolved: q.resolved,
      createdAt: q.createdAt.getTime(),
    })),
  };

  return {
    snapshot,
    notesSnapshot: pod.notesSnapshot,
    completedAtMs: (pod.endedAt ?? pod.createdAt).getTime(),
    endorsedToUserIds: pod.endorsements.map((e) => e.toUserId),
    karmaByUserId,
  };
}
