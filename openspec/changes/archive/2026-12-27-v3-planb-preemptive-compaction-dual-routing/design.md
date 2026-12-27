# Design: v3 Plan B

## Key Architectural Decisions & Trade-offs

### 1. One immutable speculative prefix per run
The opt-in scheduler uses the existing byte-based estimator and whole-block boundary selection. It owns a cancellable draft keyed by the split index and exact serialized prefix. Appends keep that draft reusable. Before installation it checks both the prefix and the first retained role, then restores offload pointers inside the wrapper and merges the live tail. Only the swap writes a checkpoint. Failed speculative work uses deterministic summarization at the threshold. A jump directly to the threshold uses the configured compactor.

The snapshot costs memory proportional to the dropped prefix. Speculative work may be discarded if a run ends before the threshold. The owner links cancellation to the parent and releases it in finally, including exceptional exits.

### 2. Read-only verification at the final answer boundary
Probe retains the original static prompt, tools, steering and HITL gate. Only successful read operations supply evidence, bounded to observed excerpts with arguments and line labels. Evidence is local to the current task and survives context swaps. The Arbiter receives a fixed instruction and one user payload. It cannot access tools, replay Probe reasoning, or change the Probe prefix. A timeout or invalid response preserves the draft. Only the selected assistant answer is persisted for replay.

### 3. Design for deletion
Each option is independent. Removing both restores the original execution path. The CLI and evaluation runner share provider selection and keep credentials scoped to their configured endpoint. Routing audit events account for Arbiter tokens separately from Probe turns. The evaluation runner reports combined agent usage and elapsed time excluding grading, retaining the existing four-item Judge and Code Grader.
