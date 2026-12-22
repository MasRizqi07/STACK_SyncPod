---
name: syncpod-phase-gate
description: Execute and validate SyncPod workspace-wide phase verification gates, proof logs, contrast checks, and Windows PowerShell safe reporting.
---

# SyncPod Phase Gate Workflow

Use this skill whenever closing out a SyncPod phase, running workspace verification gates, or generating proof logs under `proof/phase-<n>/`.

## Mandatory Steps

1. Run checks from repository root workspace-wide (`pnpm -r`, never `--filter` as the final gate) with `NO_COLOR=1`:
   - `pnpm -r typecheck`
   - `pnpm -r lint`
   - `pnpm -r test`
   - `pnpm -r build`
   - `pnpm test:scripts`
   - `pnpm check:secrets`
   - `pnpm build:prototype`
2. Verify zero skipped or focused tests (`\.(skip|only)\(|xit\(|xdescribe\(` returns zero matches across `apps/*/test` and `packages/*/test`).
3. Run `node scripts/measure-contrast.mjs` after any token or color change (must report `ALL PASS`).
4. Write official phase proofs via `node scripts/proof-run.mjs <phase> <name> -- <cmd>` and verify with `node scripts/check-proof-logs.mjs proof`.
5. Ensure Windows PowerShell compatibility (D16): quote paths containing spaces (`D:\MY CODE\...`), avoid bash-only `&&` / `||`.
6. Include raw command outputs, `git diff --stat`, `LADDER CHECK` for any added dependencies (exact pins only, D4), and `TEACH-BACK` (3 examiner questions without answers, 1 analogy, 1 fragility point).
