# One project configuration / 统一配置

Use [project.config.example.json](../../project.config.example.json) as the single
template. Copy it to the Git-ignored `project.config.json`, set `root` and `output`,
then select a profile when needed. Examples do not contain credential values.

原先27份`project.config.*.example.json`是不同功能的教学样例，不是必须一起加载的配置。
现在合并到一个模板：路径和通用预算放在顶部，可选功能放在`profiles`中。
普通使用只需要改顶部路径；默认`local`不启动模型、embedding、深度语言助手或服务。

## Start here

```powershell
Copy-Item project.config.example.json project.config.json
# Edit root/output in project.config.json before running commands.
node dist/project/cli.js config-check --config project.config.json
node dist/project/cli.js index --config project.config.json
```

Bash: use `cp project.config.example.json project.config.json` for the copy step.
Both paths are relative to the copied configuration file; source and output must
not contain one another. The parser does not automatically load the example or `.env`.

| Common profile | Use | What to configure |
| --- | --- | --- |
| `local` (default) | Offline index, text retrieval, JS/TS graph | Top-level `root` and `output` |
| `web` | Local read-only workbench | `PROJECT_SERVICE_TOKEN` in the environment; default port 8787 |
| `api` | Model-assisted commands | `profiles.api.ai` endpoint/model and named key environment variable |
| `semantic` | Java/Python analysis | Prepared fixed helpers and local tool paths |
| `go` | Java/Python/Go analysis | Explicit Go platform, version and prepared helper |
| `local-model` | Local Ollama with task routing | Models and `modelRouting` in that profile |

For the workbench, use the same profile for indexing and serving:

```bash
node dist/project/cli.js index --config project.config.json --profile web
node dist/project/cli.js serve --config project.config.json --profile web
```

Set the token as described in [getting started](getting-started.md#3-open-the-local-workbench).
The `web` profile enables the UI, but task, review, apply, candidate-import and generation
permissions stay off. It does not inherit a model from another profile.

## How profiles work

The existing loader selects **one** profile and merges it with the top-level values:

- Explicit `--profile NAME` overrides `defaultProfile`.
- Without `--profile`, `defaultProfile: "local"` selects the offline default.
- Objects merge recursively; arrays replace; `null` removes a field.
- Profiles do not inherit from one another. `--profile web,api` is invalid.
- Reading a profile validates configuration; it does not perform the configured action.
- Unknown profile names fail instead of silently selecting something else.

同一文件不等于“所有功能全部开启”。未选中的档案不会传给配置解析器和执行器。
要将Web与模型、深度解析组合使用，在自己的配置中创建一个完整的命名档案，
将所需字段复制进去，或将确实共用的字段放在顶部。不要把JSON对象简单文本拼接成重复键。

For example, a combined local profile can contain:

```json
{
  "profiles": {
    "my-workbench": {
      "server": {
        "host": "127.0.0.1",
        "port": 8787,
        "tokenEnv": "PROJECT_SERVICE_TOKEN",
        "allowedActions": ["knowledge-list"]
      },
      "web": { "enabled": true, "allowTasks": false, "allowReview": false, "allowApply": false },
      "semanticAnalysis": { "enabled": true, "providers": ["java", "python"] }
    }
  }
}
```

This is a fragment to add to the existing `profiles` object, not a replacement for
the whole configuration. Prepare language tools before selecting it. You can set
`defaultProfile` to `my-workbench` once you want it on every command.

## Model output retries

`maxFormatRetries` (0-2, default 1) controls how often a model-assisted command asks the
model again when its output fails local validation: malformed JSON, a citation of material
that was not read, or an edit whose `search` text does not match the file. The retry sends
the same material plus the specific validation message, never the rejected output. It is
separate from `maxRepairAttempts`, which re-plans after a real validation command fails.
Set it to `0` to fail on the first invalid output. Transport errors and timeouts are not retried here.

The planning request also lets the model return `keywords`. They are only added to source
ranking for the next retrieval round (useful when the task is written in Chinese and the
identifiers are English) and are recorded as `searchTerms` in `retrieval.json`. They do not
change which material may be cited. Read requests for files that are not indexed are skipped
and listed under `unavailable` in the same trace.

## Context size and cost

Two optional settings reduce how much text each model request carries. Both are off unless set,
so configurations keep the fill-the-budget behavior by default. They are experimental: in a small
real-model trial on this repository they cut prompt text by roughly a third but answers and code
proposals got worse (fewer expected files cited, more clarification stops). Measure on your own tasks first.

- `contextRelevance` (0-1): trailing filler excerpts scoring below `top score x ratio` are left out.
  Explicit reads, scope files, graph neighbours, keyword hits and the eight best excerpts are always kept.
  Skipped candidates are counted under `unavailable` in `retrieval.json`.
- `planContextChars` (4000-500000): budget for the planning request of `ask` and `develop`, which only
  chooses files to read. That request also gets a more detailed file map (more symbols with line numbers).
  The final request still uses `contextChars`.

## Advanced profiles and permissions

Most advanced profiles preserve the previous example's disabled switches. Selecting
a template is not blanket authorization: inspect its fields, replace placeholder mappings,
and explicitly enable only the capability you intend to use.

Some profiles intentionally configure active workflows: `commit-trigger` enables local
commit-trigger processing; `generation` and `generation-web` enable native controlled
generation; `candidate-web` enables candidate review/import. Selecting those profiles
does not itself execute them, but the relevant commands may do so. Generation requires
provider credentials and its independent budgets; Web generation permission remains off.

| Profile(s) | Configuration area |
| --- | --- |
| `contracts`, `contract-java`, `messages` | Specification declarations, Java HTTP mapping, Kafka channel mapping |
| `scenario`, `maintenance` | Scenario policy, explicit knowledge-maintenance planning |
| `evolution`, `terms`, `alias` | Evolution analysis, terminology, alias ranking |
| `semantic-memory` | Optional embedding service and semantic-memory settings |
| `commit-trigger` | Fixed target branch and bounded indexed-commit processing |
| `generation`, `candidate-web`, `generation-web` | Controlled generation and candidate workflows |
| `knowledge-services` | Optional external knowledge service, disabled by default |
| `cache-maintenance`, `cache-web` | Cache inspection/plans and explicit quarantine permissions |
| `storage-inspection`, `storage-maintenance` | Capacity read budgets, SQLite maintenance permissions |
| `compaction`, `namespace` | Independent compaction and namespace-retirement permissions |
| `sync` | Explicit repository sync, disabled by default |
| `server` | Model routing and Linux deployment-script template |

`server` keeps the shared `root`/`output`; review its machine-specific deployment paths
and keep deployment, service and source configuration consistent. Scripts are exported,
not installed automatically.

## Existing users and old examples

Existing `project.config.json` files still load exactly as before. Nothing automatically
migrates, replaces or changes your local configuration. The runtime parser is unchanged.

Old `project.config.FEATURE.example.json` samples map to `profiles.FEATURE` in the one
template. The old `project.config.profiles.example.json` maps to `local-model` and
`server`. Its old `local` name included model routing; the new `local` deliberately
means offline defaults. Old server sample paths are now shared top-level paths.

Keep the same chosen profile through plan/review/run and index/query workflows.
Changing effective configuration can invalidate saved bindings; generate a new plan
when required rather than changing old hashes. Profile selection is part of a usable
configuration, not an exemption from source/approval checks.

`config.example.json` is retained for the older Git orchestration CLI (`dist/main.js`).
It uses a different schema and is **not** loaded by `dist/project/cli.js`. Most new users
should start with `project.config.example.json`; combining these two schemas would be misleading.
