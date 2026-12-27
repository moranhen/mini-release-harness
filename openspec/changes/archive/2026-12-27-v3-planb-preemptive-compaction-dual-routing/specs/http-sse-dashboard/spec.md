# Delta Spec: http-sse-dashboard (2026-12-27-v3-planb-preemptive-compaction-dual-routing)

## ADDED Requirements

### Requirement: Phase routing in the SSE inspector
The dashboard SHALL display `phase_route` telemetry on live delivery and replay.

#### Scenario: Receive a routing audit event
- **WHEN** an SSE event describes a phase decision
- **THEN** the inspector SHALL show escaped model labels, status, latency and available Arbiter tokens
- **AND** SHALL refresh session metrics and distinguish the Probe-only cost estimate.
