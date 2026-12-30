# openalex-mcp-server - Directory Structure

Generated on: 2026-12-30 02:22:31

```text
openalex-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.12.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── claude-plans/
├── docs/
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── generate-field-catalog.ts
│   ├── generate-iso-codes.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── openalex-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       ├── literature-review.prompt.ts
│   │   │       └── research-landscape.prompt.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── analyze-trends.tool.ts
│   │       │   ├── check-references.tool.ts
│   │       │   ├── citation-graph.tool.ts
│   │       │   ├── describe-fields.tool.ts
│   │       │   ├── resolve-name.tool.ts
│   │       │   └── search-entities.tool.ts
│   │       ├── escape-markdown.ts
│   │       ├── filters-input.ts
│   │       ├── group-notices.ts
│   │       ├── input-handling.ts
│   │       ├── merged-ids.ts
│   │       ├── optional-enum.ts
│   │       ├── page-size.ts
│   │       ├── partial-result.ts
│   │       ├── query-input.ts
│   │       ├── record-page.ts
│   │       ├── render-budget.ts
│   │       ├── render-entity-record.ts
│   │       ├── rerank.ts
│   │       ├── search-texts.ts
│   │       ├── select-input.ts
│   │       ├── unmatched-references.ts
│   │       └── works-view-input.ts
│   ├── services/
│   │   └── openalex/
│   │       ├── arxiv-id.ts
│   │       ├── budget.ts
│   │       ├── field-catalog.json
│   │       ├── field-catalog.ts
│   │       ├── field-ranker.ts
│   │       ├── filter-values.ts
│   │       ├── group-by.ts
│   │       ├── groupable-fields.ts
│   │       ├── grouped-measures.ts
│   │       ├── html-entities.json
│   │       ├── identifier-url.ts
│   │       ├── iso-codes.json
│   │       ├── name-search.ts
│   │       ├── openalex-client.ts
│   │       ├── openalex-service.ts
│   │       ├── provider-text.ts
│   │       ├── query-object.ts
│   │       ├── reference-check.ts
│   │       ├── request-errors.ts
│   │       ├── types.ts
│   │       ├── url-redaction.ts
│   │       └── work-links.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── helpers/
│   │   ├── filter-preflight.ts
│   │   ├── grouped-parity.json
│   │   ├── markdown.ts
│   │   ├── openalex-records.ts
│   │   ├── reference-list.ts
│   │   ├── run-tool-contract.ts
│   │   └── tool-result.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       ├── literature-review.prompt.test.ts
│   │   │       └── research-landscape.prompt.test.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── analyze-trends-measures.test.ts
│   │       │   ├── analyze-trends.tool.test.ts
│   │       │   ├── check-references.tool.test.ts
│   │       │   ├── citation-graph.tool.test.ts
│   │       │   ├── describe-fields.tool.test.ts
│   │       │   ├── resolve-name.tool.test.ts
│   │       │   └── search-entities.tool.test.ts
│   │       ├── escape-markdown.test.ts
│   │       ├── filters-input.test.ts
│   │       ├── input-handling.test.ts
│   │       ├── merged-ids.test.ts
│   │       ├── optional-enum.test.ts
│   │       ├── partial-result.test.ts
│   │       ├── query-input.test.ts
│   │       ├── record-page.test.ts
│   │       ├── render-budget.test.ts
│   │       ├── render-entity-record.test.ts
│   │       ├── rerank.test.ts
│   │       ├── search-guidance.test.ts
│   │       ├── search-texts.test.ts
│   │       └── select-input.test.ts
│   ├── scripts/
│   │   └── generate-field-catalog.test.ts
│   ├── services/
│   │   └── openalex/
│   │       ├── arxiv-id.test.ts
│   │       ├── budget.test.ts
│   │       ├── field-ranker.test.ts
│   │       ├── groupable-fields.test.ts
│   │       ├── grouped-measures.test.ts
│   │       ├── identifier-url.test.ts
│   │       ├── name-search.test.ts
│   │       ├── openalex-service.test.ts
│   │       ├── provider-text.test.ts
│   │       ├── query-object.test.ts
│   │       ├── reference-check.test.ts
│   │       ├── request-errors.test.ts
│   │       ├── security.test.ts
│   │       ├── url-redaction.test.ts
│   │       └── work-links.test.ts
│   └── index.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
