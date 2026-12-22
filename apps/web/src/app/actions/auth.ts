'use server';

import { signIn, signOut } from '@/auth';

export async function signInWithGoogleAction(): Promise<void> {
  await signIn('google', { redirectTo: '/pod' });
}

export async function signOutAction(): Promise<void> {
  await signOut({ redirectTo: '/masuk' });
}
