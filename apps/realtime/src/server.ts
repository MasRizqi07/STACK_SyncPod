import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  type Server as HttpServer,
} from 'node:http';
import helmet from 'helmet';
import { Server as SocketIOServer } from 'socket.io';
import {
  endorseGivePayloadSchema,
  matchCancelPayloadSchema,
  matchEnqueuePayloadSchema,
  matchFallbackReplyPayloadSchema,
  podJoinPayloadSchema,
  podLeavePayloadSchema,
  podStartPayloadSchema,
  presenceSetPayloadSchema,
  queueAddPayloadSchema,
  queueResolvePayloadSchema,
  socraticAskPayloadSchema,
  timePingPayloadSchema,
  timerControlPayloadSchema,
  type Ack,
  type ClientToServerEvents,
  type ErrorCode,
  type ServerToClientEvents,
} from '@syncpod/shared';
import { createSocketAuthMiddleware } from './auth/socket-auth.js';
import { MatchService } from './matchmaking/match-service.js';
import { PodManager } from './pod/pod-manager.js';
import { SocraticService, type SocraticModelProvider } from './socratic/socratic-service.js';
import { PrismaRealtimeStore } from './store/prisma-store.js';
import type { RealtimeStore } from './store/types.js';
import { YjsHub } from './yjs/yjs-hub.js';

export interface RealtimeServerOptions {
  port: number;
  webOrigin: string;
  jwtSecret?: string;
  store?: RealtimeStore;
  focusDurationSec?: number;
  breakDurationSec?: number;
  maxRounds?: number;
  podIdleMinutes?: number;
  appTimezone?: string;
  demoMode?: boolean;
  geminiMock?: boolean;
  geminiModel?: string;
  geminiApiKey?: string;
  socraticProvider?: SocraticModelProvider;
  socraticTimeoutMs?: number;
  yjsMaxDocBytes?: number;
  yjsPersistDebounceMs?: number;
  matchIntervalMs?: number;
  fallbackGraceMs?: number;
  fallbackTtlMs?: number;
  disconnectGraceMs?: number;
  recoverOnStart?: boolean;
  now?: () => number;
}

export interface RealtimeServerHandle {
  httpServer: HttpServer;
  io: SocketIOServer<ClientToServerEvents, ServerToClientEvents>;
  port: number;
  podManager: PodManager;
  matchService: MatchService;
  yjsHub: YjsHub;
  socraticService: SocraticService;
  close: () => Promise<void>;
}

