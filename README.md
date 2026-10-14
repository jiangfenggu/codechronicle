# Gitpull

**English** · [简体中文](README.zh-CN.md)

Build a local knowledge base from source code and Git history, then turn requirements
into code changes you can inspect before applying.

Gitpull combines a current-source baseline with historical evidence. It works with a
single repository, a directory containing multiple repositories, or a source directory
without Git history. AI-assisted commands use a model adapter that you configure.

## Capabilities

| Capability | Behavior |
| --- | --- |
| Source indexing | Reads UTF-8 source, configuration, and documentation across languages; unknown extensions are indexed as text. |
| History indexing | Incrementally records commit relationships, messages, file changes, renames, and bounded diffs. |
| Knowledge documents | Produces a deterministic overview and an optional AI explanation with evidence references. |
| Project questions | Retrieves relevant files and lets the model request additional source ranges before answering. |
| Requirement implementation | Analyzes a requirement, reads supporting code, and proposes exact edits in a separate workspace. |
| Review artifacts | Saves patches, edit rationale, baseline hashes, and configured validation results. |

The project workflow does not modify the source workspace, fetch remote changes, push
commits, or apply generated patches automatically. Code generation produces review
artifacts rather than an automatic merge.

## Requirements

- Node.js **22 or newer** and npm.
- Git available on `PATH`, or an executable path configured with `gitExe`.
- For `explain`, `ask`, and `develop`: a configured text-model command.

`index` does not require a model, API key, or Git commits. Integration tests have been
exercised on Windows; other operating systems need validation in your environment.
Some legacy commands and generated messages currently use Chinese.

## Quick start

Clone this repository, then run:

```sh
npm ci
npm run build
npm run project -- index --root ../my-project --output ../my-project-knowledge
```

Replace the example directories with your own paths. The output directory must be
separate from the source directory: neither directory may contain the other.

The command creates `knowledge.md`, `index.json`, and `omissions.json` in the output
directory. Missing history is reported explicitly; it does not prevent source indexing.

## Configuration

Copy [project.config.example.json](project.config.example.json) to
`project.config.json` and edit it for your environment. Local configuration is ignored by Git.

```json
{
  "root": "../my-project",
  "output": "../my-project-knowledge",
  "gitExe": "git",
  "validation": {}
}
```

Paths in a configuration file are relative to that file. Paths passed through CLI flags
are relative to the working directory. Use either `--config` or the `--root`/`--output`
pair; do not combine them.

### Connect a model

Add an `ai` object to your **local** configuration. The adapter must read its prompt
from standard input, return only the model response on standard output, and exit with
a nonzero code on failure.

For example, with a separately installed Pi CLI:

```json
{
  "ai": {
    "command": "pi",
    "args": ["-p", "--no-tools", "--no-session", "--model", "YOUR_PROVIDER/YOUR_MODEL"],
    "timeoutMs": 180000
  }
}
```

Use `pi.cmd` on Windows when installed as a batch wrapper. Alternatively, provide a
native executable or `node` with your adapter script. Gitpull does not include or select
a model provider.

Configure credentials through the adapter's credential store or environment variables.
Do not put API keys in committed files or command arguments. The adapter is a trusted
local process: disable its file and command tools. A separate working directory is not
an operating-system sandbox.

### Configure validation

Validation commands run in the generated workspace. For a single repository, use the
repository ID `root`; for multiple repositories, use their directory names.

```json
{
  "validation": {
    "root": [
      { "command": "node", "args": ["--test"], "timeoutMs": 120000 }
    ]
  }
}
```

Each command has an executable and an argument array. Configure build and test commands
appropriate to your project. Dependencies are not installed automatically. Do not
configure deployment or publishing commands as validation.

## Commands

```sh
# Build or update the source and history index without calling a model.
npm run project -- index --config project.config.json

# Generate an AI explanation of the project and its available history.
npm run project -- explain --config project.config.json

# Ask about the current implementation.
npm run project -- ask --config project.config.json --question "How does startup work?"

# Produce reviewable code changes.
npm run project -- develop --config project.config.json --requirement "Add filtering and tests"

# Read a longer requirement from a UTF-8 file.
npm run project -- develop --config project.config.json --requirement-file request.txt

npm run project -- --help
```

Commands refresh the source baseline and advance history indexing. Blocking ambiguities
produce clarification questions rather than speculative edits.

## Review output

```text
output/
  index.json            Source baseline and historical evidence
  knowledge.md          Deterministic structure and history overview
  understanding.md      AI explanation, generated by explain
  omissions.json        Omitted files and their reasons
  curated.md            Optional notes maintained by you
  answer.md             Most recent answer
  reviews/<run>/
    plan.json           Analysis and additional read requests
    proposal.json       Exact edits and evidence references
    manifest.json       Status, baseline hashes, and validation results
    review.md           Review summary
    workspace/          Separate source copies
    patches/            Per-repository Git patches
```

Patches are relative to the files captured for that run, including uncommitted changes.
They are not necessarily relative to a remote branch. Review the baseline and diff before
applying a patch yourself.

| Status | Meaning |
| --- | --- |
| `ready-for-review` | Changes were produced and configured validation succeeded; human review is still required. |
| `unverified` | At least one affected repository has no configured validation. |
| `validation-failed` | Validation failed, was inconclusive, or altered files outside the saved patch. |
| `needs-clarification` | The requirement needs additional information. |
| `failed` | Processing, evidence, path, edit, or source-baseline checks failed. |

Exit codes are `0` for completion, `1` for a review or clarification outcome, and `2`
for configuration or execution errors. For `develop`, only `ready-for-review` returns `0`.

## Scope and limits

- Text indexing and editing do **not** imply complete syntax or semantic support for
  every language. Symbols and imports are heuristic hints.
- Discovery accepts a single root or Git repositories one directory level below it.
  Parent-level loose files are not indexed in multi-repository mode.
- History is bounded by `historyBatch`, `maxHistory`, and `maxDiffChars`. Shallow clones
  and incomplete backfills are not labeled complete. Repeated indexing advances backfill.
- AI context is bounded. Explanations do not prove that every file or business rule has
  been understood; commit messages do not establish an author's unstated intent.
- Workspaces contain indexed UTF-8 files, not dependencies, binary assets, excluded
  files, or the source repository's `.git` directory.
- Validation confirms only what configured commands check. Generated code and
  explanations still require review. Re-run `explain` to refresh an AI document.

The example configuration lists indexing and context budgets. Inspect `omissions.json`
and `history.<repository>.complete` in `index.json` to assess coverage.

## Privacy and local data

Local model settings, credentials, generated knowledge, review artifacts, internal
notes, and machine-specific scripts are excluded from version control. This repository
contains generic examples rather than a maintainer's working configuration.

Selected source and history are passed to your model adapter. A cloud adapter sends
that material to its provider; configure a local adapter when local processing is
required. Filename exclusions do not guarantee that source files contain no secrets:
inspect the target project and configure `exclude` before indexing.

## Development

```sh
npm run typecheck
npm run test:all
npm run test:project
```

Tests use temporary Git repositories and injected model responses to check indexing,
history, editing, and isolation. They do not establish the accuracy of a live model.

The older multi-repository pull and conflict workflow remains available through
`dist/main.js` and [config.example.json](config.example.json). It is separate, retains
Java-oriented assumptions, and needs independent evaluation before enabling writes to
source workspaces.
