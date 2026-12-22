import { afterEach, describe, expect, it } from 'vitest';
import { io as createIoClient, type Socket } from 'socket.io-client';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import WebSocket from 'ws';
import { signRealtimeToken } from '@syncpod/shared/server';
import type { Ack, ClientToServerEvents, PodSnapshot, ServerToClientEvents } from '@syncpod/shared';
import { createRealtimeServer, type RealtimeServerHandle } from '../src/server.js';
import { MemoryRealtimeStore } from '../src/store/memory-store.js';

const TEST_SECRET = 'syncpod-test-realtime-secret-minimum-32-chars-12345';

type TypedClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

function connectClient(
  port: number,
  token: string,
): Promise<TypedClientSocket> {
  return new Promise((resolve, reject) => {
    const socket: TypedClientSocket = createIoClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      auth: { token },
      reconnection: false,
    });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (err) => {
      socket.close();
      reject(err);
    });
  });
}

function emitAck<T>(
  socket: TypedClientSocket,
  event: keyof ClientToServerEvents,
  payload: unknown,
): Promise<Ack<T>> {
  return new Promise((resolve) => {
    (socket.emit as (ev: string, data: unknown, ack: (res: Ack<T>) => void) => void)(
      event,
      payload,
      (res: Ack<T>) => resolve(res),
    );
  });
}