function applyCorsHeaders(
  res: ServerResponse,
  originHeader: string | undefined,
  allowedOrigin: string,
): void {
  if (originHeader && originHeader === allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
}

function fail<T>(code: ErrorCode, message: string): Ack<T> {
  return { ok: false, error: { code, message } };
}

function safeAck<T>(ack: ((res: Ack<T>) => void) | undefined, payload: Ack<T>): void {
  if (typeof ack === 'function') {
    ack(payload);
  }
}

export async function createRealtimeServer(
  options: RealtimeServerOptions,
): Promise<RealtimeServerHandle> {
  // Disable HSTS so Bandung LAN HTTP demo works cleanly (PHASES_3-9 §4.10).
  const helmetMiddleware = helmet({
    strictTransportSecurity: false,
  });

  const now = options.now ?? (() => Date.now());
  const store = options.store ?? new PrismaRealtimeStore();
  const jwtSecret = options.jwtSecret ?? '';
  const focusDurationSec = options.focusDurationSec ?? 1500;
  const breakDurationSec = options.breakDurationSec ?? 300;
  const maxRounds = options.maxRounds ?? 4;
  const podIdleMinutes = options.podIdleMinutes ?? 15;
  const appTimezone = options.appTimezone ?? 'Asia/Jakarta';
  const demoMode = options.demoMode ?? false;

  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    helmetMiddleware(req, res, () => {
      applyCorsHeaders(res, req.headers.origin, options.webOrigin);

      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') {
        const body = JSON.stringify({
          ok: true,
          service: 'realtime',
          uptimeSec: Math.round(process.uptime()),
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(body);
        return;
      }

      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
    });
  });

  const io = new SocketIOServer<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    cors: {
      origin: options.webOrigin,
      credentials: true,
    },
  });

  if (jwtSecret.trim().length >= 32) {
    io.use(createSocketAuthMiddleware(jwtSecret));
  } else {
    io.use((_socket, next) => next(new Error('UNAUTHENTICATED')));
  }

  const yjsHub = new YjsHub({
    store,
    jwtSecret,
    maxDocBytes: options.yjsMaxDocBytes,
    persistDebounceMs: options.yjsPersistDebounceMs,
  });
  yjsHub.attach(httpServer);

  const podManager = new PodManager({
    store,
    maxRounds,
    podIdleMinutes,
    disconnectGraceMs: options.disconnectGraceMs,
    now,
    callbacks: {
      broadcastPodState: (podId, snapshot) => {
        io.to(`pod:${podId}`).emit('pod:state', snapshot);
      },
      broadcastPresence: (podId, userId, status) => {
        io.to(`pod:${podId}`).emit('presence:update', { userId, status });
      },
      broadcastQueue: (podId, questions) => {
        io.to(`pod:${podId}`).emit('queue:update', { questions });
      },
      finalizeYjsPod: (podId) => yjsHub.finalizePod(podId),
    },
  });

  const matchService = new MatchService({
    store,
    focusDurationSec,
    breakDurationSec,
    appTimezone,
    demoMode,
    matchIntervalMs: options.matchIntervalMs,
    fallbackGraceMs: options.fallbackGraceMs,
    fallbackTtlMs: options.fallbackTtlMs,
    now,
    callbacks: {
      emitToUser: (userId, event, payload) => {
        // Emit to the user's personal Socket.IO room so multi-tab sessions stay in sync.
        io.to(`user:${userId}`).emit(event, payload as never);
      },
      onPodCreated: (pod) => {
        podManager.registerNewPod(pod);
      },
    },
  });

  const socraticService = new SocraticService({
    store,
    getNotesText: (podId) => yjsHub.getNotesText(podId),
    setMemberStatus: (podId, userId, action) => {
      podManager.setServerGeminiStatus(podId, userId, action);
    },
    onResult: (podId, questionId, hint) => {
      podManager.applySocraticHint(podId, questionId, hint);
      io.to(`pod:${podId}`).emit('socratic:result', { questionId, hint });
    },
    onError: (podId, questionId, code, retryAfterMs) => {
      io.to(`pod:${podId}`).emit('socratic:error', {
        questionId,
        code,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    },
    geminiMock: options.geminiMock ?? true,
    geminiModel: options.geminiModel ?? 'gemini-3.8-flash',
    geminiApiKey: options.geminiApiKey,
    provider: options.socraticProvider,
    timeoutMs: options.socraticTimeoutMs,
  });

  io.on('connection', (socket) => {
    const userId = String(socket.data.userId ?? '');
    if (!userId) {
      socket.disconnect(true);
      return;
    }

    void socket.join(`user:${userId}`);

    socket.on('time:ping', (rawPayload, ack) => {
      const parsed = timePingPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid time:ping payload'));
        return;
      }
      safeAck(ack, {
        ok: true,
        data: { t0: parsed.data.t0, serverNow: now() },
      });
    });

    socket.on('match:enqueue', async (rawPayload, ack) => {
      const parsed = matchEnqueuePayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid match:enqueue payload'));
        return;
      }
      const res = await matchService.enqueue(userId, parsed.data);
      safeAck(ack, res);
    });

    socket.on('match:cancel', async (rawPayload, ack) => {
      const parsed = matchCancelPayloadSchema.safeParse(rawPayload ?? {});
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid match:cancel payload'));
        return;
      }
      const res = await matchService.cancel(userId);
      safeAck(ack, res);
    });

    socket.on('match:fallback-reply', async (rawPayload, ack) => {
      const parsed = matchFallbackReplyPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid match:fallback-reply payload'));
        return;
      }
      const res = await matchService.replyFallbackOffer(userId, parsed.data);
      safeAck(ack, res);
    });

    socket.on('pod:join', async (rawPayload, ack) => {
      const parsed = podJoinPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid pod:join payload'));
        return;
      }
      const res = await podManager.joinPod(userId, parsed.data.podId, socket.id);
      if (res.ok) {
        await socket.join(`pod:${parsed.data.podId}`);
      }
      safeAck(ack, res);
    });

    socket.on('pod:leave', async (rawPayload, ack) => {
      const parsed = podLeavePayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid pod:leave payload'));
        return;
      }
      await socket.leave(`pod:${parsed.data.podId}`);
      const res = await podManager.leavePod(userId, parsed.data.podId, socket.id);
      safeAck(ack, res);
    });

    socket.on('pod:start', async (rawPayload, ack) => {
      const parsed = podStartPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid pod:start payload'));
        return;
      }
      const res = await podManager.startPod(userId, parsed.data.podId);
      safeAck(ack, res);
    });

    socket.on('timer:control', async (rawPayload, ack) => {
      const parsed = timerControlPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid timer:control payload'));
        return;
      }
      const res = await podManager.controlTimer(userId, parsed.data.podId, parsed.data.action);
      safeAck(ack, res);
    });

    socket.on('presence:set', async (rawPayload, ack) => {
      const parsed = presenceSetPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid presence:set payload'));
        return;
      }
      const res = await podManager.setPresence(userId, parsed.data.podId, parsed.data.status);
      safeAck(ack, res);
    });

    socket.on('queue:add', async (rawPayload, ack) => {
      const parsed = queueAddPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid queue:add payload'));
        return;
      }
      const res = await podManager.addQuestion(userId, parsed.data.podId, parsed.data.text);
      safeAck(ack, res);
    });

    socket.on('queue:resolve', async (rawPayload, ack) => {
      const parsed = queueResolvePayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid queue:resolve payload'));
        return;
      }
      const res = await podManager.resolveQuestion(
        userId,
        parsed.data.podId,
        parsed.data.questionId,
      );
      safeAck(ack, res);
    });

    socket.on('socratic:ask', async (rawPayload, ack) => {
      const parsed = socraticAskPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid socratic:ask payload'));
        return;
      }
      try {
        await store.assertMember(userId, parsed.data.podId);
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? (err as { code: ErrorCode }).code
            : 'NOT_A_MEMBER';
        safeAck(ack, fail(code, 'Not authorized for this pod'));
        return;
      }

      const res = await socraticService.ask({
        podId: parsed.data.podId,
        questionId: parsed.data.questionId,
        callerUserId: userId,
      });
      if (!res.ok) {
        safeAck(ack, fail(res.code, res.message));
        return;
      }
      safeAck(ack, { ok: true, data: { accepted: true } });
    });

    socket.on('endorse:give', async (rawPayload, ack) => {
      const parsed = endorseGivePayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        safeAck(ack, fail('VALIDATION_FAILED', 'Invalid endorse:give payload'));
        return;
      }
      const res = await podManager.giveEndorsement(
        userId,
        parsed.data.podId,
        parsed.data.toUserId,
      );
      safeAck(ack, res);
    });

    // D8: Strictly gated to DEMO_MODE=true on server; returns FORBIDDEN otherwise.
    (socket as unknown as {
      on: (ev: string, fn: (payload: unknown, ack?: (res: Ack<{ podId: string }>) => void) => void) => void;
    }).on('demo:fill-bots', async (_rawPayload, ack) => {
      const res = await matchService.fillWithBots(userId);
      safeAck(ack, res);
    });

    socket.on('disconnect', () => {
      void podManager.handleSocketDisconnect(userId, socket.id);
    });
  });

  if (options.recoverOnStart) {
    await podManager.recoverActivePods();
  }

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : options.port;

  return {
    httpServer,
    io,
    port: actualPort,
    podManager,
    matchService,
    yjsHub,
    socraticService,
    close: async () => {
      matchService.dispose();
      podManager.dispose();
      await yjsHub.close();
      await new Promise<void>((resolve, reject) => {
        io.close((err?: Error) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}
