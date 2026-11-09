# Validation and reproduction

This document is a sanitized implementation checkpoint, not a hosted CI badge or a
claim that future edits inherit a previous pass. Private source snapshots, machine
paths, credentials, logs and real-project artifacts are intentionally not published.

## Recorded checkpoint

The implementation acceptance completed in November 2026 on Windows x64:

| Check | Result |
| --- | --- |
| Full Node regression | 1,392 tests: 1,391 passed, 0 failed, 1 skipped |
| Focused integration checks | 124 passed |
| Browser flows | 24 passed across base workbench, storage and graph flows |
| Frontend/server type checks and builds | Passed |
| Java, Python and Go helper checks | Passed for the configured versions |

The skipped test required Windows file-symlink privileges; junction checks still ran.
The environment used Node.js 22.19.0, JDK 17, Python 3.12 and Go 1.23.12.
The later public-documentation/MIT packaging change is validated separately; the numbers
above describe the implementation checkpoint, not a fresh run on every README edit.

## Real repository acceptance

One run inspected the tool itself; another inspected a Java/React/Python application.
Both working trees included existing uncommitted edits and were left unchanged.

| Observation | Tool repository | Mixed application |
| --- | --- | --- |
| Indexed text files | 611 | 633 |
| Reused on repeated index | 611 | 633 |
| Source omissions | 0 | 65: 27 exclusions and 38 tracked-but-deleted historical docs |
| Engineering lookup tasks | 5 | 5 |
| Expected file in top 10 candidates | 5/5 | 5/5 |
| Expected file in default context | 4/5 | 5/5 |
| Expected file after explicit candidate reads | 5/5 | 5/5 |
| Source excerpts checked | 162 | 200 |
| Workbench / output backup / new-directory restore | Passed | Passed |

Queries were fixed after reading actual code and included relevant class/function names.
Expected files were used for scoring, not injected into retrieval. Explicit reads came
from the actual top-ten candidates. The missed default-context file remained a recorded
budget omission; its original result was not overwritten after reading more material.

These small, developer-defined checks test engineering behavior. They are not independent
human gold, statistical evidence of general recall, or an LLM answer-quality benchmark.

All enabled language helpers completed after fixes. Some Java/Python/Go files still had
partial bindings or were excluded by configuration. In particular, the mixed application's
415 Java files included 66 fully analyzed and 349 partially analyzed files. A partial
graph is useful evidence, but it does not prove complete external-dependency resolution.

## Reproduce the code-level checks

Follow [CONTRIBUTING.md](../../CONTRIBUTING.md) for the exact tool prerequisites and
environment variables, especially the explicit Go executable and browser location.

```bash
npm ci
npm run typecheck
npm run build
node --test --test-concurrency=2 dist/project/graph.test.js dist/project/project-backup.test.js
```

The complete suite uses real local helper tools, temporary Git repositories, SQLite
databases and local HTTP servers. It must not be described as a model-provider benchmark.
Use `npm run test:all` only after preparing the tools in the contribution guide.

Examples of behavior tests:

- [Graph filtering and real-language sources](../../src/project/query-graph-exploration.test.ts)
- [Backup boundaries, corruption and source-text roles](../../src/project/project-backup.test.ts)
- [Java source ownership and compact record constructors](../../src/project/semantic.test.ts)
- [Namespace quarantine, review, interrupted execution and restore](../../src/project/namespace-retirement.test.ts)
- [Read-only storage queries and HTTP](../../src/project/storage-web.test.ts)
- [Benchmark request budgets and protocol failures](../../src/project/memory-benchmark-requests.test.ts)

## Reproduce a real-project trial

1. Select a repository you may inspect and a new output directory outside it.
2. Configure exclusions, tools and explicit budgets. Start without a model or embedding.
3. Index twice; record inventory, omissions, identity and reuse. Inspect partial language coverage.
4. Define questions and expected source anchors before retrieving. Report both misses and hits.
5. Check every returned excerpt against its file hash and line range, including explicit reads.
6. Browse authenticated sources/graphs and inspect output state before and after read-only requests.
7. Stop the service, make a full output backup, and restore to a new destination. Compare identity and source snapshots.
8. Preserve original failures and compare source contents/Git status before and after the run.

Use the E4b benchmark CLI for separately prepared real embedding comparisons. It requires
real tasks, permitted data, independently prepared annotations and explicit provider
configuration; see `node dist/project/memory-benchmark-cli.js --help`.

## What remains unmeasured

Real generation quality, real embedding improvement/cost, independent citation quality,
information retention after knowledge maintenance, business-project build/test correctness,
all-language semantic completeness, other target machines and sustained production scale.
None of these is implied by the automated or real-repository checks above.
