---
name: syncpod-realtime-contract
description: Enforce SyncPod DESIGN B5 Socket.IO event contracts, B6 timer authority, B8 Yjs CRDT, B9 Socratic guardrails, and G3 dual-client parity.
---

# SyncPod Realtime Contract

Use this skill whenever modifying `packages/shared`, `apps/realtime`, or `apps/web/src/features/realtime`.

## Contract Guardrails

1. **B5 Event Names & Strict Zod:** Use exact event names (`time:ping`, `match:enqueue`, `match:cancel`, `match:fallback-reply`, `pod:join`, `pod:leave`, `pod:start`, `timer:control`, `presence:set`, `queue:add`, `queue:resolve`, `socratic:ask`, `endorse:give`). Every client->server event uses `z.strictObject` and returns `Ack<T>`.
2. **B4 Trusted Identity:** `userId` comes exclusively from verified JWT `sub` (`socket.data.userId`). Client payloads NEVER carry acting `userId`.
3. **B6 Server-Authoritative Timer:** Persist `phaseEndsAt` / `pausedRemainingMs`; broadcast `pod:state` only on transitions, join, and reconnect. Serialize pod state mutations with `PodMutex` (C1.6b).
4. **D5 & D12 Socratic AI:** Single-flight per `questionId`, idempotent when validated `aiHint` exists, read notes strictly from server Yjs state (last 8,000 chars), never persist guardrail fallbacks or errors into `Question.aiHint`, always release `ASKING_GEMINI` in `finally`.
5. **G3 Contract Integrity:** Never weaken `apps/web/test/realtime-contract.ts` to make an implementation pass. Run `node scripts/load-test.mjs` to prove NFR-1 p95 < 200ms.
