import type { Socket } from 'socket.io';
import { verifyRealtimeToken } from '@syncpod/shared/server';

export interface AuthenticatedSocketData {
  userId: string;
}

/**
 * Verifies short-lived HS256 realtime JWT on Socket.IO handshake (DESIGN B4, D39).
 * Never logs raw tokens. Sets socket.data.userId exclusively from verified token sub.
 */
export function createSocketAuthMiddleware(secret: string) {
  return async (socket: Socket, next: (err?: Error) => void): Promise<void> => {
    const authPayload = socket.handshake.auth as { token?: unknown } | undefined;
    const token = typeof authPayload?.token === 'string' ? authPayload.token : '';

    if (!token) {
      next(new Error('UNAUTHENTICATED'));
      return;
    }

    try {
      const verified = await verifyRealtimeToken(token, secret);
      socket.data.userId = verified.userId;
      next();
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'TOKEN_EXPIRED'
          ? 'TOKEN_EXPIRED'
          : 'UNAUTHENTICATED';
      next(new Error(code));
    }
  };
}
