import { SummaryShell } from '@/components/summary';
import { EmptyState } from '@/components/common';
import { COPY, getErrorCopy } from '@/copy';
import { getEnv } from '@/env';
import { getRealtimeMode } from '@/features/realtime/config';

export const dynamic = 'force-dynamic';

interface PodSummaryPageProps {
  params: Promise<{ podId: string }>;
}

export default async function PodSummaryPage({ params }: PodSummaryPageProps) {
  const { podId } = await params;

  if (getRealtimeMode() === 'real') {
    const { requireSession } = await import('@/lib/session');
    const { assertPodMember, AuthzError, getPodSummaryProjection } = await import('@syncpod/db');
    const user = await requireSession('page');

    try {
      await assertPodMember(user.userId, podId);
    } catch (err) {
      if (err instanceof AuthzError) {
        const copy = getErrorCopy(err.code);
        return (
          <main
            id="main-content"
            className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-6 py-12"
          >
            <EmptyState
              title={COPY.cockpit.podNotFoundTitle}
              message={copy.message}
              actionLabel={copy.actionLabel ?? COPY.summary.backToMatchmaking}
              href={copy.actionHref ?? '/pod'}
            />
          </main>
        );
      }
      throw err;
    }

    const projection = await getPodSummaryProjection(podId, user.userId);
    if (!projection) {
      return (
        <main
          id="main-content"
          className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-6 py-12"
        >
          <EmptyState
            title={COPY.cockpit.podNotFoundTitle}
            message={COPY.cockpit.podNotFoundBody}
            actionLabel={COPY.summary.backToMatchmaking}
            href="/pod"
          />
        </main>
      );
    }

    return (
      <SummaryShell
        podId={podId}
        realtimeUrl={getEnv().NEXT_PUBLIC_REALTIME_URL}
        currentUserId={user.userId}
        initialProjection={projection}
      />
    );
  }

  return <SummaryShell podId={podId} />;
}
