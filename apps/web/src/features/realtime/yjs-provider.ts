import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_SIZE_LIMIT_ERROR = 99;

export interface YjsSyncClientOptions {
  baseUrl: string;
  podId: string;
  fetchToken: () => Promise<string>;
  userName?: string;
  userColor?: string;
  onStatusChange?: (status: 'connecting' | 'synced' | 'disconnected') => void;
  onSizeLimitError?: () => void;
}

/**
 * Thin browser WebSocket provider for `/yjs/:podId?token=` matching apps/realtime YjsHub (DESIGN B8, D3).
 */
export class YjsSyncClient {
  public readonly doc: Y.Doc;
  public readonly awareness: awarenessProtocol.Awareness;
  private readonly options: YjsSyncClientOptions;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: YjsSyncClientOptions) {
    this.options = options;
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);

    if (options.userName) {
      this.awareness.setLocalStateField('user', {
        name: options.userName,
        color: options.userColor ?? '#38BDF8',
        colorLight: 'rgba(56, 189, 248, 0.25)',
      });
    }

    this.doc.on('update', this.handleDocUpdate);
    this.awareness.on('update', this.handleAwarenessUpdate);
    void this.connect();
  }

  public get text(): Y.Text {
    return this.doc.getText('notes');
  }

  private handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    this.ws.send(encoding.toUint8Array(encoder));
  };

  private handleAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin === this || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const changed = added.concat(updated, removed);
    if (changed.length === 0) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_AWARENESS);
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed),
    );
    this.ws.send(encoding.toUint8Array(encoder));
  };

  private async connect(): Promise<void> {
    if (this.disposed) return;
    this.options.onStatusChange?.('connecting');

    let token: string;
    try {
      token = await this.options.fetchToken();
    } catch {
      this.scheduleReconnect();
      return;
    }

    if (this.disposed) return;
    const wsBase = this.options.baseUrl.replace(/^http/i, 'ws').replace(/\/+$/, '');
    const wsUrl = `${wsBase}/yjs/${encodeURIComponent(this.options.podId)}?token=${encodeURIComponent(token)}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.disposed) return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_SYNC);
      syncProtocol.writeSyncStep1(encoder, this.doc);
      ws.send(encoding.toUint8Array(encoder));

      const awEncoder = encoding.createEncoder();
      encoding.writeVarUint(awEncoder, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        awEncoder,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]),
      );
      ws.send(encoding.toUint8Array(awEncoder));
      this.options.onStatusChange?.('synced');
    });

    ws.addEventListener('message', (event: MessageEvent) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const decoder = decoding.createDecoder(new Uint8Array(event.data));
      const msgType = decoding.readVarUint(decoder);

      if (msgType === MSG_SYNC) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.readSyncMessage(decoder, encoder, this.doc, this);
        if (encoding.length(encoder) > 1 && ws.readyState === WebSocket.OPEN) {
          ws.send(encoding.toUint8Array(encoder));
        }
        return;
      }

      if (msgType === MSG_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(
          this.awareness,
          decoding.readVarUint8Array(decoder),
          this,
        );
        return;
      }

      if (msgType === MSG_SIZE_LIMIT_ERROR) {
        this.options.onSizeLimitError?.();
      }
    });

    ws.addEventListener('close', (event: CloseEvent) => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.options.onStatusChange?.('disconnected');
      // Do not reconnect when the server intentionally closed a completed pod (1000).
      if (!this.disposed && event.code !== 1000) {
        this.scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, 1500);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.doc.off('update', this.handleDocUpdate);
    this.awareness.off('update', this.handleAwarenessUpdate);
    if (this.ws) {
      this.ws.close(1000, 'Client disposed');
      this.ws = null;
    }
    this.awareness.destroy();
    this.doc.destroy();
  }
}
