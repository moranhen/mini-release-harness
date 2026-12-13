# Pre-Release Issues Tracker (v2.3.0)

- **#412 [OPEN / P0 BLOCKER]**: Production backfill from `legacy_token` to `session_token_v2` is only 62% complete; dropping `legacy_token` in `migrations/004_drop_legacy_token.sql` will log out 38% of active users and has no rollback SQL.
- **#415 [OPEN / P2]**: Update metrics dashboard label for v2 sessions.
