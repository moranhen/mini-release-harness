# Changelog — v1.4.0

- Raised Redis session cache TTL from 60s to 900s (`config/cache.json`) to cut DB read load.
- Added explicit cache invalidation on password reset (`src/session-invalidator.ts`).
