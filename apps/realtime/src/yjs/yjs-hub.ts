import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { WebSocket, WebSocketServer } from 'ws';
import { verifyRealtimeToken } from '@syncpod/shared/server';
import type { RealtimeStore } from '../store/types.js';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_SIZE_LIMIT_ERROR = 99;

interface YjsRoom {
  podId: string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  clients: Map<WebSocket, Set<number>>;
  persistTimer: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
}

export interface YjsHubOptions {
  store: RealtimeStore;
  jwtSecret: string;
  maxDocBytes?: number;
  persistDebounceMs?: number;
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
  socket.destroy();
}

/**
 * Authenticated Yjs WebSocket Hub serving `/yjs/:podId` on the same HTTP server (DESIGN B8, D3).
 * Uses y-protocols + ws for explicit JWT upgrade checks, 200KB size cap, and 2s debounced persistence.
 */
export class YjsHub {
  private readonly store: RealtimeStore;
  private readonly jwtSecret: string;
  private readonly maxDocBytes: number;
  private readonly persistDebounceMs: number;
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, YjsRoom>();

  constructor(options: YjsHubOptions) {
    this.store = options.store;
    this.jwtSecret = options.jwtSecret;
    this.maxDocBytes = options.maxDocBytes ?? 200_000;
    this.persistDebounceMs = options.persistDebounceMs ?? 2000;
    this.wss = new WebSocketServer({ noServer: true });
  }

