# CodeChronicle

**Understand a codebase with evidence. Keep project memory reviewable.**

[简体中文](README.zh-CN.md) · [Quick start](docs/public/getting-started.md) · [Architecture](docs/public/architecture.md) · [Validation](docs/public/validation.md) · [MIT license](LICENSE)

CodeChronicle turns source code and Git history into a local knowledge base and graph
workbench. Follow a relationship back to both source locations, review knowledge before
it becomes reusable memory, and inspect AI-generated changes before applying them.

Indexing and graph browsing work without an LLM. Connect a model when you need answers,
knowledge extraction, or code proposals; embedding is separately optional.

![Graph exploration with language filters, possible-dispatch edges and source evidence](docs/public/images/graph-explorer.png)

*Actual workbench, using a synthetic Python fixture. The current UI and npm package retain the original `gitpull` name.*

## What you can do

| Task | What the project provides |
| --- | --- |
| Learn an unfamiliar repository | Incremental source/Git indexing, BM25 retrieval, explicit coverage gaps and file/commit evidence |
| Trace code relationships | JS/TS static graphs; bounded Java, Python and Go semantic providers; language, resolution and direction filters |
| Understand service boundaries | OpenAPI/Proto declarations, supported Spring Web/OpenFeign and Spring Kafka associations, saved contract snapshots and differences |
| Keep useful project knowledge | Versioned knowledge and experience ledgers, human review, source/scenario eligibility, terminology and evolution records |
| Make reviewable changes | Model-assisted proposals in separate workspaces, patches, validation outcomes and evidence; no automatic merge |
| Operate local project memory | Authenticated workbench, request receipts and cancellation, consistent output backups, reviewed cache maintenance and explicit recovery |
| Evaluate retrieval | Sealed datasets, native read-only bindings, separate gold scoring, lexical/cold/hot/rebuilt embedding controls and request budgets |

## Try it without a model

Requires **Node.js 22.13+** and **Git**. The current acceptance environment is Windows x64;
other operating systems have not received the same end-to-end validation.

```bash
git clone https://github.com/jiangfenggu/codechronicle.git
cd codechronicle
npm ci
npm run build

# Replace the source path. Keep output outside the source tree.
node dist/project/cli.js index --root ../my-project --output ../my-project-knowledge
node dist/project/cli.js language-inspect --root ../my-project --output ../my-project-knowledge
node dist/project/cli.js graph --root ../my-project --output ../my-project-knowledge
```

The output contains the current index, source snapshots, Git evidence and graph artifacts.
The commands do not run the target project's code. The first graph uses the JS/TS provider;
deep Java/Python/Go analysis requires explicit configuration and prepared tools.

One [project configuration template](project.config.example.json) contains shared settings
and optional profiles. Copy it to `project.config.json`, set your source/output directories,
then select `--profile web` to index and serve the read-only workbench with a local access token.
The default `local` profile stays offline. See [profile selection](docs/public/configuration.md).
The [step-by-step guide](docs/public/getting-started.md)
includes PowerShell and shell commands, model setup, and backup/recovery.

## Why the boundaries matter

- **Evidence has a version.** Source references include file hashes and line ranges;
  Git evidence uses complete commit IDs. A stale reference remains visible as a gap.
- **Retrieval cannot approve memory.** Semantic ranking operates on eligible entries.
  Model output first becomes a candidate; human review is a separate operation.
- **A graph is not a runtime trace.** Syntax references, static bindings and possible
  dispatch stay distinct. Unknown targets and dependency gaps are reported.
- **A timeout is not proof of rollback.** Write operations retain intent and receipts;
  inspection does not silently replay an uncertain request.
- **Queries remain queries.** Workbench GET routes do not rebuild indexes, invoke
  models, open SQLite for maintenance, or execute target-project commands.

The [architecture guide](docs/public/architecture.md) connects these decisions to the
implementation. It covers retrieval, memory eligibility, tool validation, snapshots,
write-operation records and recovery.

## Validation, with limits

The November 2026 implementation checkpoint passed **1,391 of 1,392 automated tests**,
with **zero failures** and one Windows file-symlink permission skip. It also passed
124 focused checks and 24 browser flows. These are recorded local acceptance results,
not a claim that hosted CI is configured or every platform is supported.

Two real working repositories, containing **611 and 633 indexed text files**, were used
to check indexing, source references, the workbench, and backup/restore. Across ten
predefined engineering lookup tasks, expected files appeared in the top ten candidates
for 10/10 tasks, in default context for 9/10, and after explicit candidate reads for 10/10.
The checks verified 362 source excerpts against their hashes and line ranges.

These tasks included useful symbol names and used developer-defined references. They
are engineering acceptance checks, **not an independent benchmark of general question
answering**. Real model/embedding quality remains unmeasured. Private repository contents,
local paths, credentials and raw acceptance artifacts are excluded from this repository.
See [validation and reproduction](docs/public/validation.md).

## Current scope

This is a **single-operator local tool**. Team ACLs, permanent purge, online database
maintenance and fully resolved external language dependencies are not complete.
Source inspection is not an operating-system sandbox. Commands that use a configured
model may send selected material to that provider; local indexing does not require one.

| Capability | Support boundary |
| --- | --- |
| Git and text evidence | Language-neutral pipeline, including unknown languages |
| JS/TS | Static relationships from indexed files; dynamic/runtime behavior remains uncertain |
| Java / Python / Go | Explicit fixed helpers with partial coverage; language and dependency limits are reported |
| Contracts | Supported declaration/framework subsets; no claim of runtime or full payload compatibility |
| AI answers and proposals | Require your model, permitted data scope and real validation commands |
| Backup | Native knowledge/output state; source repositories need their own backup |

## Read the code or contribute

The implementation uses **TypeScript, React, SQLite, the TypeScript compiler API, JDK
compiler trees, Python AST and Go parser/types**. Chinese core comments explain the
TypeScript and Agent boundaries, often using Java analogies.

- [Getting started](docs/public/getting-started.md): CLI, Web, models, language tools and maintenance.
- [Architecture and code map](docs/public/architecture.md): design decisions and source entry points.
- [TypeScript & Agent learning path / 中文](docs/public/learning.zh-CN.md): learn from real modules and failure cases.
- [Contributing](CONTRIBUTING.md): environment, focused checks and full regression prerequisites.
- [Security](SECURITY.md): data boundaries and reporting guidance.

Useful contributions include reproducible parser gaps, sanitized regression fixtures,
documentation improvements and platform testing. An issue is most useful when it includes
a minimal repository example, tool versions, expected behavior and actual coverage output.

If this helps you understand a repository or build a more reviewable coding workflow,
a star helps other developers find it.

## License

[MIT](LICENSE). Third-party dependencies retain their own licenses; see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
