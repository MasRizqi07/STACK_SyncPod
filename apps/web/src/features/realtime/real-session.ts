import { RealRealtimeClient } from './real-client';

let sharedRealClient: RealRealtimeClient | null = null;
let sharedRealKey = '';

export function getSharedRealRealtimeClient(
  realtimeUrl: string,
  currentUserId?: string,
): RealRealtimeClient {
  const key = `${realtimeUrl}::${currentUserId ?? ''}`;
  if (sharedRealClient && sharedRealKey === key) {
    return sharedRealClient;
  }
  if (sharedRealClient) {
    sharedRealClient.dispose();
  }
  sharedRealClient = new RealRealtimeClient({
    realtimeUrl,
    currentUserId,
  });
  sharedRealKey = key;
  return sharedRealClient;
}
