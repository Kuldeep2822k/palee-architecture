# Session Types and Lifecycle

::: details Referenced Files in This Document

- [types.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/types.ts)
- [memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)
- [sessions.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/sessions.ts)
- [session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts)
- [0007-hot-memory-read-state-contract.md](https://github.com/Kuldeep2822k/cli/blob/main/docs/adr/0007-hot-memory-read-state-contract.md)
- [0014-atomic-write-durability-and-containment.md](https://github.com/Kuldeep2822k/cli/blob/main/docs/adr/0014-atomic-write-durability-and-containment.md)
- [0019-session-memory-lifecycle.md](https://github.com/Kuldeep2822k/cli/blob/main/docs/adr/0019-session-memory-lifecycle.md)
- [04-4-session-memory-storage.md](https://github.com/Kuldeep2822k/cli/blob/main/docs/04-4-session-memory-storage.md)
- [draft-recovery-transaction.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/draft-recovery-transaction.test.ts)

:::

## Table of Contents
1. [Introduction](#introduction)
2. [Project Structure](#project-structure)
3. [Core Components](#core-components)
4. [Architecture Overview](#architecture-overview)
5. [Detailed Component Analysis](#detailed-component-analysis)
6. [Dependency Analysis](#dependency-analysis)
7. [Performance Considerations](#performance-considerations)
8. [Troubleshooting Guide](#troubleshooting-guide)
9. [Conclusion](#conclusion)

## Introduction
This document describes PALEE's session data model and lifecycle: the in-memory discriminated union types, the persisted session record schema, the hot memory subsystem, draft recovery actions, ID formats, timestamp rules, durability guarantees, concurrent access patterns, and per-vault isolation. It is intended for readers who need to understand how learning sessions are represented, created, checkpointed, completed, recovered, and related to the hot memory working state.

## Project Structure
Session-related data spans three layers:

- **Domain types**: The canonical runtime models for sessions, records, hot memory, active sessions, and recovery actions live in `src/types.ts`.
- **Storage implementation**: `.palee/hot.md` and `.palee/index.md` are derived and rebuilt by `src/storage/hot-index.ts`; `.palee/active-session.md` and the hot-memory reads/writes live there too. Canonical session notes (`.palee/sessions/S-*.md`) are read and written by `src/storage/sessions.ts`; draft checkpoints (`DRAFT-S-*.md`) are created, recovered and retired by `src/storage/drafts.ts`, which uses `sessions.ts` for the canonical write and `palee-dirs.ts` for `.palee/` path resolution. `src/storage/memory.ts` is a 70-line compatibility facade that re-exports `hot-index.ts`, `sessions.ts` and `drafts.ts`; it owns no logic. `palee-dirs.ts` is a shared internal dependency and is not re-exported by the facade.
- **CLI orchestration**: `src/cli/session.ts` resolves topics, creates sessions, checkpoints drafts, completes sessions, and drives recovery workflows.

```mermaid
graph TB
  CLI["CLI<br/>src/cli/session.ts"] --> Memory["Session Storage<br/>hot-index.ts · sessions.ts · drafts.ts"]
  CLI --> Loader["Session Loader<br/>src/storage/sessions.ts"]
  Memory --> Types["Shared Domain Types<br/>src/types.ts"]
  Loader --> Types
  Memory --> AtomicWrite["Atomic Write + Locking"]
  Memory --> Containment["Vault Containment"]
```

## Core Components
PALEE distinguishes between two closely related concepts:

| Concept | Purpose | Key fields | Persistence |
|---|---|---|---|
| `Session` | Phase-2-reserved discriminated union; its shape is pinned by `test/types-difficulty.test.ts`, but no file outside `src/types.ts` references it | `palee_schema`, `session_id`, `topic_id`, `started_at`, plus status-specific fields | Reserved for the Phase-2 AI session flow; not a runtime type and not a file format |
| `SessionRecord` | Frontmatter schema written into `.palee/sessions/*.md` files | Same core fields as `Session`, plus `status`, `ended_at`, optional `duration_minutes` | Durable Markdown note |

The most important distinction is that `Session` is a Phase-2-reserved, test-pinned shape, whereas `SessionRecord` is the on-disk contract for session notes: the runtime lifecycle runs entirely on `SessionRecord` frontmatter. Drafts and completed sessions share the base fields but differ in `status` and `ended_at`.

## Architecture Overview
The session architecture has four cooperating pieces:

1. **Phase-2-reserved session types**: `BaseSession`, `CompletedSession`, `DraftSession`, and their union `Session` (test-pinned shape, not used by the runtime).
2. **Persisted session records**: `BaseSessionRecord`, `CompletedSessionRecord`, `DraftSessionRecord`, and their union `SessionRecord`.
3. **Hot memory**: `HotMemoryData` in `.palee/hot.md`, representing the current working context.
4. **Active session state**: `ActiveSessionData`, representing the session currently in progress; it is persisted on disk as frontmatter in `.palee/active-session.md`.

```mermaid
classDiagram
  class BaseSession {
    +number palee_schema
    +string session_id
    +string topic_id
    +string started_at
  }

  class CompletedSession {
    +string status
    +string ended_at
  }

  class DraftSession {
    +string status
    +null ended_at
  }

  class BaseSessionRecord {
    +number palee_schema
    +string session_id
    +string topic_id
    +string started_at
  }

  class CompletedSessionRecord {
    +string status
    +string ended_at
    +number duration_minutes
  }

  class DraftSessionRecord {
    +string status
    +null ended_at
  }

  class HotMemoryData {
    +number palee_schema
    +string memory_id
    +string|null last_session
    +string|null active_topic
    +string?|null started_at
    +string updated_at
  }

  class ActiveSessionData {
    +number palee_schema
    +string session_id
    +string topic_id
    +string started_at
    +string updated_at
  }

  CompletedSession --|> BaseSession
  DraftSession --|> BaseSession
  CompletedSessionRecord --|> BaseSessionRecord
  DraftSessionRecord --|> BaseSessionRecord
```

## Detailed Component Analysis

### Discriminated Union Hierarchy: `BaseSession`, `CompletedSession`, `DraftSession`
`BaseSession` is the shared foundation for all session snapshots:

| Field | Meaning | Constraints |
|---|---|---|
| `palee_schema` | Schema version identifier | Must be compatible with the runtime; writers pin supported versions |
| `session_id` | Unique session identity | See ID format section below |
| `topic_id` | Topic studied in this session | Resolved through the vault's topic index or hot memory fallback |
| `started_at` | ISO 8601 start timestamp | Required and non-nullable; current writers always emit it |

`CompletedSession` adds:

| Field | Meaning |
|---|---|
| `status` | Fixed to `"completed"` |
| `ended_at` | ISO 8601 end timestamp |

`DraftSession` adds:

| Field | Meaning |
|---|---|
| `status` | Fixed to `"draft"` |
| `ended_at` | Always `null` during an in-progress checkpoint |

The union `Session = CompletedSession | DraftSession` allows callers to branch on `status` without inspecting string literals elsewhere.

```mermaid
flowchart TD
  Base["BaseSession"] --> Completed["CompletedSession<br/>status='completed'<br/>ended_at=timestamp"]
  Base --> Draft["DraftSession<br/>status='draft'<br/>ended_at=null"]
```

### Persisted File Schemas: `BaseSessionRecord`, `CompletedSessionRecord`, `DraftSessionRecord`
The persisted schema mirrors the in-memory hierarchy but is intentionally separate because frontmatter parsing and validation can tolerate missing or malformed values.

| Type | Status | `ended_at` | Additional fields |
|---|---|---|---|
| `BaseSessionRecord` | — (defined by derived records) | — (defined by derived records) | Shared base fields |
| `CompletedSessionRecord` | `"completed"` | ISO 8601 timestamp | Optional `duration_minutes` |
| `DraftSessionRecord` | `"draft"` | `null` | None beyond the base |

`SessionRecord = CompletedSessionRecord | DraftSessionRecord` is the persisted union.

Important schema behaviors:

- Unknown additional keys are ignored, never rejected.
- `palee_schema` identifies the schema version; unsupported schemas are refused rather than coerced during rebuilds.
- `duration_minutes` is optional because draft checkpoints do not have an end time.
- `started_at` is required and non-nullable on session records; a session record missing `started_at` is a validation error.

```mermaid
flowchart TD
  RecordBase["BaseSessionRecord"] --> CompletedRecord["CompletedSessionRecord<br/>optional duration_minutes"]
  RecordBase --> DraftRecord["DraftSessionRecord<br/>ended_at=null"]
```

### Hot Memory: `HotMemoryData`
`HotMemoryData` represents `.palee/hot.md`, the derived working-memory view. It is not canonical history; canonical history lives under `.palee/sessions/`.

| Field | Meaning | Notes |
|---|---|---|
| `palee_schema` | Schema version | Only value `1` is treated as supported by the read-side contract |
| `memory_id` | Fixed identifier | Always `"H-active"` |
| `last_session` | Most recent confirmed session ID | May be `null` when no confirmed session exists |
| `active_topic` | Current working-topic ID | May be `null`; resolved from hot memory when no explicit `--topic` is given |
| `started_at` | Start timestamp for the active session | Nullable for legacy compatibility |
| `updated_at` | Last regeneration date | Stored as `YYYY-MM-DD` |

The read accessor classifies `.palee/hot.md` into five states:

| State | Meaning |
|---|---|
| `ok` | Frontmatter parses and carries `palee_schema: 1` |
| `schema-invalid` | Frontmatter parses but schema is absent or not `1` |
| `no-frontmatter` | No parsable fences or empty fences |
| `corrupt` | Fences present but YAML failed to parse |
| `missing` | File does not exist |

```mermaid
stateDiagram-v2
  [*] --> Missing
  Missing --> NoFrontmatter : "file exists, no frontmatter"
  NoFrontmatter --> Corrupt : "frontmatter delimiters present, parse fails"
  NoFrontmatter --> SchemaInvalid : "parse succeeds, palee_schema != 1"
  Corrupt --> SchemaInvalid : "policy decision depends on caller"
  SchemaInvalid --> Ok : "valid schema v1"
```

### Active Session Data: `ActiveSessionData`
`ActiveSessionData` is distinct from `HotMemoryData`. It represents the state for a session currently in progress, including its own `session_id`, `topic_id`, `started_at`, and `updated_at`. It is not process-local or transient: it is persisted on disk as frontmatter in `.palee/active-session.md` (via `readActiveSession` / `writeActiveSession` in `src/storage/hot-index.ts`, re-exported through the `memory.ts` facade), written at session start and cleared at session end, so an interrupted session can be recovered on a later run. This separates the durable working-memory view (hot memory) from the persisted active-session marker.

| Field | Meaning |
|---|---|
| `palee_schema` | Schema version |
| `session_id` | In-progress session identity |
| `topic_id` | Topic associated with the active session |
| `started_at` | When the active session began |
| `updated_at` | When the active session metadata was last refreshed |

### Draft Recovery Actions: `DraftRecoveryAction`
When unfinished draft sessions are detected, PALEE supports four recovery choices:

| Action | Behavior |
|---|---|
| `resume` | Retains the draft checkpoint so study can continue against it |
| `save` | Converts the draft into a completed session, computes elapsed duration, deletes the draft, and rebuilds derived views |
| `discard` | Permanently deletes the draft checkpoint |
| `ignore` | Leaves the draft unchanged and proceeds without action |

```mermaid
flowchart TD
  Start["Unfinished draft detected"] --> Choice{"Recovery action"}
  Choice -->|resume| Resume["Keep draft checkpoint"]
  Choice -->|save| Save["Write completed session<br/>delete draft<br/>rebuild views"]
  Choice -->|discard| Discard["Delete draft"]
  Choice -->|ignore| Ignore["Leave draft unchanged"]
```

### Session ID Formats and Timestamp Rules
| Kind | Format | Example description |
|---|---|---|
| Completed session ID | `S-YYYYMMDDTHHMMSS-XXXX` | Date-time stem with a short random suffix |
| Draft session ID | `DRAFT-S-*` | Prefix distinguishing draft checkpoints from confirmed sessions |

Additional rules:

- Draft IDs use a hex random suffix generated separately from confirmed session IDs.
- Confirmed sessions are stored as `S-*.md`; drafts are stored as `DRAFT-S-*.md`.
- Filenames, not frontmatter, are the primary classification signal for whether a file is a draft or confirmed session.
- `started_at` is ISO 8601 and is required on session notes: a missing `started_at` on a session record is a validation error. (The legacy-nullability remark belongs to `HotMemoryData` only: readers must treat `HotMemoryData.started_at` as nullable because legacy `hot.md` files may omit it, even though current writers always emit it.)
- During recovery and session completion, timestamps older than 24 hours are clamped to a floor to avoid reporting phantom study duration. A clock-skew band accepts timestamps within 60 seconds of now; more than 60 seconds in the future is clamped to now.

### Session Creation Flow
A typical creation flow involves:

1. If `--topic` names a missing or ambiguous topic, the command refuses before touching hot memory. `--topic "(none)"` is not a resolution failure — it counts as no topic, so hot memory is still read; a missing, corrupt, or schema-invalid file is repaired before the no-topic refusal, while a `no-frontmatter` file is read but left unchanged.
2. Reading hot memory: a missing file derives a fresh state; a corrupt or schema-invalid file is reset and re-derived.
3. Resolving the active topic from the explicit value, the hot-memory `active_topic`, or — only when hot state was just derived from a missing, corrupt, or schema-invalid file — the active-session marker's topic. A valid `hot.md` without `active_topic` does not fall back to the marker; if no explicit `--topic` resolves either, start refuses instead.
4. Writing hot memory once with `updateHotMemory`, carrying the resolved active topic and `started_at`.
5. Writing the active-session marker with `writeActiveSession`.

`index.md` is not regenerated at start: no canonical session changed, and it is a rebuildable projection (ADR-0008). The one exception is interactive draft recovery: choosing **Save** during `session start --interactive` writes the recovered session note and rebuilds `index.md`; the normal start path does not. Recovery also breaks the ordering above — it rebuilds `hot.md` before an explicit `--topic` is validated, so an invalid topic can return a usage error after hot memory has already changed.

```mermaid
sequenceDiagram
  participant User as "User"
  participant CLI as "CLI session command"
  participant HotIndex as "storage/hot-index.ts"
  participant Marker as "Active-session marker"

  User->>CLI: "start session"
  CLI->>CLI: "resolve explicit --topic (if any)"
  CLI->>HotIndex: "readHotMemory()"
  alt missing
    HotIndex-->>CLI: "deriveHotState()"
  else corrupt or schema-invalid
    CLI->>HotIndex: "resetHotMemory()"
    HotIndex-->>CLI: "deriveHotState()"
  end
  CLI->>CLI: "resolve topic: explicit --topic, active_topic, or marker fallback after derive"
  CLI->>HotIndex: "updateHotMemory(active_topic, started_at)"
  CLI->>Marker: "writeActiveSession(session_id, topic_id, started_at)"
  Marker-->>User: "working memory refreshed"
```

### Checkpointing During Long Sessions
For long sessions, drafts act as checkpoints:

1. The CLI calls `writeDraftCheckpoint` with a `DRAFT-S-*` ID, the topic, and the session's `started_at`.
2. The draft is stored under `.palee/sessions/DRAFT-S-*.md`.
3. Later, recovery converts the draft to a completed session, removes the draft, and rebuilds derived views.

```mermaid
sequenceDiagram
  participant CLI as "CLI"
  participant Drafts as "drafts.ts"
  participant Sessions as "sessions.ts"
  participant HotIndex as "hot-index.ts"
  participant Vault as ".palee/sessions/"
  participant Hot as "hot.md and index.md"

  CLI->>Drafts: "writeDraftCheckpoint(vaultPath, draftId, {topic_id, started_at}, body)"
  Drafts->>Vault: "create DRAFT-S-*.md"
  Note over Vault: "Checkpoint survives crashes"
  CLI->>Drafts: "recoverDraft(vaultPath, draftPath, 'save')"
  Drafts->>Sessions: "writeSessionNote(...)"
  Sessions->>Vault: "write completed S-*.md"
  Drafts->>HotIndex: "rebuildHotAndIndex(vaultPath)"
  HotIndex->>Hot: "rewrite hot.md and index.md"
  Drafts->>Sessions: "deleteSessionNote(vaultPath, draftPath, fingerprint)"
  Sessions->>Vault: "unlink draft"
```

### Completion Recording and Duration Handling
When a session ends:

1. The CLI writes a completed session note with `status: "completed"`, `ended_at`, and optionally `duration_minutes`.
2. Drafts belonging to the same topic are retired.
3. The index is regenerated.
4. Hot memory is updated with the new last session and active topic.

Duration handling follows the age clamp policy:

- Recovered starts older than 24 hours are clamped to a floor.
- Starts within 60 seconds of now are accepted as-is.
- More than 60 seconds in the future is clamped to now.
- The intent is to avoid fabricated learning signals caused by abandoned sessions.

```mermaid
flowchart TD
  End["Session end"] --> Record["Write completed session note"]
  Record --> Durability["Compute duration_minutes"]
  Durability --> Clamp{"Start older than 24 hours?"}
  Clamp -->|Yes| Floor["Clamp to floor"]
  Clamp -->|No| SkewCheck{"Within 60 seconds of now?"}
  SkewCheck -->|Yes| Keep["Keep timestamp"]
  SkewCheck -->|No| Future["Clamp future start to now"]
  Floor --> Retire["Retire matching drafts"]
  Keep --> Retire
  Future --> Retire
  Retire --> Rebuild["Rebuild index and hot memory"]
```

### Relationship Between Sessions and Hot Memory
Sessions and hot memory serve different purposes:

- `.palee/sessions/S-*.md` is canonical history.
- `.palee/hot.md` is derived working memory summarizing the latest active context.
- `.palee/index.md` is a derived list of session references.

Hot memory should not be interpreted as a transactional log. It is rebuilt from confirmed sessions when needed, especially when it is missing, corrupt, or carries an unsupported schema.

```mermaid
graph LR
  History[".palee/sessions/S-*.md"] --> Index[".palee/index.md"]
  History --> Hot[".palee/hot.md"]
  Hot --> CLI["CLI reads active_topic"]
```

## Dependency Analysis
The session subsystem has clear layering:

- `src/cli/session.ts` owns user-facing flows and topic resolution.
- `src/storage/hot-index.ts` owns hot-memory derivation, rebuilds, and the active-session marker.
- `src/storage/sessions.ts` owns canonical session-note persistence, ID generation, tolerant loading and validation of session notes and the session index.
- `src/storage/drafts.ts` owns draft checkpoints, recovery, and consumed-only retirement.
- `src/storage/palee-dirs.ts` owns `.palee/` path resolution and containment checks.
- `src/storage/memory.ts` is a compatibility facade: it re-exports `hot-index.ts`, `sessions.ts` and `drafts.ts` and owns no logic; `palee-dirs.ts` is a shared internal dependency, not a facade export.
- `src/types.ts` owns the shared domain contracts.

```mermaid
graph TB
  HotIndex["src/storage/hot-index.ts"] --> Types["src/types.ts"]
  Sessions["src/storage/sessions.ts"] --> Types
  Drafts["src/storage/drafts.ts"] --> Types
  PaleeDirs["src/storage/palee-dirs.ts"] --> Containment["src/storage/containment.ts"]
  Drafts --> Sessions
  Drafts --> HotIndex
  Drafts --> PaleeDirs
  Sessions --> HotIndex
  Sessions --> PaleeDirs
  HotIndex --> PaleeDirs
  CLI["src/cli/session.ts"] --> Storage["src/storage/index.ts"]
  Storage --> Memory["src/storage/memory.ts<br/>(facade)"]
  Storage --> Sessions
  Memory --> HotIndex
  Memory --> Drafts
  Memory --> Sessions
```

Edges point from a module to the modules it imports.

## Performance Considerations
- Hot memory body text is capped at 250 words to keep AI prompts efficient.
- Session scanning sorts filenames deterministically, making scans predictable regardless of OS readdir order.
- Tolerant loaders preserve malformed session entries instead of failing the entire vault scan, reducing validation cost when one note is corrupt.
- Derived views (`hot.md`, `index.md`) are rebuilt only when necessary, avoiding unnecessary filesystem mutations.

## Troubleshooting Guide

### Unreadable or Corrupt Session Notes
- If a session note cannot be read (locked, deleted concurrently) or parsed, the loader retains the entry with a read or parse error rather than silently dropping it.
- Validation rules report the defect while allowing the rest of the vault to be scanned.
- Rebuilds count unreadable sessions rather than hiding them, so totals remain truthful.

### Draft Recovery Failures
Draft recovery is not a single atomic filesystem transaction. It consists of multiple locked operations: writing the canonical session, retiring the draft, and rebuilding derived views. If a step fails:

- A rebuild failure leaves the draft intact so the operation is retryable.
- A failed draft retire does not cause a duplicate session on the next pass.
- The write ordering ensures a later draft is not silently dropped by an earlier saved session of the same topic.

```mermaid
flowchart TD
  Attempt["recoverDraft('save')"] --> Write["Write canonical session"]
  Write --> Retire["Retire draft"]
  Retire --> Rebuild["Rebuild hot.md and index.md"]
  Write -->|throws| Retryable["Retryable: draft still exists"]
  Retire -->|throws| Retryable
  Rebuild --> Success["Recovery complete"]
```

### Hot Memory Classification Issues
If `.palee/hot.md` is missing, corrupt, or carries an unsupported schema:

- `missing`: normal fresh-vault or deleted state.
- `corrupt`: YAML parse failed.
- `schema-invalid`: `palee_schema` is absent or not `1`.
- `no-frontmatter`: no usable frontmatter block.
- `session start` may rebuild invalid or missing hot memory from confirmed sessions.

## Conclusion
PALEE's session model separates in-memory domain state from durable frontmatter records. `BaseSession` extends into `CompletedSession` and `DraftSession`, while `BaseSessionRecord` extends into `CompletedSessionRecord` and `DraftSessionRecord`. Hot memory provides a fast, derived working view, while session files provide canonical history. Draft recovery supports resume, save, discard, and ignore, with strict timestamp clamping and robust error handling. Durability is provided by atomic writes, locking, containment checks, and deterministic rebuild policies, while isolation is enforced per vault path.
