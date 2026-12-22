import { MatchmakingShell } from '@/components/matchmaking';
import { getRealtimeMode } from '@/features/realtime/config';
import { getEnv } from '@/env';

export const dynamic = 'force-dynamic';

export default async function MatchmakingPage() {
  const isReal = getRealtimeMode() === 'real';
  const env = getEnv();
  const demoModeEnabled = env.DEMO_MODE === 'true';

  if (isReal) {
    const { requireSession } = await import('@/lib/session');
    const { signOutAction } = await import('@/app/actions/auth');
    const user = await requireSession('page');

    return (
      <MatchmakingShell
        demoModeEnabled={demoModeEnabled}
        realtimeUrl={env.NEXT_PUBLIC_REALTIME_URL}
        currentUser={{
          userId: user.userId,
          name: user.name,
          email: user.email ?? undefined,
        }}
        signOutAction={signOutAction}
      />
    );
  }

  return <MatchmakingShell demoModeEnabled={demoModeEnabled} />;
}
