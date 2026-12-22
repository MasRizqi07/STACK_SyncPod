import { io, type Socket } from 'socket.io-client';
import type {
  Ack,
  ClientToServerEvents,
  EndorseGivePayload,
  MatchCancelPayload,
  MatchEnqueuePayload,
  MatchEnqueueResult,
  MatchFallbackReplyPayload,
  PodIdPayload,
  PodSnapshot,
  PresenceSetPayload,
  QuestionDTO,
  QueueAddPayload,
  QueueResolvePayload,
  ServerToClientEvents,
  SocraticAskPayload,
  TimePingPayload,
  TimePingResult,
  TimerControlPayload,
} from '@syncpod/shared';
import type { ConnectionState, RealtimeClient, Unsubscribe } from './types';

export interface RealRealtimeClientOptions {
  realtimeUrl: string;
  currentUserId?: string;
  fetchToken?: () => Promise<{ token: string; userId?: string }>;
  ackTimeoutMs?: number;
}

const DEFAULT_ACK_TIMEOUT_MS = 10_000;

async function defaultFetchToken(): Promise<{ token: string }> {
  const res = await fetch('/api/realtime/token', {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`UNAUTHENTICATED:${res.status}`);
  }
  const data = (await res.json()) as { token?: string };
  if (!data.token) {
    throw new Error('UNAUTHENTICATED:EMPTY_TOKEN');
  }
  return { token: data.token };
}

/**
 * Production Socket.IO implementation of RealtimeClient matching DESIGN.md B5 1:1.
 * Automatically fetches short-lived HS256 JWTs and refreshes expired tokens on reconnect (FR-3.5).
 */
export class RealRealtimeClient implements RealtimeClient {
  private readonly realtimeUrl: string;
  private readonly fetchTokenFn: () => Promise<{ token: string; userId?: string }>;
  private readonly ackTimeoutMs: number;
  private currentUserId: string;
  private socket: Socket<ServerToClientEvents, ClientToServerEvents> | null = null;
  private connectionState: ConnectionState = 'reconnecting';
  private readonly connectionListeners = new Set<(state: ConnectionState) => void>();
  private readonly notesByPod = new Map<string, string>();
  private readonly notesListeners = new Map<string, Set<(content: string) => void>>();
  private connectPromise: Promise<Socket<ServerToClientEvents, ClientToServerEvents>> | null = null;
  private disposed = false;

  constructor(options: RealRealtimeClientOptions) {
    this.realtimeUrl = options.realtimeUrl;
    this.currentUserId = options.currentUserId ?? '';
    this.fetchTokenFn = options.fetchToken ?? defaultFetchToken;
    this.ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    void this.ensureConnected().catch(() => {
      this.setConnectionState('disconnected');
    });
  }

  private setConnectionState(next: ConnectionState): void {
    if (this.connectionState === next) return;
    this.connectionState = next;
    for (const listener of this.connectionListeners) {
      listener(next);
    }
  }

