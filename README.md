# NEO: offline Arabic personal finance chat app

Chat-first, Arabic RTL, dark. Everything runs on the phone with local SQLite: no server, no account, no paid API.

- **Status:** engine, storage, chat logic, backup: built and tested (63 tests). Phone UI: written and type-checked, **not yet run on a device**. APK: **not built yet** (see `docs/BUILD_APK_AR.md`).
- Honest scope and risks: `docs/REPORT_AR.md`. Design: `docs/ARCHITECTURE.md`. Last real test output: `docs/TEST_RESULTS.txt`.

## Commands
```bash
npm test            # Node >= 22.18, no install needed: engine, SQLite (node:sqlite), NLU, backup
npm run typecheck   # needs `tsc`
bash scripts/build-apk.sh   # on a machine with Node 22, JDK 17, Android SDK -> dist/NEO.apk
```
Free cloud build: push the repo to GitHub and run the "Build NEO APK" workflow.

## Layout
`src/engine` money, ledger, forecasts · `src/ai` local language rules and intent validation · `src/chat` conversation flow, confirmations · `src/store` SQLite repository and backup · `src/app` NeoService (UI entry point) · `src/ui`, `App.tsx` screens · `src/platform` expo adapters · `tests/` · `optional-cloud-supabase/` earlier Postgres design, unused.


## Backup integrity limits
The backup checksum is unkeyed: it detects corruption and accidental edits, but it cannot prevent deliberate forgery by someone who can edit the file and recompute the checksum. See `docs/BACKUP_INTEGRITY.md`. A hash chain is proposed for Phase 1 (not implemented).
