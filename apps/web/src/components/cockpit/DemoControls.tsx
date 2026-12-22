'use client';

import { useState } from 'react';
import { Flag, RotateCcw, SkipForward, Timer, WifiOff } from 'lucide-react';
import { COPY } from '@/copy';
import type { FakeRealtimeClient } from '@/features/realtime';

export interface DemoControlsProps {
  client: FakeRealtimeClient;
  podId: string;
  onEndSprint: () => Promise<void>;
  onReset: () => void;
}

export function DemoControls({ client, podId, onEndSprint, onReset }: DemoControlsProps) {
  const [disconnecting, setDisconnecting] = useState(false);

  function handleDisconnect8s(): void {
    if (disconnecting) return;
    setDisconnecting(true);
    client.setConnectionState('reconnecting');
    setTimeout(() => {
      client.setConnectionState('connected');
      setDisconnecting(false);
    }, 8000);
  }

  return (
    <section
      data-demo-controls="true"
      data-print-hide="true"
      aria-label={COPY.demo.controlsTitle}
      className="mb-3 rounded-[var(--radius-panel)] border border-amber/40 bg-surface-elevated px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-xs font-semibold text-amber">
          {COPY.demo.controlsTitle}
        </span>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={disconnecting}
            onClick={handleDisconnect8s}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--radius-control)] border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink-primary hover:border-amber disabled:opacity-50"
          >
            <WifiOff className="h-3.5 w-3.5 text-amber" aria-hidden="true" />
            <span>{COPY.demo.disconnect8s}</span>
          </button>

          <button
            type="button"
            onClick={() => client.jumpToLastSixtySecondsForDemo(podId)}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--radius-control)] border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink-primary hover:border-primary"
          >
            <Timer className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>{COPY.demo.jumpLast60s}</span>
          </button>

          <button
            type="button"
            onClick={() => void client.timerControl({ podId, action: 'SKIP' })}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--radius-control)] border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink-primary hover:border-border-active"
          >
            <SkipForward className="h-3.5 w-3.5 text-ink-secondary" aria-hidden="true" />
            <span>{COPY.demo.skipToBreak}</span>
          </button>

          <button
            type="button"
            onClick={() => void onEndSprint()}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--radius-control)] border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink-primary hover:border-danger hover:text-danger"
          >
            <Flag className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{COPY.demo.endSprint}</span>
          </button>

          <button
            type="button"
            onClick={onReset}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--radius-control)] border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink-secondary hover:border-border-active hover:text-ink-primary"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{COPY.demo.resetDemo}</span>
          </button>
        </div>
      </div>
    </section>
  );
}
