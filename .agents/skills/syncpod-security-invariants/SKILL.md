---
name: syncpod-security-invariants
description: Enforce SyncPod security ADRs (D8, D10, D18, D33 to D40) across auth, env validation, route protection, secret hygiene, fake bundle isolation, and mutation testing.
---

# SyncPod Security Invariants

Use this skill whenever modifying Auth.js config, API routes, `proxy.ts`, `env.ts`, `tokens`, or Server Component guards.

## Non-Negotiable Invariants

1. **D18 Mode Safety:** Always resolve runtime mode via `getRealtimeMode()` (default `'real'`). Never check `process.env.NEXT_PUBLIC_REALTIME_MODE === 'real'` directly.
2. **D33 Demo/Bot Source:** Demo and bot accounts originate exclusively from `packages/shared/src/fixtures/demo-accounts.ts` (`DEMO_EMAIL_SET`, `BOT_EMAIL_SET`). Bots can NEVER log in (D8).
3. **D34 Zero Secret Fallbacks:** Never use `process.env.*SECRET* || 'fallback'`. Auth.js owns session cookies (no custom cookie overrides).
4. **D38 Defense in Depth:** `proxy.ts` is convenience only. Every protected Server Component and API route must call `requireSession()` and `assertPodMember()` / `assertPodLeader()`.
5. **D39 Realtime Token:** HS256 only, `iss=syncpod-web`, `aud=syncpod-realtime`, TTL 5m (max 10m), `Cache-Control: no-store`, `REALTIME_JWT_SECRET` distinct from `AUTH_SECRET` (>= 32 chars).
6. **D40 Mode-Aware Env & Fake Bundle Isolation:** `fake` prototype build requires zero secrets and zero auth/db/jose symbols in `.next/static`.

## Required Verification Commands

```powershell
node scripts/check-env-reads.mjs
pnpm check:secrets
pnpm build:prototype
$env:SKIP_BUILD='1'; node scripts/check-fake-bundle.mjs
```
