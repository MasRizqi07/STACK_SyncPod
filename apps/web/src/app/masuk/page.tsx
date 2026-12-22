import { redirect } from 'next/navigation';
import { COPY } from '@/copy';
import { MasukCard } from '@/components/auth';
import { getRealtimeMode } from '@/features/realtime/config';
import { getEnv } from '@/env';

export const dynamic = 'force-dynamic';

interface MasukPageProps {
  searchParams: Promise<{ error?: string | string[] }>;
}

export default async function MasukPage({ searchParams }: MasukPageProps) {
  const isReal = getRealtimeMode() === 'real';
  let googleSignInAction: (() => Promise<void>) | undefined;

  if (isReal) {
    const { auth } = await import('@/auth');
    const session = await auth();
    if (session?.user?.id) {
      redirect('/pod');
    }
    const { signInWithGoogleAction } = await import('@/app/actions/auth');
    googleSignInAction = signInWithGoogleAction;
  }

  const params = await searchParams;
  const rawError = Array.isArray(params.error) ? params.error[0] : params.error;
  const initialError = rawError === 'AccessDenied' ? COPY.auth.domainRejected : null;
  const demoModeEnabled = getEnv().DEMO_MODE === 'true';

  return (
    <MasukCard
      demoModeEnabled={demoModeEnabled}
      initialError={initialError}
      googleSignInAction={googleSignInAction}
    />
  );
}