  private async ensureConnected(): Promise<Socket<ServerToClientEvents, ClientToServerEvents>> {
    if (this.disposed) {
      throw new Error('Client disposed');
    }
    if (this.socket?.connected) {
      return this.socket;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.initSocket().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async initSocket(): Promise<Socket<ServerToClientEvents, ClientToServerEvents>> {
    const tokenRes = await this.fetchTokenFn();
    if (tokenRes.userId) {
      this.currentUserId = tokenRes.userId;
    }

    if (this.socket) {
      this.socket.auth = { token: tokenRes.token };
      if (!this.socket.connected) {
        this.socket.connect();
      }
      return this.waitForConnect(this.socket);
    }

    const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io(this.realtimeUrl, {
      transports: ['websocket', 'polling'],
      withCredentials: true,
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      auth: { token: tokenRes.token },
    });

    socket.on('connect', () => {
      this.setConnectionState('connected');
    });

    socket.on('disconnect', () => {
      if (!this.disposed) {
        this.setConnectionState('reconnecting');
      }
    });

    socket.on('connect_error', (err) => {
      if (this.disposed) return;
      this.setConnectionState('reconnecting');
      if (err.message === 'TOKEN_EXPIRED' || err.message === 'UNAUTHENTICATED') {
        void this.refreshAuthAndReconnect();
      }
    });

    this.socket = socket;
    return this.waitForConnect(socket);
  }

  private async refreshAuthAndReconnect(): Promise<void> {
    if (this.disposed || !this.socket) return;
    try {
      const fresh = await this.fetchTokenFn();
      if (fresh.userId) {
        this.currentUserId = fresh.userId;
      }
      if (!this.disposed && this.socket) {
        this.socket.auth = { token: fresh.token };
        this.socket.connect();
      }
    } catch {
      this.setConnectionState('disconnected');
    }
  }

  private waitForConnect(
    socket: Socket<ServerToClientEvents, ClientToServerEvents>,
  ): Promise<Socket<ServerToClientEvents, ClientToServerEvents>> {
    if (socket.connected) {
      this.setConnectionState('connected');
      return Promise.resolve(socket);
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Connection timeout'));
      }, this.ackTimeoutMs);

      const onConnect = () => {
        cleanup();
        this.setConnectionState('connected');
        resolve(socket);
      };

      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      const cleanup = () => {
        clearTimeout(timeout);
        socket.off('connect', onConnect);
        socket.off('connect_error', onError);
      };

      socket.once('connect', onConnect);
      socket.once('connect_error', onError);
    });
  }

  private async emitWithAck<K extends keyof ClientToServerEvents, TRes>(
    event: K,
    payload: Parameters<ClientToServerEvents[K]>[0],
  ): Promise<Ack<TRes>> {
    try {
      const socket = await this.ensureConnected();
      return await new Promise<Ack<TRes>>((resolve) => {
        const timer = setTimeout(() => {
          resolve({
            ok: false,
            error: { code: 'INVALID_STATE', message: 'Server response timeout' },
          });
        }, this.ackTimeoutMs);

        (socket.emit as (ev: string, data: unknown, ack: (res: Ack<TRes>) => void) => void)(
          event,
          payload,
          (res: Ack<TRes>) => {
            clearTimeout(timer);
            resolve(res);
          },
        );
      });
    } catch {
      return {
        ok: false,
        error: { code: 'UNAUTHENTICATED', message: 'Realtime server connection failed' },
      };
    }
  }

  public timePing(payload: TimePingPayload): Promise<Ack<TimePingResult>> {
    return this.emitWithAck('time:ping', payload);
  }

  public matchEnqueue(payload: MatchEnqueuePayload): Promise<Ack<MatchEnqueueResult>> {
    return this.emitWithAck('match:enqueue', payload);
  }

  public matchCancel(payload: MatchCancelPayload): Promise<Ack<{ cancelled: true }>> {
    return this.emitWithAck('match:cancel', payload);
  }

  public matchFallbackReply(
    payload: MatchFallbackReplyPayload,
  ): Promise<Ack<{ accepted: boolean }>> {
    return this.emitWithAck('match:fallback-reply', payload);
  }

  public podJoin(payload: PodIdPayload): Promise<Ack<PodSnapshot>> {
    return this.emitWithAck('pod:join', payload);
  }

  public podLeave(payload: PodIdPayload): Promise<Ack<{ left: true }>> {
    return this.emitWithAck('pod:leave', payload);
  }

  public podStart(payload: PodIdPayload): Promise<Ack<PodSnapshot>> {
    return this.emitWithAck('pod:start', payload);
  }

  public timerControl(payload: TimerControlPayload): Promise<Ack<PodSnapshot>> {
    return this.emitWithAck('timer:control', payload);
  }

  public presenceSet(payload: PresenceSetPayload): Promise<Ack<{ updated: true }>> {
    return this.emitWithAck('presence:set', payload);
  }

  public queueAdd(payload: QueueAddPayload): Promise<Ack<QuestionDTO>> {
    return this.emitWithAck('queue:add', payload);
  }

  public queueResolve(payload: QueueResolvePayload): Promise<Ack<{ resolved: true }>> {
    return this.emitWithAck('queue:resolve', payload);
  }

  public socraticAsk(payload: SocraticAskPayload): Promise<Ack<{ accepted: true }>> {
    return this.emitWithAck('socratic:ask', payload);
  }

  public endorseGive(payload: EndorseGivePayload): Promise<Ack<{ endorsed: true }>> {
    return this.emitWithAck('endorse:give', payload);
  }

  public async fillWithBots(): Promise<Ack<{ podId: string }>> {
    try {
      const socket = await this.ensureConnected();
      return await new Promise<Ack<{ podId: string }>>((resolve) => {
        const timer = setTimeout(() => {
          resolve({
            ok: false,
            error: { code: 'INVALID_STATE', message: 'Server response timeout' },
          });
        }, this.ackTimeoutMs);

        (socket.emit as (ev: string, data: unknown, ack: (res: Ack<{ podId: string }>) => void) => void)(
          'demo:fill-bots',
          {},
          (res) => {
            clearTimeout(timer);
            resolve(res);
          },
        );
      });
    } catch {
      return {
        ok: false,
        error: { code: 'UNAUTHENTICATED', message: 'Realtime server connection failed' },
      };
    }
  }

  public on<K extends keyof ServerToClientEvents>(
    event: K,
    listener: ServerToClientEvents[K],
  ): Unsubscribe {
    let active = true;
    const attach = (sock: Socket<ServerToClientEvents, ClientToServerEvents>) => {
      if (!active) return;
      sock.on(event, listener as never);
    };

    if (this.socket) {
      attach(this.socket);
    } else {
      void this.ensureConnected().then(attach).catch(() => undefined);
    }

    return () => {
      active = false;
      this.socket?.off(event, listener as never);
    };
  }

  public getCurrentUserId(): string {
    return this.currentUserId;
  }

  public getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  public onConnectionStateChange(listener: (state: ConnectionState) => void): Unsubscribe {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  public getNotes(podId: string): string {
    return this.notesByPod.get(podId) ?? '';
  }

  public updateNotes(podId: string, content: string): void {
    this.notesByPod.set(podId, content);
    const bucket = this.notesListeners.get(podId);
    if (bucket) {
      for (const listener of bucket) {
        listener(content);
      }
    }
  }

  public subscribeNotes(podId: string, listener: (content: string) => void): Unsubscribe {
    let bucket = this.notesListeners.get(podId);
    if (!bucket) {
      bucket = new Set();
      this.notesListeners.set(podId, bucket);
    }
    bucket.add(listener);
    return () => {
      bucket.delete(listener);
      if (bucket.size === 0) {
        this.notesListeners.delete(podId);
      }
    };
  }

  public dispose(): void {
    this.disposed = true;
    this.connectionListeners.clear();
    this.notesListeners.clear();
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
  }
}
