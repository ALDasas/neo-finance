# NEO architecture (offline, free)

```
 Phone (Expo / React Native, Hermes)
 ┌──────────────────────────────────────────────────────────────────────┐
 │ UI (src/ui, App.tsx)  Arabic RTL dark. Chat home + 4 screens          │
 │        │ calls                                                        │
 │ NeoService (src/app)  the only object the UI talks to                 │
 │   ├─ chat → handleMessage (src/chat)                                  │
 │   │     ├─ local language rules (src/ai/rules.ts)  ← NOT generative AI │
 │   │     ├─ parseIntent / resolveIntent (validate, ask when unclear)    │
 │   │     └─ confirmation for large / risky / ambiguous operations       │
 │   ├─ Ledger (src/engine)  in-memory, bigint money, append-only         │
 │   ├─ budgets, reports, projections (src/engine/insights.ts)            │
 │   └─ Repository (src/store)  write-through to SQLite in ONE SQL tx     │
 │ SQLite file on the phone (expo-sqlite)  ← the only persistent store    │
 └──────────────────────────────────────────────────────────────────────┘
 No server, no account, no network, no paid API.
```

## Guarantees and where they are enforced
| Guarantee | Enforced by | Tested by |
|---|---|---|
| Exact money (no floats) | `money.ts` bigint minor units, refuses precision loss | `money.test.ts` |
| Transfers never count as income/expense | `Ledger.summarize` reads only income/expense | `ledger`, `service`, `chat` tests |
| History is never rewritten | append-only ledger + SQLite triggers on ledger tables | `service.test.ts` (triggers refuse UPDATE/DELETE) |
| Corrections are reversals with audit trail | `reverse`/`correct`, audit log | `ledger.test.ts`, `service.test.ts` |
| A balance on screen is always on disk | write-through; on write failure memory reloads from disk | `service.test.ts` (injected disk failure) |
| Data survives closing the app | SQLite file | `service.test.ts` (file DB closed and reopened) |
| Damaged DB is detected, not shown | `restoreFrom` verifies balances/transfers/reversals | `service.test.ts` |
| Backup restore is all-or-nothing | validate fully in memory, then one SQL transaction | `service.test.ts` (corrupt/tampered/forged files) |
| Nothing recorded when unsure | clarification + confirmation + `validate()` before asking | `chat`, `nlu`, `service` tests |

## What "NEO understands" means (honest limits)
`src/ai/rules.ts` is a deterministic matcher over Egyptian Arabic / Arabic / English keywords and patterns: income, expense, transfer, cash withdrawal, undo, budgets, balance and spending questions, amounts (digits, Arabic-Indic digits, decimals, "2 الف"), account names/aliases with Arabic prefixes, categories. It does not reason, paraphrase or hold a conversation. An optional LLM provider interface exists (`src/ai/provider.ts`) but is **not used by the app** (it would need a paid or self-hosted endpoint).

## Not built
Voice input, push notifications/reminders, subscription detector, recurring transactions, multi-currency UI (engine supports it), cloud sync, App Lock/biometrics, charts beyond bars, savings goals/challenges, Money DNA / health score. See `docs/REPORT_AR.md`.

`optional-cloud-supabase/` is the earlier Postgres design. It is not used by the app.
