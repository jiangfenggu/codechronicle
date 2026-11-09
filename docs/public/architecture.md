# Architecture and code map

CodeChronicle has three boundaries: source evidence, reviewed project memory, and
explicit task execution. Retrieval assembles evidence; it does not grant authority.

## Data flow

```mermaid
flowchart LR
    S[Source files and Git history] --> I[Fingerprint and index]
    I --> T[Text chunks and BM25]
    I --> G[Static and semantic graphs]
    I --> E[Engineering evidence]
    E --> K[Knowledge and experience candidates]
    K --> H[Human review]
    H --> L[Revision ledgers]
    L --> Q[Source and scenario eligibility]
    Q --> R[Ranking and bounded context]
    T --> R
    G --> R
    R --> M[Optional configured model]
    M --> P[Answer or reviewable proposal]
    I --> W[Read-only workbench queries]
    L --> W
    P --> W
```

## Evidence, authority and derived data

| Layer | Meaning | Main modules |
| --- | --- | --- |
| `F` / `C` | File evidence and full commit IDs, with a current baseline | [scan.ts](../../src/project/scan.ts), [history.ts](../../src/project/history.ts), [baseline.ts](../../src/project/baseline.ts) |
| `E` | Engineering events and linked result artifacts | [events.ts](../../src/project/events.ts), [artifact-references.ts](../../src/project/artifact-references.ts) |
| `K` / `X` | Versioned domain knowledge and reusable experience | [domain-store.ts](../../src/project/domain-store.ts), [experience-store.ts](../../src/project/experience-store.ts) |
| Eligibility | Review, latest revision, source, relation and scenario gates | [memory-eligibility.ts](../../src/project/memory-eligibility.ts), [scenario-session.ts](../../src/project/scenario-session.ts) |
| Derived retrieval | Chunks, vectors and graphs; useful without becoming authority | [chunks.ts](../../src/project/chunks.ts), [rag.ts](../../src/project/rag.ts), [vector-store.ts](../../src/project/vector-store.ts) |

The output directory owns its own stable identity. Copying a same-shaped JSON object
or reusing a filename does not authorize a write against another project.
Models propose candidates; review creates an explicit revision. Knowledge generated
from a task cannot silently approve itself through retrieval.

## Language providers

The TypeScript compiler API builds indexed JS/TS relationships. Java, Python and Go
use application-owned helpers with bounded process input/output, isolated environments
and strict response validation. The parent process independently checks source offsets,
scope containment, target anchors and coverage.

- [semantic-service.ts](../../src/project/semantic-service.ts): provider selection and immutable graph publication.
- [semantic-validation.ts](../../src/project/semantic-validation.ts): declarations, edges and source checks.
- [Analyzer.java](../../parsers/java/codechronicle/semantic/Analyzer.java): JDK compiler-tree analysis without generating business code.
- [semantic_helper.py](../../parsers/python/semantic_helper.py): Python AST analysis without importing project modules.
- [main.go](../../parsers/go/main.go): Go parsing/type checks with fixed repository/module inputs.

The graph records `syntax-reference`, `static-binding` and `possible-dispatch` separately.
[query-graph-selection.ts](../../src/project/query-graph-selection.ts) filters language,
scope and resolution before bounded directional BFS. The Web page retains an in-memory
trail, and clears it when its graph basis changes. Querying never invokes a parser.

## Workbench consistency

[QuerySnapshot](../../src/project/query-snapshot.ts) binds the files and directory sets
actually observed in a request, then checks them again before returning. It shares
read budgets with native readers. A change returns a conflict instead of a mixed-version
response. Pagination cursors bind both the snapshot and filters.

[Web sessions](../../src/project/web-session.ts) use local authentication, cookies and
CSRF checks. Task, review, apply and generation permissions are separate. These local
permissions are not multi-user identity or team ACLs.

The [storage projection](../../src/project/storage-web-operation.ts) reuses native
operation-log validators through a metadata observer. The observer accounts for real
reads and binds bytes; it cannot replace them with a user-supplied “verified” object.

## Failure and recovery

An execution can commit and lose its response. Therefore “request failed” and “nothing
changed” are different observations. Maintenance and generation workflows retain
prepared records, durable intent, attempts and result receipts. Repeated inspection
does not retry uncertain execution.

- [generation-service.ts](../../src/project/generation-service.ts): bounded requests and retained model outcomes.
- [namespace-maintenance-service.ts](../../src/project/namespace-maintenance-service.ts): full backup, current references, exact review, one transaction and observation.
- [project-backup.ts](../../src/project/project-backup.ts): a manifest published after verifying the backup payload.
- [project-restore.ts](../../src/project/project-restore.ts): restore into a new destination with explicit state.

Quarantine/restore preserves conflicts rather than overwriting a new generation.
SQLite maintenance requires a stopped service; the local workbench can inspect records
without performing that maintenance.

## Retrieval evaluation

[memory-benchmark-run.ts](../../src/project/memory-benchmark-run.ts) binds an existing
native project read-only. It reuses eligibility and context assembly for lexical,
embedding cold/hot and cache-rebuild groups. Each group has controlled cache ownership
and persisted request attempts. Failed requests consume budget; credentials and response
bodies are not stored in request receipts.

Gold data belongs to the scoring step. It does not select candidates or construct
embedding inputs. Protocol simulation and real provider effectiveness are reported
separately; see [validation.md](validation.md).

## Two bugs that shaped the boundaries

**Source text is not an output reference.** README examples and test strings can contain
paths that look like output artifacts. The backup originally treated those strings as
live references. [source-object-roles.ts](../../src/project/source-object-roles.ts) now
validates content-addressed source roles while retaining genuine curated references.
Corrupt objects and unknown fields still block maintenance.

**AST ancestry is not always source containment.** JDK analysis synthesizes parameters
for record compact constructors while their source positions remain in the record header.
The Java helper now selects an ancestor that also contains the actual source range;
the independent TypeScript validator stays strict.

Both fixes have regression tests in the repository. They illustrate the operating
principle: repair the producer or its role interpretation instead of weakening the
consumer's source and authorization checks.
