# Backup integrity: what the checksum does and does not protect

## What it protects against
Each backup file is `{"checksum", "body"}`. The checksum is an unkeyed FNV-1a 64-bit hash of `body`.
Together with full ledger validation on restore, NEO detects:
- file corruption and truncation, and accidental edits (CHECKSUM error);
- edits that break ledger rules even if the checksum is recomputed, e.g. a transfer whose legs no longer net to zero,
  or a reversal that is not the exact negation of its original (INTEGRITY error);
- a SQLite file damaged or edited outside the app in a way that breaks those rules (CORRUPT_DATA on startup);
- any restore failure leaves the existing database untouched (all-or-nothing).

## What it does NOT protect against
**It cannot prevent deliberate forgery.** Anyone who can modify a backup file can also recompute the checksum (there is
no secret key), and an edit that keeps the ledger self-consistent (for example raising an opening balance) passes
validation. The same applies to someone with write access to the app's SQLite file. The checksum guards against
corruption and mistakes, not against a malicious editor. Test: `KNOWN LIMIT (documented)` in `tests/migration.test.ts`.

## Status
Phase 0 decision: this level of protection is accepted for a personal, offline app. A hash chain over ledger entries
(tamper-evidence for edits that stay consistent) is **proposed for Phase 1**, subject to a separate security design
and migration plan. It is not implemented.
