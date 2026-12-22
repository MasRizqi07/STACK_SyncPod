'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { PodSnapshot } from '@syncpod/shared';
import {
  ArrowLeft,
  Award,
  BookOpen,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Printer,
  Users,
} from 'lucide-react';
import { COPY, getErrorCopy } from '@/copy';
import { ConnectionBanner, EmptyState, SocraticIcon, SummarySkeleton, Toast } from '@/components/common';
import { MarkdownPreview } from '@/components/cockpit';
import {
  getRealtimeMode,
  getSharedFakeRealtimeClient,
  type ConnectionState,
  type RealtimeClient,
} from '@/features/realtime';
import {
  buildSummaryMarkdown,
  formatDurationClock,
  formatSummaryDate,
} from '@/features/summary';

export interface SummaryShellInitialProjection {
  snapshot: PodSnapshot;
  notesSnapshot: string;
  completedAtMs: number;
  endorsedToUserIds: string[];
  karmaByUserId?: Record<string, number>;
}

export interface SummaryShellProps {
  podId: string;
  initialClient?: RealtimeClient;
  realtimeUrl?: string;
  currentUserId?: string;
  initialProjection?: SummaryShellInitialProjection;
}

export function SummaryShell({
  podId,
  initialClient,
  realtimeUrl,
  currentUserId: initialCurrentUserId,
  initialProjection,
}: SummaryShellProps) {
  const mode = getRealtimeMode();
  const clientRef = useRef<RealtimeClient | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [snapshot, setSnapshot] = useState<PodSnapshot | null>(
    () => initialProjection?.snapshot ?? null,
  );
  const [currentUserId, setCurrentUserId] = useState(() => initialCurrentUserId ?? '');
  const [notes, setNotes] = useState(() => initialProjection?.notesSnapshot ?? '');
  const [completedAtMs, setCompletedAtMs] = useState(
    () => initialProjection?.completedAtMs ?? Date.now(),
  );
  const [connectionState, setConnectionState] = useState<ConnectionState>('connected');
  const [notFound, setNotFound] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [endorsedUserIds, setEndorsedUserIds] = useState<Set<string>>(
    () => new Set(initialProjection?.endorsedToUserIds ?? []),
  );
  const [endorsingUserId, setEndorsingUserId] = useState<string | null>(null);
  const [endorseError, setEndorseError] = useState<string | null>(null);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 3000);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unsubConn: (() => void) | null = null;

    const attachClient = (client: RealtimeClient) => {
      if (disposed) return;
      clientRef.current = client;
      unsubConn = client.onConnectionStateChange((next) => {
        setConnectionState(next);
      });

      if (initialProjection) {
        setConnectionState(client.getConnectionState());
        return;
      }

      const loadSummary = async () => {
        setConnectionState(client.getConnectionState());
        const ack = await client.podJoin({ podId });
        if (disposed) return;
        if (!ack.ok) {
          setNotFound(true);
          return;
        }
        setCurrentUserId(initialCurrentUserId || client.getCurrentUserId());
        setSnapshot(ack.data);
        setNotes(client.getNotes(podId));
        setCompletedAtMs(ack.data.serverNow || Date.now());
      };

      void loadSummary();
    };

    if (initialClient) {
      queueMicrotask(() => attachClient(initialClient));
    } else if (mode === 'fake') {
      queueMicrotask(() => attachClient(getSharedFakeRealtimeClient()));
    } else if (realtimeUrl) {
      void import('@/features/realtime/real-session').then((mod) => {
        attachClient(mod.getSharedRealRealtimeClient(realtimeUrl, initialCurrentUserId));
      });
    }

    return () => {
      disposed = true;
      unsubConn?.();
      clientRef.current = null;
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, [initialClient, initialCurrentUserId, initialProjection, mode, podId, realtimeUrl]);

  function handleDownloadMarkdown(): void {
    if (!snapshot) return;
    const markdown = buildSummaryMarkdown({ snapshot, notes, completedAtMs });
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `syncpod-${snapshot.podId}-ringkasan.md`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    showToast(COPY.summary.downloadedToast);
  }

  async function handleCopyMarkdown(): Promise<void> {
    if (!snapshot || typeof navigator === 'undefined' || !navigator.clipboard) return;
    const markdown = buildSummaryMarkdown({ snapshot, notes, completedAtMs });
    try {
      await navigator.clipboard.writeText(markdown);
      showToast(COPY.summary.copiedToast);
    } catch {
      setEndorseError(COPY.errors.genericActionFailed);
    }
  }

  function handlePrintPdf(): void {
    if (typeof window !== 'undefined') {
      window.print();
    }
  }

  async function handleEndorsePeer(toUserId: string): Promise<void> {
    const client = clientRef.current;
    if (!client || endorsedUserIds.has(toUserId) || endorsingUserId !== null) return;

    setEndorsingUserId(toUserId);
    setEndorseError(null);
    const ack = await client.endorseGive({ podId, toUserId });
    setEndorsingUserId(null);

    if (!ack.ok) {
      setEndorseError(getErrorCopy(ack.error.code).message);
      return;
    }

    setEndorsedUserIds((prev) => {
      const next = new Set(prev);
      next.add(toUserId);
      return next;
    });
    showToast(COPY.summary.endorseToast);
  }

  if (mode !== 'fake' && !initialClient && !initialProjection && !realtimeUrl) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-6 py-12">
        <EmptyState
          title={COPY.summary.title}
          message={COPY.cockpit.realModeUnavailable}
          actionLabel={COPY.auth.signInGoogle}
          href="/masuk"
        />
      </main>
    );
  }

  if (notFound) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-6 py-12">
        <EmptyState
          title={COPY.cockpit.podNotFoundTitle}
          message={COPY.cockpit.podNotFoundBody}
          actionLabel={COPY.summary.backToMatchmaking}
          href="/pod"
        />
      </main>
    );
  }

  if (!snapshot) {
    return <SummarySkeleton />;
  }

  const resolvedCount = snapshot.questions.filter((q) => q.resolved).length;

  return (
    <div className="min-h-screen bg-canvas text-ink-primary">
      <header className="border-b border-border-subtle bg-surface/80">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 px-4 py-3 md:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <Users className="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
            <span className="font-display text-base font-bold text-ink-primary">
              {COPY.brand.name}
            </span>
            <span className="text-ink-muted" aria-hidden="true">
              /
            </span>
            <span className="truncate text-sm text-ink-secondary">{snapshot.module.title}</span>
          </div>

          <Link
            href="/pod"
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] border border-border-subtle bg-canvas px-3 py-1.5 text-sm font-medium text-ink-secondary transition-colors duration-200 hover:border-border-active hover:text-ink-primary"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>{COPY.summary.backToMatchmaking}</span>
          </Link>
        </div>
      </header>

      <main id="main-content" className="mx-auto max-w-4xl space-y-5 px-4 py-6 md:px-6 md:py-8">
        <ConnectionBanner connectionState={connectionState} />
        {toastMessage && <Toast message={toastMessage} />}

        <section className="rounded-[var(--radius-panel)] border border-border-subtle bg-surface p-[var(--space-card)] md:p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 space-y-1.5">
              <div className="inline-flex items-center gap-2 text-sm font-medium text-emerald">
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                <span>{snapshot.module.path.join(' › ')}</span>
              </div>
              <h1 className="font-display text-[clamp(1.625rem,3vw,2.125rem)] font-bold text-ink-primary">
                {COPY.summary.title}
              </h1>
              <p className="text-sm text-ink-secondary">
                {COPY.summary.dateLabel}: {formatSummaryDate(completedAtMs)}
              </p>
            </div>

            <div data-print-hide="true" className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={handleDownloadMarkdown}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[var(--radius-control)] bg-primary px-4 py-2 text-sm font-semibold text-on-primary transition-colors duration-200 hover:bg-primary-hover active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-primary focus-visible:outline-offset-2"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                <span>{COPY.summary.downloadMarkdown}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopyMarkdown()}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[var(--radius-control)] border border-border-subtle bg-canvas px-3.5 py-2 text-sm font-medium text-ink-primary transition-colors duration-200 hover:border-border-active hover:bg-surface-elevated"
              >
                <Copy className="h-4 w-4 text-ink-secondary" aria-hidden="true" />
                <span>{COPY.summary.copyMarkdown}</span>
              </button>
              <button
                type="button"
                onClick={handlePrintPdf}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[var(--radius-control)] border border-border-subtle bg-canvas px-3.5 py-2 text-sm font-medium text-ink-primary transition-colors duration-200 hover:border-border-active hover:bg-surface-elevated"
              >
                <Printer className="h-4 w-4 text-ink-secondary" aria-hidden="true" />
                <span>{COPY.summary.printPdf}</span>
              </button>
            </div>
          </div>

          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_220px]">
            <div className="rounded-[var(--radius-control)] border border-border-subtle bg-canvas/50 p-4">
              <div className="mb-3 flex items-center gap-2">
                <Clock className="h-4 w-4 text-primary" aria-hidden="true" />
                <h2 className="font-display text-sm font-semibold text-ink-primary">
                  {COPY.summary.statsHeading}
                </h2>
              </div>

              <ul className="m-0 list-none space-y-2 p-0">
                {snapshot.members.map((member) => (
                  <li
                    key={member.userId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-border-subtle bg-surface px-3 py-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-ink-primary">{member.name}</span>
                      {member.isSimulated && (
                        <span className="rounded bg-surface-elevated px-1.5 py-0.5 text-xs font-medium text-ink-secondary">
                          {COPY.demo.simulatedBadge}
                        </span>
                      )}
                    </div>
                    <span className="tabular-nums text-sm font-semibold text-primary">
                      {formatDurationClock(member.focusedSec ?? 0)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="flex flex-col justify-between rounded-[var(--radius-control)] border border-border-subtle bg-canvas/50 p-4">
              <h2 className="font-display text-sm font-semibold text-ink-primary">
                {COPY.summary.resolvedCountLabel}
              </h2>
              <p className="mt-3 tabular-nums text-3xl font-bold text-emerald">
                {resolvedCount}/{snapshot.questions.length}
              </p>
              <p className="mt-2 text-xs text-ink-muted">
                {COPY.cockpit.podLabel(snapshot.podId.replace(/^pod-/i, '') || snapshot.podId)}
              </p>
            </div>
          </div>
        </section>

        <section
          aria-label={COPY.summary.questionsHeading}
          className="rounded-[var(--radius-panel)] border border-border-subtle bg-surface p-[var(--space-card)] md:p-6"
        >
          <div className="mb-4 flex items-center gap-2">
            <SocraticIcon className="h-4 w-4 text-purple" />
            <h2 className="font-display text-base font-semibold text-ink-primary">
              {COPY.summary.questionsHeading}
            </h2>
          </div>

          {snapshot.questions.length === 0 ? (
            <p className="text-sm text-ink-secondary">{COPY.summary.questionsEmpty}</p>
          ) : (
            <ul className="m-0 list-none space-y-4 p-0">
              {snapshot.questions.map((question, index) => (
                <li
                  key={question.id}
                  className="rounded-[var(--radius-control)] border border-border-subtle bg-canvas/60 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
                    <span className="font-medium text-ink-primary">
                      Q{index + 1} · {question.authorName}
                    </span>
                    <span
                      className={`rounded px-2 py-0.5 font-medium ${
                        question.resolved
                          ? 'bg-surface-elevated text-emerald'
                          : 'bg-surface-elevated text-ink-muted'
                      }`}
                    >
                      {question.resolved ? COPY.cockpit.queueResolved : COPY.summary.unresolvedTag}
                    </span>
                  </div>

                  <p className="mt-2 text-sm font-medium text-ink-primary">{question.text}</p>

                  {question.aiHint ? (
                    <div className="mt-3 space-y-2.5 rounded-[var(--radius-control)] border border-purple/40 bg-surface p-3">
                      <div>
                        <p className="text-xs font-semibold text-purple-text">
                          {COPY.cockpit.guideConceptLabel}
                        </p>
                        <div className="mt-1 text-sm text-ink-primary">
                          <MarkdownPreview content={question.aiHint.concept} />
                        </div>
                      </div>

                      <div>
                        <p className="text-xs font-semibold text-purple-text">
                          {COPY.cockpit.guideQuestionsLabel}
                        </p>
                        <ol className="mt-1 list-decimal space-y-1 pl-4 text-sm text-ink-primary">
                          {question.aiHint.guidingQuestions.map((item, qIdx) => (
                            <li key={qIdx}>{item}</li>
                          ))}
                        </ol>
                      </div>

                      <div>
                        <p className="text-xs font-semibold text-purple-text">
                          {COPY.cockpit.guideAnalogyLabel}
                        </p>
                        <p className="mt-1 text-sm text-ink-secondary">{question.aiHint.analogy}</p>
                      </div>

                      {question.aiHint.docHint && (
                        <p className="flex flex-wrap items-center gap-1.5 text-xs text-ink-secondary">
                          <BookOpen className="h-3.5 w-3.5 text-purple-text" aria-hidden="true" />
                          <span className="font-medium text-ink-primary">
                            {question.aiHint.docHint.source}:
                          </span>
                          <span className="font-mono">{question.aiHint.docHint.searchFor}</span>
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="mt-2 text-xs text-ink-muted">{COPY.summary.noHintYet}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section
          aria-label={COPY.summary.notesHeading}
          className="rounded-[var(--radius-panel)] border border-border-subtle bg-surface p-[var(--space-card)] md:p-6"
        >
          <h2 className="mb-3 font-display text-base font-semibold text-ink-primary">
            {COPY.summary.notesHeading}
          </h2>
          <MarkdownPreview content={notes} />
        </section>

        <section
          data-print-hide="true"
          aria-label={COPY.summary.endorseHeading}
          className="rounded-[var(--radius-panel)] border border-border-subtle bg-surface p-[var(--space-card)] md:p-6"
        >
          <div className="mb-3 flex items-center gap-2">
            <Award className="h-4 w-4 text-emerald" aria-hidden="true" />
            <h2 className="font-display text-base font-semibold text-ink-primary">
              {COPY.summary.endorseHeading}
            </h2>
          </div>

          {endorseError && (
            <p role="alert" className="mb-3 text-xs font-medium text-danger">
              {endorseError}
            </p>
          )}

          {snapshot.members.filter((m) => m.userId !== currentUserId).length === 0 ? (
            <p className="text-sm text-ink-secondary">{COPY.summary.endorseEmpty}</p>
          ) : (
            <ul className="m-0 grid list-none grid-cols-1 gap-2.5 p-0 sm:grid-cols-2">
              {snapshot.members
                .filter((m) => m.userId !== currentUserId)
                .map((peer) => {
                  const isEndorsed = endorsedUserIds.has(peer.userId);
                  const isBusy = endorsingUserId === peer.userId;
                  return (
                    <li
                      key={peer.userId}
                      className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-border-subtle bg-canvas/50 px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-ink-primary">{peer.name}</p>
                        {peer.isSimulated && (
                          <span className="mt-0.5 inline-block rounded bg-surface-elevated px-1.5 py-0.5 text-[0.6875rem] text-ink-secondary">
                            {COPY.demo.simulatedBadge}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={
                          isEndorsed ||
                          isBusy ||
                          connectionState !== 'connected' ||
                          snapshot.phase !== 'COMPLETED'
                        }
                        onClick={() => void handleEndorsePeer(peer.userId)}
                        className={`inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] border px-3 py-1.5 text-xs font-medium transition-colors duration-200 disabled:opacity-60 ${
                          isEndorsed
                            ? 'border-emerald/50 bg-surface-elevated text-emerald'
                            : 'border-border-active bg-surface text-ink-primary hover:border-emerald hover:text-emerald'
                        }`}
                      >
                        <Award className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {isEndorsed ? COPY.summary.endorsedDone : COPY.summary.endorseAction}
                        </span>
                      </button>
                    </li>
                  );
                })}
            </ul>
          )}
        </section>
      </main>
    </div>
  );
}
