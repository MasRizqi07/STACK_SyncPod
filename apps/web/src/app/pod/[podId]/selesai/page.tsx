import { SummaryShell } from '@/components/summary';
import { EmptyState } from '@/components/common';
import { COPY, getErrorCopy } from '@/copy';
import { getRealtimeMode } from '@/features/realtime/config';

export const dynamic = 'force-dynamic';

interface PodSummaryPageProps {
  params: Promise<{ podId: string }>;
}

export default async function PodSummaryPage({ params }: PodSummaryPageProps) {
  const { podId } = await params;

  if (getRealtimeMode() === 'real') {
    const { requireSession } = await import('@/lib/session');
    const { assertPodMember, AuthzError } = await import('@syncpod/db');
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
  }

  return <SummaryShell podId={podId} />;
}
