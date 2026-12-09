# Session Management

::: details Referenced Files in This Document

- [session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts)
- [memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)
- [sessions.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/sessions.ts)
- [0019-session-memory-lifecycle.md](https://github.com/Kuldeep2822k/cli/blob/main/docs/adr/0019-session-memory-lifecycle.md)
- [session-cli.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/session-cli.test.ts)
- [session-hot-reads.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/session-hot-reads.test.ts)
- [session-topic-resolution.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/session-topic-resolution.test.ts)
- [cli-session-containment.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/cli-session-containment.test.ts)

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
PALEE’s session management turns a vault into a set of isolated study contexts. A session is not merely a log entry; it is an active working context with:

- **Hot memory**: a small, temporary working state stored in `.palee/hot.md`. It keeps the most recent relevant notes for the active topic and is capped at 250 words.
- **Durable sessions**: confirmed records under `.palee/sessions/S-*.md` that capture topic, timestamps, duration, and completed body content.
- **Draft checkpoints**: temporary recovery files under `.palee/sessions/DRAFT-S-*.md` that survive unexpected exits.
- **Derived views**: `.palee/index.md`, which lists confirmed sessions, and `.palee/hot.md`, which reflects the newest completed session plus the active marker.

Sessions are created through the `palee session` command. They integrate with PALEE’s review, assessment, and topic operations by resolving topics against the same vault index and by treating hot memory as the learner-facing working surface rather than a permanent data store.

## Project Structure
Session functionality spans two layers:

| Layer | Responsibility | Key File |
|---|---|---|
| CLI | Parses commands, resolves topics, handles interactive draft recovery, and prints user output | [session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts) |
| Storage | Manages hot memory, session notes, drafts, active markers, indexes, rebuilds, and crash recovery | [hot-index.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/hot-index.ts), [sessions.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/sessions.ts), [drafts.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/drafts.ts), [palee-dirs.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/palee-dirs.ts) |

```mermaid
graph TB
    User["User"] --> CLI["CLI: session command<br/>src/cli/session.ts"]
    CLI --> TopicQuery["Topic resolution<br/>vault-based palee_id"]
    CLI --> Storage["Storage layer<br/>hot-index.ts · sessions.ts · drafts.ts"]
    Storage --> Vault[".palee/vault files"]
    Vault --> HotMemory[".palee/hot.md"]
    Vault --> SessionsDir[".palee/sessions/S-*.md"]
    Vault --> DraftsDir[".palee/sessions/DRAFT-S-*.md"]
    Vault --> IndexFile[".palee/index.md"]
    Vault --> ActiveMarker[".palee/active-session.md"]
```

## Core Components

### Session Command Surface
The session command supports four primary actions:

| Action | Purpose | Important Behavior |
|---|---|---|
| `start` | Opens or continues a working session on a topic | Validates hot memory, rebuilds if missing/corrupt, preserves start time when continuing the same topic, warns about overlapping active sessions |
| `draft` | Creates a durable checkpoint for interrupted work | Writes a `DRAFT-S-*` file and may reuse an existing active topic’s timestamp within strict bounds |
| `end` | Records the session and clears active state | Recovers start time from drafts or hot memory, calculates duration, deletes consumed drafts, rebuilds derived views |
| `list` | Shows confirmed and draft session files | Does not mutate state; returns counts and filenames |

The command also supports:

- `--topic`: Resolves a topic query to its canonical `palee_id` before writing any session state.
- `--interactive`: Prompts for unresolved draft checkpoints during `start`.
- `--json`: Emits one structured document per run while keeping conversation and warnings separate.

### Hot Memory
Hot memory is the short-term working surface for a session:

- Stored in `.palee/hot.md`.
- Holds frontmatter fields such as `last_session`, `active_topic`, `started_at`, and `updated_at`.
- Stores up to 250 words of recent notes for the active topic.
- Is derived from the newest completed session during rebuilds.
- Is intentionally **not** the main durable data store.

When hot memory is missing, corrupt, or has an unsupported schema version, the CLI rebuilds it from existing session notes rather than silently overwriting vault contents.

### Durable Sessions and Drafts
Confirmed sessions are canonical history:

- Filename pattern: `S-YYYYMMDDTHHMMSS-randomEntropy.md`.
- Frontmatter includes session identity, topic, timestamps, status, and duration.
- Written atomically with optimistic concurrency control.

Drafts are temporary recovery artifacts:

- Filename pattern: `DRAFT-S-randomEntropy.md`.
- Marked with `status: draft`.
- Retained until explicitly resumed, saved as a session, discarded, or ignored.
- Also retired automatically by `palee session end`: ending a session retires exactly the checkpoints it consumed (`deleteTopicDrafts`, reported as “Consumed draft …”). A draft present when the topic is scanned is retired with that session only if its lock is free and its content still matches the fingerprint `getTopicDrafts` recorded during that scan; one whose lock is held, or that changed after the scan, is retained and reported. A draft created after the scan was never consumed and survives for its own session. `session end` does not copy the draft's notes into the completed session: it writes a generic session body plus a checkpoint marker, so use the interactive **Save** recovery option when the draft's content is the record you want to keep. There is no per-draft choice on `session end`.

### Session Index
`.palee/index.md` is a derived catalog of confirmed sessions. It:

- Lists confirmed sessions in reverse chronological order.
- Uses filename-derived session IDs, not potentially inconsistent frontmatter values.
- Reports skipped sessions when they cannot be read or carry an unsupported schema.
- Is regenerated whenever session state changes.

## Architecture Overview

```mermaid
sequenceDiagram
    participant User as "User"
    participant CLI as "session.ts"
    participant HotIndex as "hot-index.ts"
    participant Drafts as "drafts.ts"
    participant Index as "sessions.ts"
    participant FS as "Vault filesystem"

    User->>CLI: "palee session start --topic <query>"
    CLI->>FS: Check .palee/hot.md
    alt Missing
        CLI->>HotIndex: deriveHotState()
    else Corrupt or schema-invalid
        CLI->>HotIndex: resetHotMemory()
        CLI->>HotIndex: deriveHotState()
    end
    CLI->>HotIndex: updateHotMemory(active_topic, started_at)
    CLI->>HotIndex: writeActiveSession(session_id, topic_id, started_at)
    CLI-->>User: Started session response

    User->>CLI: "palee session end"
    CLI->>Drafts: getTopicDrafts()
    CLI->>HotIndex: readHotMemory()
    CLI->>Index: writeSessionNote()
    CLI->>Drafts: deleteTopicDrafts(consumed)
    CLI->>HotIndex: rebuildHotAndIndex()
    CLI->>HotIndex: clearActiveSession()
    CLI-->>User: Recorded session response
```

## Detailed Component Analysis

### Session Lifecycle

#### Start Flow
This is the non-interactive path. With `--interactive`, draft recovery runs first: choosing **Save** writes the recovered session note and rebuilds `hot.md`/`index.md` before the explicit `--topic` validation below.
```mermaid
flowchart TD
    Start(["Start action"]) --> Explicit{"--topic supplied?"}
    Explicit -->|"Yes"| ResolveExplicit["Resolve --topic against the vault"]
    ResolveExplicit --> ExplicitOk{"Missing or ambiguous?"}
    ExplicitOk -->|"Yes"| Refuse["Refuse start with usage error"]
    ExplicitOk -->|"No"| ExplicitNone{"Value is (none)?"}
    ExplicitNone -->|"Yes"| RepairNone["Read/repair hot.md, then refuse"]
    RepairNone --> Refuse
    ExplicitNone -->|"No"| CheckHot["Check .palee/hot.md"]
    Explicit -->|"No"| CheckHot
    CheckHot --> Missing{"Missing, corrupt, or schema-invalid?"}
    Missing -->|"Missing"| Derive["deriveHotState()"]
    Missing -->|"Corrupt or schema-invalid"| Reset["resetHotMemory(), then deriveHotState()"]
    Missing -->|"No"| ResolveTopic["Resolve topic: explicit, active_topic, or marker fallback after derive"]
    Derive --> ResolveTopic
    Reset --> ResolveTopic
    ResolveTopic --> NoTopic{"No resolvable topic?"}
    NoTopic -->|"Yes"| RepairHot["Write derived hot.md (repair), if any"]
    RepairHot --> Refuse["Refuse start with usage error"]
    NoTopic -->|"No"| CheckActive{"Existing active session?"}
    CheckActive -->|"Yes"| WarnOverlap["Warn about existing active session"]
    CheckActive -->|"No"| UpdateHot["Update hot.md with active_topic and started_at"]
    WarnOverlap --> UpdateHot
    UpdateHot --> WriteMarker["Write active-session marker"]
    WriteMarker --> Done(["Started"])
```

#### End Flow
```mermaid
flowchart TD
    StartEnd(["End action"]) --> ResolveTopicEnd["Resolve topic"]
    ResolveTopicEnd --> AlreadyRecorded{"Same session already recorded?"}
    AlreadyRecorded -->|Yes| ClearActive["Clear active marker and update hot.md"]
    ClearActive --> DoneEnd(["Already recorded"])
    AlreadyRecorded -->|No| RecoverStart["Recover started_at from drafts and hot memory"]
    RecoverStart --> ValidStart{"Usable start found?"}
    ValidStart -->|No| InstantStart["Use instantaneous start"]
    ValidStart --> Duration["Calculate duration_minutes"]
    InstantStart --> Duration
    Duration --> WriteSession["Write confirmed session note"]
    WriteSession --> CleanupDrafts["Delete consumed drafts"]
    CleanupDrafts --> RebuildEnd["Rebuild hot.md and index.md"]
    RebuildEnd --> ClearMarker["Clear active session marker"]
    ClearMarker --> PostRebuild["Clear active_topic only if rebuilt view agrees"]
    PostRebuild --> DoneEnd
```

### Draft Recovery and Crash Safety
Draft recovery is central to crash resilience:

1. **Checkpoint creation**: `palee session draft` writes a `DRAFT-S-*` file with a topic and timestamp.
2. **Startup detection**: `palee session start` finds unconfirmed drafts and either prompts interactively or refuses non-interactively.
3. **Recovery options**:
   - Resume: keep the draft for continued editing.
   - Save: convert the draft into a completed session.
   - Discard: remove the draft.
   - Ignore: leave it for later.
4. **Idempotent save**: Saving a draft checks whether a matching completed session was already written, preventing duplicate sessions after partial failures.
5. **Ordering invariant**: The draft is retired **after** the session note and derived views are rebuilt, so a failed rebuild can still replay the draft.

```mermaid
stateDiagram-v2
    [*] --> Unsaved
    Unsaved --> Draft : "writeDraftCheckpoint"
    Draft --> Draft : "checkpoint refresh"
    Draft --> Resumed : "recoverDraft(resume)"
    Draft --> Saved : "recoverDraft(save)"
    Draft --> Deleted : "recoverDraft(discard)"
    Draft --> Ignored : "recoverDraft(ignore)"
    Resumed --> Draft : "continue editing"
    Resumed --> Saved : "palee session end"
    Saved --> [*]
    Deleted --> [*]
    Ignored --> [*]
```

### Timestamp Rules and Staleness Clamping
PALEE deliberately avoids inflating study duration:

- A recovered `started_at` older than 24 hours is clamped to a 24-hour floor.
- A start within 60 seconds of the current time is accepted as-is.
- More than 60 seconds in the future is clamped to now.
- These 60-second rules apply to start-preservation, draft recovery, and session end.
- Draft creation (`palee session draft`) is stricter: it reuses hot memory's `started_at` only when it is at or before now (zero future tolerance), and for a start more than 24 hours old it silently falls back to now instead of clamping to now minus 24 hours.

This policy protects the learning signal downstream scheduling algorithms consume.

### Hot Memory vs Durable Store
| Aspect | Hot Memory (`.palee/hot.md`) | Durable Session (`.palee/sessions/S-*.md`) |
|---|---|---|
| Purpose | Temporary working context | Canonical history |
| Capacity | Up to 250 words | Full session body |
| Persistence | Survives within a session; rebuilt from history | Permanent unless deleted externally |
| Schema gate | Strict supported schema version | Supported schema version required for index inclusion |
| Primary mutation point | `updateHotMemory`, `resetHotMemory`, `rebuildHotAndIndex` | `writeSessionNote` |
| Recovery role | Reflects newest completed session and active topic | Provides evidence for rebuilds and reviews |

### Integration With Reviews, Assessments, and Topics
- Topic resolution uses the same query mechanism as other PALEE commands, so `session start --topic` resolves to the canonical `palee_id` instead of trusting arbitrary strings.
- When no explicit topic is provided, the session falls back to the `active_topic` stored in hot memory.
- This design keeps session context consistent with review and assessment flows, which also depend on topic identity.
- Hot memory is the visible working surface, but validated durable records live in session notes and topic files.

## Dependency Analysis

```mermaid
graph LR
    SessionCLI["src/cli/session.ts"] --> Types["src/types.ts"]
    SessionCLI --> Config["src/cli/config.ts"]
    SessionCLI --> ExitCodes["src/cli/exit-codes.ts"]
    SessionCLI --> Storage["src/storage/index.ts"]
    Storage --> Memory["src/storage/memory.ts<br/>(facade)"]
    Storage --> SessionsLoader["src/storage/sessions.ts"]
    Memory --> HotIndex["src/storage/hot-index.ts"]
    Memory --> SessionsLoader
    Memory --> DraftsModule["src/storage/drafts.ts"]
    HotIndex --> AtomicWrite["src/storage/atomic-write.ts"]
    HotIndex --> Lock["src/storage/lock.ts"]
    HotIndex --> PaleeDirs["src/storage/palee-dirs.ts"]
    HotIndex --> Frontmatter["src/storage/frontmatter.ts"]
    SessionsLoader --> AtomicWrite
    SessionsLoader --> Lock
    SessionsLoader --> Frontmatter
    SessionsLoader --> PaleeDirs
    SessionsLoader --> HotIndex
    DraftsModule --> AtomicWrite
    DraftsModule --> Frontmatter
    DraftsModule --> PaleeDirs
    DraftsModule --> SessionsLoader
    DraftsModule --> HotIndex
    PaleeDirs --> Containment["src/storage/containment.ts"]
```

## Performance Considerations

- **Hot memory cap**: The 250-word limit prevents working memory from growing without bound. Truncation is word-based and adds ellipsis when trimmed.
- **Single-pass scans**: Rebuilding hot memory and the index reads session files once and applies the same confirmed-session predicate to both views.
- **Deterministic ordering**: Session files are sorted by filename, avoiding OS-dependent directory traversal differences.
- **Optimistic concurrency**: Atomic writes and fingerprint checks avoid unnecessary full rewrites while protecting against concurrent mutations.
- **Bounded draft retries**: Draft checkpoint writes retry a limited number of times with jitter, avoiding infinite contention loops.

## Troubleshooting Guide

### Orphaned Sessions
**Symptoms**:
- `palee session end` reports no active session.
- Hot memory still names a topic as active after an unexpected exit.
- Multiple draft checkpoints remain.

**Causes**:
- Process terminated while writing `.palee/hot.md` or `.palee/active-session.md`.
- Draft recovery was interrupted.
- A previous `session end` recorded the session but failed to clear the active marker.

**Remedies**:
- Run `palee session start --interactive` to resolve unresolved drafts.
- Use `palee session list` to inspect confirmed and draft files.
- Let `palee session end` rebuild derived views; it clears active state only when the rebuilt view agrees with the ended topic.
- If hot memory remains stale after recording, run `palee session start` to reset working memory as instructed by the warning.

### Memory Corruption
**Symptoms**:
- CLI detects corrupt hot memory.
- Rebuild starts automatically.
- Derived views disagree after manual edits.

**Behavior**:
- Corrupt or unsupported-schema hot memory triggers a rebuild.
- Rebuild reconstructs `.palee/hot.md` from the newest confirmed session.
- Unsupported session schemas are skipped and counted, never coerced.

**Remedies**:
- Do not manually edit `.palee/hot.md` outside the normal flow.
- Allow the CLI to rebuild derived views.
- Inspect `.palee/sessions/` for malformed session notes.

### Cross-Session Data Conflicts
**Symptoms**:
- Starting a new topic replaces the active topic.
- Two sessions appear to share the same working context.
- Review or assessment results do not match expected topic.

**Prevention**:
- Always specify `--topic` when starting a focused session.
- End the previous session before switching topics.
- Pay attention to overlap warnings from `session start`.

**Resolution**:
- End the unintended session first.
- Verify the active topic in hot memory.
- Rebuild derived views with another start or end operation.

### Backup Strategy
Recommended approach:

1. Back up the entire vault directory, including `.palee/`.
2. Treat `.palee/sessions/` as the authoritative history.
3. Treat `.palee/hot.md` as a derived working view.
4. Treat `.palee/index.md` as a rebuildable catalog.
5. Preserve `.palee/active-session.md` during crashes so recovery can identify the in-progress session.
6. Avoid backing up only hot memory; it may contain incomplete or outdated working context.

## Conclusion
PALEE’s session model separates temporary working state from durable learning history. Hot memory gives each session a focused, bounded workspace, while session notes provide auditable, schedulable records. Draft checkpoints make interrupted work recoverable, and rebuilds keep derived views consistent even after crashes. The CLI enforces safe topic resolution, timestamp clamping, and cleanup behavior, making sessions suitable for multiple concurrent learning contexts while minimizing accidental cross-session pollution.
