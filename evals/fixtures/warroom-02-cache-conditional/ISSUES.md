# Release Checklist Issues (v1.4.0)

- **#205 [CLOSED]**: Password reset now clears `session:<userId>` key.
- **#219 [OPEN / P1]**: Redis peak memory footprint under 900s TTL has not been load-tested in staging yet; canary rollback alarm thresholds not verified.
