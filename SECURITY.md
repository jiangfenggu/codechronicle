# Security and local data

CodeChronicle currently targets a single operator on a trusted local machine.
The workbench is not a multi-tenant service or an operating-system sandbox.

## Data boundaries

- Keep source and output directories separate. Knowledge output can contain source
  text, history, generated material and private metadata; do not publish it by default.
- Put credentials in the configured environment variables. Configuration examples
  contain names such as `apiKeyEnv` and `tokenEnv`, never real credential values.
- Indexing, text retrieval and saved-graph browsing can operate without external APIs.
  Model, embedding and optional knowledge-service commands may send selected material
  to explicitly configured endpoints.
- Local session tokens do not provide team roles or per-user repository ACLs.
- Validation commands and custom model command adapters execute configured programs;
  only configure tools and repositories you trust.
- Source fingerprints detect changes; hashes do not establish a trusted human identity.
- Back up source repositories independently. Native-output backups preserve this tool's
  state and are not a replacement for your source backup.

Review scan omissions and the material to be sent before using private projects with
providers. Exclusion patterns and secret scanning are useful checks, not a guarantee
that every possible sensitive string can be recognized.

## Reporting an issue

Do not put live credentials, private source, customer data or a working exploit against
a public service in an issue. Use GitHub private vulnerability reporting if the repository
offers it. If no private channel is available, open an issue requesting a private contact
without sensitive details. Never assume a response-time SLA.

Useful details include the affected commit, Node/tool versions, a minimal synthetic
reproduction, the trust boundary crossed and the expected result. Do not run destructive
proofs on someone else's data or service.