function connectYjsClient(port: number, podId: string, token: string): Promise<{
  ws: WebSocket;
  doc: Y.Doc;
  waitForSync: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const doc = new Y.Doc();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/yjs/${encodeURIComponent(podId)}?token=${encodeURIComponent(token)}`);
    ws.binaryType = 'arraybuffer';

    let syncedResolve: (() => void) | null = null;
    const syncedPromise = new Promise<void>((r) => {
      syncedResolve = r;
    });

    ws.on('open', () => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      syncProtocol.writeSyncStep1(encoder, doc);
      ws.send(encoding.toUint8Array(encoder));
      resolve({ ws, doc, waitForSync: () => syncedPromise });
    });

    ws.on('error', (err) => reject(err));

    ws.on('message', (raw) => {
      const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw as Buffer);
      const decoder = decoding.createDecoder(bytes);
      const msgType = decoding.readVarUint(decoder);
      if (msgType === 0) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, 0);
        syncProtocol.readSyncMessage(decoder, encoder, doc, 'remote');
        if (encoding.length(encoder) > 1 && ws.readyState === WebSocket.OPEN) {
          ws.send(encoding.toUint8Array(encoder));
        }
        syncedResolve?.();
      }
    });

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote' || ws.readyState !== WebSocket.OPEN) return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      syncProtocol.writeUpdate(encoder, update);
      ws.send(encoding.toUint8Array(encoder));
    });
  });
}

describe('Realtime server end-to-end Socket.IO + Yjs integration (Phases 4 to 8)', () => {
  const handles: RealtimeServerHandle[] = [];
  const sockets: TypedClientSocket[] = [];

  afterEach(async () => {
    for (const s of sockets) s.close();
    sockets.length = 0;
    for (const h of handles) await h.close();
    handles.length = 0;
  });

  it('rejects missing, expired, wrong-secret, and tampered JWT handshakes', async () => {
    const store = new MemoryRealtimeStore();
    const server = await createRealtimeServer({
      port: 0,
      webOrigin: 'http://localhost:3000',
      jwtSecret: TEST_SECRET,
      store,
      matchIntervalMs: 0,
    });
    handles.push(server);

    await expect(connectClient(server.port, '')).rejects.toThrow();

    const expired = await signRealtimeToken({
      userId: 'u1',
      secret: TEST_SECRET,
      nowSec: Math.floor(Date.now() / 1000) - 600,
      ttlSec: 60,
    });
    await expect(connectClient(server.port, expired.token)).rejects.toThrow('TOKEN_EXPIRED');

    const wrongSecret = await signRealtimeToken({
      userId: 'u1',
      secret: 'another-completely-different-secret-32-chars!!',
    });
    await expect(connectClient(server.port, wrongSecret.token)).rejects.toThrow();

    const valid = await signRealtimeToken({ userId: 'u1', secret: TEST_SECRET });
    const tampered = `${valid.token.slice(0, -1)}${valid.token.endsWith('a') ? 'b' : 'a'}`;
    await expect(connectClient(server.port, tampered)).rejects.toThrow();
  });

  it('runs full 4-client match -> timer -> authz -> Yjs CRDT convergence -> queue -> Socratic -> END -> endorse flow', async () => {
    const store = new MemoryRealtimeStore([
      { id: 'u1', email: 'u1@demo.syncpod.local', name: 'Rizqi', universityName: 'ITATS' },
      { id: 'u2', email: 'u2@demo.syncpod.local', name: 'Rifqi', universityName: 'ITATS' },
      { id: 'u3', email: 'u3@demo.syncpod.local', name: 'Farhan', universityName: 'ITATS' },
      { id: 'u4', email: 'u4@demo.syncpod.local', name: 'Rivan', universityName: 'ITATS' },
      { id: 'outsider', email: 'out@demo.syncpod.local', name: 'Outsider', universityName: 'ITATS' },
    ]);

    const fixedNow = new Date('2026-12-22T07:00:00.000Z').getTime(); // 14:00 WIB
    const server = await createRealtimeServer({
      port: 0,
      webOrigin: 'http://localhost:3000',
      jwtSecret: TEST_SECRET,
      store,
      focusDurationSec: 60,
      breakDurationSec: 20,
      geminiMock: true,
      matchIntervalMs: 0,
      yjsPersistDebounceMs: 50,
      now: () => fixedNow,
    });
    handles.push(server);

    const tokens = await Promise.all(
      ['u1', 'u2', 'u3', 'u4', 'outsider'].map((id) =>
        signRealtimeToken({ userId: id, secret: TEST_SECRET }),
      ),
    );
    const [s1, s2, s3, s4, sOut] = await Promise.all(
      tokens.map((t) => connectClient(server.port, t.token)),
    );
    sockets.push(s1!, s2!, s3!, s4!, sOut!);

    // 1. Matchmaking 4 clients -> 1 pod
    const foundPodIds: string[] = [];
    const foundPromise = new Promise<string>((resolve) => {
      s1!.once('match:found', (ev) => {
        foundPodIds.push(ev.podId);
        resolve(ev.podId);
      });
    });

    const enqueuePayload = {
      moduleId: 'mod-dijkstra',
      urgency: 'QUIZ_PREP',
      windowStart: fixedNow,
      windowEnd: fixedNow + 30 * 60_000,
    };

    const [e1, e2, e3, e4] = await Promise.all([
      emitAck(s1!, 'match:enqueue', enqueuePayload),
      emitAck(s2!, 'match:enqueue', enqueuePayload),
      emitAck(s3!, 'match:enqueue', enqueuePayload),
      emitAck(s4!, 'match:enqueue', enqueuePayload),
    ]);
    expect(e1.ok && e2.ok && e3.ok && e4.ok).toBe(true);

    const podId = await foundPromise;
    expect(foundPodIds).toHaveLength(1);

    // 2. Outsider blocked with NOT_A_MEMBER; members join
    const outJoin = await emitAck<PodSnapshot>(sOut!, 'pod:join', { podId });
    expect(outJoin.ok).toBe(false);
    if (!outJoin.ok) expect(outJoin.error.code).toBe('NOT_A_MEMBER');

    const j1 = await emitAck<PodSnapshot>(s1!, 'pod:join', { podId });
    const j2 = await emitAck<PodSnapshot>(s2!, 'pod:join', { podId });
    expect(j1.ok && j2.ok).toBe(true);
    if (!j1.ok) return;
    expect(j1.data.phase).toBe('LOBBY');

    // Determine actual leader socket
    const leaderSocket = [s1!, s2!, s3!, s4!][['u1', 'u2', 'u3', 'u4'].indexOf(j1.data.leaderId)]!;
    const memberSocket = leaderSocket === s1 ? s2! : s1!;
    const memberUserId = leaderSocket === s1 ? 'u2' : 'u1';

    // Non-leader start rejected with FORBIDDEN
    const badStart = await emitAck<PodSnapshot>(memberSocket, 'pod:start', { podId });
    expect(badStart.ok).toBe(false);
    if (!badStart.ok) expect(badStart.error.code).toBe('FORBIDDEN');

    // Leader starts FOCUS
    const goodStart = await emitAck<PodSnapshot>(leaderSocket, 'pod:start', { podId });
    expect(goodStart.ok).toBe(true);
    if (goodStart.ok) expect(goodStart.data.phase).toBe('FOCUS');

    // 3. Yjs CRDT 2-client concurrent convergence + unauthorized WS upgrade rejection
    await expect(connectYjsClient(server.port, podId, tokens[4]!.token)).rejects.toThrow();

    const y1 = await connectYjsClient(server.port, podId, tokens[0]!.token);
    const y2 = await connectYjsClient(server.port, podId, tokens[1]!.token);
    await Promise.all([y1.waitForSync(), y2.waitForSync()]);

    for (let i = 0; i < 20; i += 1) {
      y1.doc.getText('notes').insert(0, `A${i}`);
      y2.doc.getText('notes').insert(0, `B${i}`);
    }
    await new Promise((r) => setTimeout(r, 150));
    expect(y1.doc.getText('notes').toString()).toBe(y2.doc.getText('notes').toString());
    expect(y1.doc.getText('notes').toString().length).toBeGreaterThan(40);

    // 4. Question queue + Socratic mock guide
    const qAdd = await emitAck<{ id: string }>(leaderSocket, 'queue:add', {
      podId,
      text: 'Kenapa Dijkstra gagal pada edge negatif?',
    });
    expect(qAdd.ok).toBe(true);
    if (!qAdd.ok) return;

    const qDup = await emitAck(leaderSocket, 'queue:add', { podId, text: 'Pertanyaan kedua' });
    expect(qDup.ok).toBe(false);
    if (!qDup.ok) expect(qDup.error.code).toBe('QUESTION_LIMIT');

    const hintPromise = new Promise<void>((resolve) => {
      leaderSocket.once('socratic:result', (ev) => {
        expect(ev.questionId).toBe(qAdd.data.id);
        expect(ev.hint.guidingQuestions).toHaveLength(3);
        resolve();
      });
    });
    const askAck = await emitAck(leaderSocket, 'socratic:ask', {
      podId,
      questionId: qAdd.data.id,
    });
    expect(askAck.ok).toBe(true);
    await hintPromise;

    // 5. END pod persists notesSnapshot + enables endorsement
    const endorseEarly = await emitAck(leaderSocket, 'endorse:give', {
      podId,
      toUserId: memberUserId,
    });
    expect(endorseEarly.ok).toBe(false);
    if (!endorseEarly.ok) expect(endorseEarly.error.code).toBe('INVALID_STATE');

    const endAck = await emitAck<PodSnapshot>(leaderSocket, 'timer:control', {
      podId,
      action: 'END',
    });
    expect(endAck.ok).toBe(true);
    y1.ws.close();
    y2.ws.close();

    const finalized = await store.getPod(podId);
    expect(finalized?.phase).toBe('COMPLETED');
    expect(finalized?.notesSnapshot.length).toBeGreaterThan(40);

    const endorseSelf = await emitAck(leaderSocket, 'endorse:give', {
      podId,
      toUserId: j1.data.leaderId,
    });
    expect(endorseSelf.ok).toBe(false);

    const endorseOk = await emitAck(leaderSocket, 'endorse:give', {
      podId,
      toUserId: memberUserId,
    });
    expect(endorseOk.ok).toBe(true);
    expect(await store.getUserKarma(memberUserId)).toBe(1);
  });
});
