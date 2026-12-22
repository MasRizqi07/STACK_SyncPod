import type { PrismaClient } from '@syncpod/db';

// Fixed advisory lock key dedicated to SyncPod single-instance realtime guard (C1.6c).
const INSTANCE_LOCK_KEY = 71642026n;

export interface InstanceLockHandle {
  release: () => Promise<void>;
}

export async function acquireInstanceLock(
  client: Pick<PrismaClient, '$queryRaw'>,
): Promise<InstanceLockHandle> {
  const rows = await client.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_lock(${INSTANCE_LOCK_KEY}) AS locked
  `;
  const locked = rows[0]?.locked === true;
  if (!locked) {
    throw new Error(
      'Another SyncPod realtime instance already holds the single-instance PostgreSQL advisory lock',
    );
  }

  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      await client.$queryRaw`SELECT pg_advisory_unlock(${INSTANCE_LOCK_KEY})`;
    },
  };
}