  public attach(httpServer: HttpServer): void {
    httpServer.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (!url.pathname.startsWith('/yjs/')) {
        return;
      }
      void this.handleUpgrade(request, socket, head, url);
    });
  }

  private async handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
  ): Promise<void> {
    const podId = decodeURIComponent(url.pathname.slice('/yjs/'.length)).trim();
    const token = url.searchParams.get('token') ?? '';

    if (!podId || !token) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    let userId: string;
    try {
      const verified = await verifyRealtimeToken(token, this.jwtSecret);
      userId = verified.userId;
    } catch {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    try {
      await this.store.assertMember(userId, podId);
    } catch {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const pod = await this.store.getPod(podId);
    if (!pod || pod.phase === 'COMPLETED') {
      rejectUpgrade(socket, 403, 'Pod Completed');
      return;
    }

    const room = await this.getOrLoadRoom(podId);

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.registerClient(room, ws);
    });
  }

  public async getOrLoadRoom(podId: string): Promise<YjsRoom> {
    const existing = this.rooms.get(podId);
    if (existing) {
      return existing;
    }

    const doc = new Y.Doc();
    const pod = await this.store.getPod(podId);
    if (pod?.yjsState && pod.yjsState.byteLength > 0) {
      Y.applyUpdate(doc, pod.yjsState, 'hydrate');
    } else if (pod?.notesSnapshot) {
      doc.getText('notes').insert(0, pod.notesSnapshot);
    }

    const awareness = new awarenessProtocol.Awareness(doc);
    const room: YjsRoom = {
      podId,
      doc,
      awareness,
      clients: new Map(),
      persistTimer: null,
      dirty: false,
    };

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'hydrate') return;

      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      const message = encoding.toUint8Array(encoder);

      for (const clientWs of room.clients.keys()) {
        if (clientWs !== origin && clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(message);
        }
      }

      this.schedulePersist(room);
    });

    awareness.on(
      'update',
      (
        { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown,
      ) => {
        const changed = added.concat(updated, removed);
        if (changed.length === 0) return;

        if (origin instanceof WebSocket) {
          const controlled = room.clients.get(origin);
          if (controlled) {
            for (const id of added) controlled.add(id);
            for (const id of removed) controlled.delete(id);
          }
        }

        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_AWARENESS);
        encoding.writeVarUint8Array(
          encoder,
          awarenessProtocol.encodeAwarenessUpdate(awareness, changed),
        );
        const payload = encoding.toUint8Array(encoder);

        for (const clientWs of room.clients.keys()) {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(payload);
          }
        }
      },
    );

    this.rooms.set(podId, room);
    return room;
  }

  private registerClient(room: YjsRoom, ws: WebSocket): void {
    room.clients.set(ws, new Set());

    // Initial Sync Step 1
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_SYNC);
    syncProtocol.writeSyncStep1(encoder, room.doc);
    ws.send(encoding.toUint8Array(encoder));

    // Initial Awareness states
    const awarenessStates = room.awareness.getStates();
    if (awarenessStates.size > 0) {
      const awEncoder = encoding.createEncoder();
      encoding.writeVarUint(awEncoder, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        awEncoder,
        awarenessProtocol.encodeAwarenessUpdate(room.awareness, Array.from(awarenessStates.keys())),
      );
      ws.send(encoding.toUint8Array(awEncoder));
    }

    ws.on('message', (rawData: Buffer | ArrayBuffer | Buffer[]) => {
      const bytes = Array.isArray(rawData)
        ? Buffer.concat(rawData)
        : rawData instanceof ArrayBuffer
          ? new Uint8Array(rawData)
          : new Uint8Array(rawData);

      this.handleClientMessage(room, ws, bytes);
    });

    ws.on('close', () => {
      const controlled = room.clients.get(ws);
      room.clients.delete(ws);
      if (controlled && controlled.size > 0) {
        awarenessProtocol.removeAwarenessStates(room.awareness, Array.from(controlled), null);
      }
    });
  }

  private handleClientMessage(room: YjsRoom, ws: WebSocket, bytes: Uint8Array): void {
    if (bytes.byteLength > this.maxDocBytes) {
      this.sendSizeLimitError(ws);
      return;
    }

    try {
      const decoder = decoding.createDecoder(bytes);
      const messageType = decoding.readVarUint(decoder);

      if (messageType === MSG_SYNC) {
        const currentBytes = Y.encodeStateAsUpdate(room.doc).byteLength;
        if (currentBytes + bytes.byteLength > this.maxDocBytes) {
          this.sendSizeLimitError(ws);
          return;
        }

        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.readSyncMessage(decoder, encoder, room.doc, ws);
        if (encoding.length(encoder) > 1 && ws.readyState === WebSocket.OPEN) {
          ws.send(encoding.toUint8Array(encoder));
        }
        return;
      }

      if (messageType === MSG_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(
          room.awareness,
          decoding.readVarUint8Array(decoder),
          ws,
        );
      }
    } catch {
      // Ignore malformed binary frame without crashing the room.
    }
  }

  private sendSizeLimitError(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_SIZE_LIMIT_ERROR);
    encoding.writeVarString(encoder, 'Document size limit exceeded');
    ws.send(encoding.toUint8Array(encoder));
  }

  private schedulePersist(room: YjsRoom): void {
    room.dirty = true;
    if (room.persistTimer) return;
    room.persistTimer = setTimeout(() => {
      room.persistTimer = null;
      void this.flushRoom(room.podId);
    }, this.persistDebounceMs);
  }

  public async flushRoom(podId: string): Promise<string> {
    const room = this.rooms.get(podId);
    if (!room) {
      const pod = await this.store.getPod(podId);
      return pod?.notesSnapshot ?? '';
    }

    if (room.persistTimer) {
      clearTimeout(room.persistTimer);
      room.persistTimer = null;
    }

    const encoded = Y.encodeStateAsUpdate(room.doc);
    const plainText = room.doc.getText('notes').toString();
    room.dirty = false;
    await this.store.saveYjsState(podId, encoded);
    await this.store.saveNotesSnapshot(podId, plainText);
    return plainText;
  }

  public async getNotesText(podId: string): Promise<string> {
    const room = this.rooms.get(podId);
    if (room) {
      return room.doc.getText('notes').toString();
    }
    const pod = await this.store.getPod(podId);
    if (pod?.yjsState && pod.yjsState.byteLength > 0) {
      const temp = new Y.Doc();
      Y.applyUpdate(temp, pod.yjsState);
      return temp.getText('notes').toString();
    }
    return pod?.notesSnapshot ?? '';
  }

  public async finalizePod(podId: string): Promise<string> {
    const text = await this.flushRoom(podId);
    const room = this.rooms.get(podId);
    if (room) {
      for (const ws of room.clients.keys()) {
        ws.close(1000, 'Pod completed');
      }
      room.clients.clear();
      room.awareness.destroy();
      room.doc.destroy();
      this.rooms.delete(podId);
    }
    return text;
  }

  public async close(): Promise<void> {
    for (const podId of Array.from(this.rooms.keys())) {
      await this.flushRoom(podId).catch(() => undefined);
      const room = this.rooms.get(podId);
      if (room) {
        for (const ws of room.clients.keys()) {
          ws.close(1001, 'Server shutting down');
        }
        room.awareness.destroy();
        room.doc.destroy();
        this.rooms.delete(podId);
      }
    }
    this.wss.close();
  }
}
