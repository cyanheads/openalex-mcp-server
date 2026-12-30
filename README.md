<div align="center">
  <h1>@cyanheads/openalex-mcp-server</h1>
  <p><b>Access the OpenAlex academic research catalog — 270M+ publications — via MCP. STDIO or Streamable HTTP.</b>
  <div>6 Tools &bull; 2 Prompts</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.12.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/openalex-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/openalex-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/openalex-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/openalex-mcp-server/releases/latest/download/openalex-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22openalex-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads/openalex-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://openalex.caseyjhand.com/mcp](https://openalex.caseyjhand.com/mcp)

</div>

---

## Overview

Scholarly catalog data from [OpenAlex](https://openalex.org) — 270M+ works, 90M+ authors, 100K+ sources, plus institutions, topics, keywords, publishers, funders, and awards. Search, filter, and aggregate across all nine entity types, resolve ambiguous names to canonical IDs, walk the citation graph one hop at a time, and check a bibliography against the catalog.

### Tools

| Tool | Description |
|:---|:---|
| `openalex_search_entities` | Search, filter, sort, or retrieve by ID across all 9 entity types |
| `openalex_analyze_trends` | Group-by aggregation for trend and distribution analysis, up to three nested fields, with optional statistics per group and ranking by one of them |
| `openalex_resolve_name` | Resolve a name or an identifier (DOI, ORCID, ROR, PMID, PMCID, ISSN, arXiv ID, OpenAlex ID) to an OpenAlex ID |
| `openalex_get_citation_graph` | Walk the citation graph one hop from a seed work: `citations`, `references`, `reviews`, or `related_to` |
| `openalex_check_references` | Check references as printed: whether each cited work and its identifiers hold up, and whether OpenAlex marks it retracted (needs an API key) |
| `openalex_describe_fields` | List valid filter, group_by, and select field names for an entity type |

### Prompts

| Prompt | Description |
|:-------|:------------|
| `openalex_literature_review` | Guides a systematic literature search: formulate query, search, filter, analyze citation network, synthesize findings |
| `openalex_research_landscape` | Analyzes the research landscape for a topic: volume trends, top authors/institutions, open access rates, funding sources |

The server also publishes an agent skill, `openalex-guide` (`skill://openalex-guide/SKILL.md`, source in `skills/openalex-guide/`): which filter key answers the question, how to read `group_by` counts, where each ID type comes from, and how to pin an author without picking a namesake. It ships in the npm package, the Docker image, the `.mcpb` bundle, and plugin installs.

## Capability reference

### `openalex_search_entities` <sub>tool</sub>

- Retrieve a single entity by `id`: an OpenAlex ID, DOI, ORCID, ROR, PMID, ISSN, or PMCID, bare or as a URL (OpenAlex record-page and API URLs such as `https://openalex.org/works/W2741809807` included), or a keyword by its slug or URL. Under `entity_type: "funders"`, a Crossref Funder Registry DOI (`10.13039/…`) also resolves
  - `id` takes precedence: search parameters passed alongside it are dropped, and the response names which ones
  - Under `entity_type: "works"`, an arXiv ID also resolves: `1706.03762`, `hep-th/9901001`, `arXiv:1706.03762`, an arxiv.org `/abs/` or `/pdf/` URL, or its `10.48550/arXiv.…` DOI. A version suffix is dropped and named in `notice`. A work OpenAlex holds under no arXiv DOI is found by its arXiv landing page, pulled works included, which `notice` names; a miss names the several works the landing page matched, or why that lookup failed
  - A merged-away OpenAlex ID answers with the record it was merged into, and `notice` names both IDs; use the surviving ID from then on
  - Lookups by ID are unbilled, keyword slugs included, except an `id` with characters past the identifier (`W2741809807#x` still returns W2741809807) and an arXiv ID found by its landing page, which each bill as one list call
  - Fails before any request as `id_type_mismatch` (an OpenAlex ID of another entity type) or `id_dot_segment` (a `.` or `..` path segment); a `?`, `#`, `\`, tab, or line break inside an identifier is percent-encoded, so SICI DOIs ending in `#` resolve
- `entity_type: "awards"` reaches grants (`G…` IDs), which `openalex_resolve_name` does not look up since OpenAlex has no award autocomplete
- A works list draws from OpenAlex's default view, which leaves out the expansion corpus (`is_xpac`), pulled (retracted, withdrawn, or removed) works, and components of other works. `corpus` (`core` | `expansion` | `all`), `include_pulled`, and `include_parts` widen it
  - They are sent only when set. `false` keeps pulled works or components out even under a filter that would bring them back, such as an `openalex` or `doi` ID filter or `is_retracted`
  - They apply to keyword, exact, and semantic search, to `sample` (its population count included), and to `openalex` ID batches. A list request on another `entity_type` that sets them, or `rerank: true`, fails as `works_only_input` before any request; an `id` lookup ignores them and names them in its precedence notice
  - A `cursor` does not carry them or `rerank`: send the same values on every page, or the walk mixes two views
- When a filter names a merged-away OpenAlex ID, `meta.merged_ids` lists each `{id, merge_into_id}` pair, and the results and counts are the surviving entity's
- Keyword search (boolean operators, quoted phrases, fuzzy match) plus `exact` and `semantic` search modes. Semantic search ranks a query-dependent candidate set at ~1 req/sec (up to 50 per page), and its `meta.count` reports the candidate count rather than a match total
  - A wildcard (`micro*`, `wom?n`) needs three characters before a `*`, and on works `exact` mode or a `.search.exact` filter: keyword search refuses an unquoted one in a query of up to three words or with AND, OR, or NOT, and in a longer query reads it as punctuation, which `notice` says. Topics and keywords take none
  - In keyword and exact modes, exclude a term with NOT. A leading `!` is dropped and disclosed, except before a quoted phrase or a parenthesis, where it negates the whole query; a query of only quote marks, `!`, and spaces fails as `query_without_text`
- `rerank: true` on a works search has OpenAlex reorder the top 100 results by how well each answers the query and adds `rerank_score` to each record it ranked, at $0.002 a reranked page instead of $0.001
  - Needs `query` in keyword or exact mode, or a `.search` filter; refused with semantic search, `sample`, or a `sort` other than relevance. `meta.reranked` and `meta.rerank_reason` report what happened, and a `per_page` that divides 100 keeps unranked records off the reranked pages
- `filters` accepts a record object or an unambiguous native string (`"primary_location.source.issn:0920-8542"` on works), including through the `filter` alias. Conversion is disclosed in `notice`; commas outside paired double quotes separate clauses, and the first colon separates a key from its value, preserving DOI/URL colons and quoted comma phrases. Exact duplicate keys, bare fragments, and unmatched quotes are rejected with record-form recovery guidance. A record holds one value per key; distinct aliases of the same upstream field still AND together. Set `OPENALEX_FILTER_STRING_INPUT=false` to require record objects. Native strings apply only to this tool's filters, with the record form remaining the advertised schema
- Filter values sent unquoted must have paired double quotes on all four filter-taking tools (`unmatched_quote_in_filter_value`); citation filters are checked before the seed lookup. Balanced search phrases such as `"graph neural" networks` remain valid, including `.search.exact`. A value sent double-quoted cannot hold a double quote that would end it early (`quote_in_filter_value`)
- Rich filter syntax: AND across fields, OR within a field (`|`), AND within a field (`+`), NOT (`!`), ranges, comparisons
  - Numeric fields take `>=N`, `<=N`, `a..b`, `a..`, and `..b` as inclusive ranges, sent as OpenAlex's hyphen ranges (`N-`, `-N`, `a-b`). A negative bound or a reversed range fails as `invalid_range_in_filter_value` before any request, as does a `!` before a comparison or an open range, except on `child_works_count`, `reviewed_by_count`, `sub_awards_count`, and the two `primary_location.source.summary_stats` fields
  - On works, the stemmed `.search` filters (`abstract`, `display_name`, `fulltext`, `title`, `title_abstract_keywords`, `title_and_abstract`) treat a wildcard as keyword `query` does: put it in the `.search.exact` key (`title.search.exact`), as for `raw_affiliation_strings`. `keyword.search` and `raw_author_name.search` expand one as written
  - A `|` list holds up to 100 values, and OpenAlex reads a request of up to 8,190 bytes after percent-encoding; past that the call fails as `request_too_long`
  - The `filters` record of all four filter-taking tools accepts boolean and number values, nested objects (`{"authorships": {"author": {"id": "A5103024730"}}}` reads as `authorships.author.id`), and keys wrapped in quotes. They are normalized to string values under dotted keys and disclosed in `notice`, which names the keys; a non-negative whole number at the top level is sent as its decimal text without a notice. `null`, arrays, empty objects, negative or exponent numbers, and two keys naming one field are rejected before any request. Set `OPENALEX_FILTER_RECORD_REPAIR=false` to require string values under dotted keys
  - One value cannot mix `|` with an AND (a `+`, or a space between IDs or codes): OpenAlex would silently drop the AND-ed alternatives, so `DE|FR+US` and `authorships.author.id: A1 A2|A3` fail as `mixed_and_or_in_filter_value` before any request. Put the AND in a second key instead (`institutions.country_code: US` beside `authorships.institutions.country_code: DE|FR` on works)
  - Fields OpenAlex matches as whole text (`display_name`, `awards.funder_display_name`, `awards.funder_award_id`, `geo.city`, `geo.region`, `raw_affiliation_strings`, `block_key`, `biblio` fields; on works, `raw_type` under `locations`, `primary_location`, and `best_oa_location`; on awards, `funder_scheme` and `lead_investigator.affiliation.country`) are sent double-quoted, so a value with spaces or commas matches as one phrase (`awards.funder_display_name: National Science Foundation`). `!` and `|` still work (`geo.city: New York|Boston`); `+` cannot AND it with another value
  - `lead_investigator.affiliation.country` on awards holds each funder's own spelling, matched case-sensitively and never converted to a code: OR the spellings (`United States|UNITED STATES|USA|US`)
  - A comma is allowed in `.search` values, whole-text fields, and `lead_investigator.given_name`, `lead_investigator.family_name`, and `lead_investigator.affiliation.name` on awards; anywhere else it fails as `comma_in_filter_value` (use `|` for OR)
  - `+` is a literal character in `.search` values, DOIs, dates, URLs, exactly matched names (`C++`, `Erasmus+`), `biblio` fields (issue `1+2`), `awards.funder_award_id`, and `funder_scheme` on awards (`Biodiversa+`)
  - A whole-text value with a space at either end goes out both trimmed and as given, since OpenAlex stores some of them that way (the award scheme `Small Grant ` beside `Small Grant`). A list that both forms would take past OpenAlex's 100 alternatives or its 8,190-byte request line goes out trimmed
  - A whole-text value can hold double quotes of its own in pairs with no comma between them (`["Preventieprogramma 4"]`), but not in a `|` list, and goes out trimmed alone. Any other double quote inside a value sent quoted fails as `quote_in_filter_value`
  - `doi_starts_with` takes one prefix in any case; `!` excludes one or more (`!10.1038|10.1126`). A `|` list of prefixes fails as `doi_prefix_list_in_filter_value`, since OpenAlex compares each with the whole DOI: run one call per prefix, or list whole DOIs in `doi`
- Country and language values are converted to the codes OpenAlex stores, in every tool that takes `filters`:
  - Country fields (keys ending in `country_code`, `country_codes`, or `countries`): ISO alpha-3 codes, numeric codes, and English names (ISO's or OpenAlex's own facet labels, such as `Ivory Coast`) become alpha-2 (`DEU`, `276`, `Germany` → `DE`; `UK` → `GB`). A value that is neither a country nor a collection ID (`Germanyy`, `999`, `DE US`) fails as `invalid_country_code` before any request
  - A collection ID matches any country in it, alone, negated, or in a `|` list (`col_LV29j8URoX` is the EU27, `col_WrLDEu2hj4` the OECD), except on publishers `country_codes`, funders `country_code`, and awards `recipient_countries.country_code`. One OpenAlex does not hold, or that is private to another account, fails as `collection_not_found`
  - `language`: ISO 639-2 codes and English names become ISO 639-1 (`eng`, `English` → `en`; `Cebuano` → `ceb`)
  - Each `|`/`+` segment converts on its own (`South Korea|Japan` → `KR|JP`); anything else (`null`, `XK`, `zh-cn`, the `countries/DEU` path form) is sent as given
- An ORCID, ROR, DOI, or PubMed URL in a filter value is sent in the spelling OpenAlex matches, in every tool that takes `filters`: `http://ror.org/021nxhr62` and `ror.org/021nxhr62/` find what `https://ror.org/021nxhr62` does, and a `doi` OR list takes `dx.doi.org` URLs beside bare DOIs. A PubMed URL copied from a search (`https://pubmed.ncbi.nlm.nih.gov/33301246/?term=covid+vaccine`) filters by its PMID, and so does `PMID: 33301246` as PubMed prints it. A bare ROR in either case is sent as its URL; in a list too long to rewrite, bare RORs on keys that match only the URL go out as given and match nothing, which `notice` says
- A Wikidata filter (`wikidata` and `ids.wikidata` on funders and publishers, `concepts.wikidata` on works) takes Q-IDs or an item's Wikidata URLs (`/wiki/Q…`, `/entity/Q…`, or the `/wiki/Special:EntityPage/Q…` link of a Wikipedia sidebar), quoted or not, joined with `|`. Funders and publishers store that URL in four spellings, and each ID is sent in all four, so a filter there takes up to 25 IDs
  - A longer list fails as `too_many_wikidata_ids`, unless each ID is already a URL in one of those spellings. That list goes out as given, matching only records stored in the spelling given, and `notice` says so
  - To exclude 26 to 36, put up to 18 under each of `wikidata` and `ids.wikidata` in one call: the two exclude together, and separate calls do not. To exclude more, list the records' OpenAlex IDs under `openalex`, up to 100
- `select` returns a curated per-entity-type default unless overridden, or `["*"]` for the full record; invalid field names error with the valid set. The works default carries `is_retracted`, `is_pulled`, and `pull_notice_works`, the institutions default `status`, and the topics default leaves out `keywords` (still returned when `select` names it). On works, `author_list` returns each author in authorship order as `{id, display_name, orcid}` — about a tenth the size of `authorships`, which adds institutions and affiliations — and is never part of the default or `["*"]`
  - Only top-level fields project, so a nested name returns the top-level object holding it, with a notice: `h_index`, `i10_index`, `2yr_mean_citedness` → `summary_stats` (authors, sources, institutions, publishers, funders); on works `is_oa`, `oa_status`, `oa_url`, `any_repository_has_fulltext` → `open_access`; and any dotted name whose first segment is a top-level field (`primary_location.source.display_name` → `primary_location`, `authorships.author` → `authorships`, where `author_list` is the compact form). A `response_too_large` hint names the parents a widening returned
  - A name holding commas is split on them (`["doi,title"]`), and a comma-separated string (`"doi,title"`) is accepted on this tool and on `openalex_get_citation_graph`, both disclosed in `notice`; a string also logs a line and counts in `openalex.select_string.conversions`. Set `OPENALEX_SELECT_STRING_INPUT=false` to require an array
- Cursor pagination for keyword and exact search, up to 100 results per page (default 25); semantic search walks its candidates with `page` (1-based) instead, up to 50 per page, and mixing either knob with the wrong `search_mode` is rejected before the upstream call
- `sample` (up to 10,000) plus a deterministic `seed` for reproducible random sampling; keyword and exact modes only, and never alongside `sort` or `cursor` — OpenAlex does not sample a semantic search and refuses a sorted sample, so those combinations are rejected before the upstream call. `per_page` defaults to `min(sample, 100)`, so a sample of 100 or fewer returns whole in one call; a larger one is walked with `page` and a `seed` (`sample_page_without_seed` without one), up to record 10,000 (`sample_page_too_deep` past it)
- A page is `per_page` records, whole, and an `id` lookup returns every selected array whole; `slice: {field, offset, limit}` on an `id` lookup pages one array by count (`limit` default 50, clamped to 5,000). A response over 8,000,000 bytes on either surface (`structuredContent`, or `content[]` text) fails as `response_too_large` and names a `per_page` or `slice.limit` that fits, or a narrower `select`
- A list record carrying exactly 100 `authorships` or `author_list` entries is flagged as possibly capped, with an `id` + `slice` call to retrieve more stored authors. Singleton lookups and snapshots retain at most 5,000 authorships per work; at that ceiling both author fields remain possibly capped on every slice. `total` counts stored entries rather than a complete byline, and `next` becomes null when those entries are exhausted. Another OpenAlex fetch or snapshot cannot recover authors beyond the storage ceiling
- Oversized positive integers clamp to their cap, with requested/applied sizes in `notice`, a log, and a counter: `per_page` above 100 (200 on analysis, 50 under semantic search), `slice.limit` above 5,000, and `sample` above 10,000. Set `OPENALEX_CLAMP_PER_PAGE=false` to reject each over its cap instead. Zero, negatives, and fractions always reject. An `id` ignores page size
- OpenAlex stops a query after 5 seconds and returns what it had: `meta.timed_out` marks a partial count and page, where neither a null `next_cursor` nor a short page is the end, and `notice` says how to let the query finish
- `display_name` is nullable for untitled records; every call reports OpenAlex daily-budget cost and remaining balance

---

### `openalex_analyze_trends` <sub>tool</sub>

- Group any supported field for trend, distribution, or comparative analysis; combine with `filters` to scope the population before aggregation
- Up to three comma-separated `group_by` fields nest: `publication_year,type` returns each year with its types under it (`groups` on every group but the deepest), rendered as nested bullets in the text output. `per_page` applies at every level, so two fields can return `per_page`² groups; `meta.groups_count` counts top-level groups only. OpenAlex refuses some fields in a multi-field `group_by` — boolean fields, continent fields, `primary_topic.domain.id`, `primary_topic.field.id`, `primary_topic.subfield.id`, and works `version` and `best_open_version` among them — and a fourth field, and a multi-field `group_by` takes no cursor; those refusals pass through as `InvalidParams` errors. With `measures` or `min_count`, all of those but the version fields nest
- Up to 200 groups per page (default); `meta.groups_count` always equals the top-level groups returned on the page. Fixed-bucket fields — continent fields, works `version` and `best_open_version`, and booleans — ignore `per_page` and return all buckets on one page, which `notice` discloses. Without a cursor, `order: "count"` (default) returns the top-N by count with no further pages; `order: "key"` enumerates distinct values key-ascending with cursor pagination. Fixed-bucket fields keep count order even with `"key"` and have no cursor pagination: a `cursor` on a continent field or works `version` or `best_open_version` is not sent, which `notice` says, and OpenAlex refuses one on a boolean. On any other field a supplied `cursor` selects key order even when `order` is omitted or `"count"`. OpenAlex can wrap a key-ordered walk to earlier groups: stop when a page's first key repeats an earlier key, or when a page is short or empty, even if `next_cursor` is still present. A walk with `measures` or `min_count` ends only at a null `next_cursor`, can return short or empty pages before it, and needs the same two inputs on every page. With several fields, `order: "key"` orders every level by key on one page, with no cursor and no continuation; its notice says groups past `per_page` at any level are not returned
- `measures: [{field, stat}]` computes statistics for every group, at every level, and once for the whole filtered set: `mean`, `median`, `sum`, `min`, or `max` of a number field, `min` or `max` of a date field, or `percent` of a true/false field. Each group's `measures` and the top-level `summary` map `<stat>_<field>` to a value (`{"median_fwci": 1.14}`); a measured call costs one list request, more on a `group_by` of `repository`
  - Some filter forms work only without measures (a negated range, a range in a `|` list, a continent by name, a Sustainable Development Goal URL) and fail as `filter_not_translated` with the accepted spelling; such a call also omits `meta.merged_ids`
  - OpenAlex computes no statistic on a `group_by` of a version field, `collection`, `mag_only`, and some number fields, and on works none of `primary_location.source.summary_stats.h_index` or `.2yr_mean_citedness`
- `min_count` leaves out groups with fewer entities, at every level; `meta.count` and `summary` still cover every match
- `rank_by: {field, stat}` ranks groups by one such statistic instead of by count, descending, at every level of a multi-field `group_by`. Every group then carries `metric: {name, value}` (`sum_cited_by_count`), shown beside the count in the text output. A ranked page has no continuation, only the top `per_page` groups at each level, so `rank_by` beside `order` or `cursor` fails before any request (`rank_by_with_order`, `rank_by_with_cursor`). One entity can decide a small group's value, which `min_count` guards against. A group none of whose entities has a value gets `null`, or a `sum` of 0; with `measures`, `min_count`, or stat `median` or `percent`, null groups come last, and otherwise ahead of every value under `mean` and `min`. When every group ties or has no value, the text heading says the groups are not ranked and the notice says why; without `measures`, `min_count`, or stat `median` or `percent`, they then come in key order
- A ranking alone (`mean`, `sum`, `min`, or `max` with neither `measures` nor `min_count`) gets no value for some fields, such as the `summary_stats` fields and works `apc_paid.value_usd`, and none on a continent, `version`, or `best_open_version` `group_by`: the notice says the groups are not ranked. Passing the same field and stat in `measures` computes them, except on the version fields and the two works venue statistics
- `include_unknown` (default `false`) adds a group for entities with no value for the grouped field, on every field of a multi-field `group_by`, flagged `is_unknown: true` and labeled as unknown in the text output. The native `:include_unknown` suffix on a `group_by` field enables it for that field alone, even with an explicit `false`; passing both adds the suffix once. OpenAlex keys it `-111`/`-111.0` (numeric fields), `unknown` (text fields, `order: "key"`, and entity-ID fields such as institutions and topics), an ID ending in `/unknown` (`https://openalex.org/languages/unknown`), or `https://openalex.org/countries/UNKNOWN`, upper case, on country-code fields; the key is a sentinel, not a filter value. Most boolean fields have no such group and count a missing value as `false`; others, such as works `mag_only` and `authorships.is_corresponding`, return one keyed `unknown`. It cannot be combined with `measures`, `min_count`, or a `median` or `percent` ranking
- `key_display_name` remains present but can be `null` when OpenAlex supplies no label; text output renders the group key in that case, including unknown buckets
- Not every field is groupable — raw date fields, `.search` operators, `from_*`/`to_*` range modifiers, decimal scores such as `fwci`, `display_name`, external-ID fields such as `doi`, and fields OpenAlex looks up from a related entity such as `primary_location.source.country_code` are rejected; `openalex_describe_fields(entity_type, "group_by")` lists the fields that group
- A works group_by on `authorships.countries`, at any level of a multi-field `group_by`, says in its notice that OpenAlex counts only each work's first 100 authorships for that field, and names `authorships.institutions.country_code` as the field that counts all of them
- `entity_type: "awards"` groups by fields such as `start_year`, `funder.id`, or `funding_type`; groups count awards, and `rank_by: {field: "amount_usd", stat: "sum"}` ranks them by summed `amount_usd`, which covers only the awards that carry an amount
- `corpus`, `include_pulled`, and `include_parts` widen the works population before aggregation (`corpus: "all"` counts core and expansion works together); any other `entity_type` fails as `works_only_input`. A key-order `cursor` does not carry them: send the same values on every page
- `meta.merged_ids` lists each merged-away ID a filter named with the ID it was merged into; the counts are the surviving entity's
- `meta.timed_out` marks an aggregation OpenAlex stopped after 5 seconds: groups can be missing and figures can change, so a short page or null cursor is not the end, and `notice` says how to let it finish
- Reports OpenAlex daily-budget cost and remaining balance — aggregation is priced far below paging the same entities

---

### `openalex_resolve_name` <sub>tool</sub>

- A name or partial name runs an autocomplete search over works, authors, sources, institutions, topics, keywords, publishers, and funders: up to 10 matches with disambiguation hints (last institution, host organization, place, etc.)
  - With no `entity_type`, matches can also be a country, license, Sustainable Development Goal, work type, or language, each naming in `filter_key` the works filter its `id` goes in. One that OpenAlex found by part of a word in its name, another name, or its description is listed after the other matches, and `notice` says so when it comes first
  - A name of five characters or fewer with no `entity_type` is searched only among authors, institutions, countries, and licenses, with the top source match added after those 10; pass `entity_type` to find a short name of another entity type
  - A retracted, withdrawn, or removed work carries `is_pulled: true`; when that check or the short-name source lookup fails, `notice` says so
- An award ID (`G…`, bare or as an OpenAlex URL) sends no request: OpenAlex has no award autocomplete, so the response is empty with a notice naming the `openalex_search_entities` call that opens the award. Under an explicit `entity_type`, a bare `G…` is searched as a name of that type
- An identifier — OpenAlex ID, DOI, ORCID, ROR, PMID, PMCID, ISSN, arXiv ID, or keyword URL, bare or in URL form — resolves directly to the record it addresses, as the entity type it belongs to. A ROR can name an organization's institution, funder, and publisher records at once: with no `entity_type` (or any other type) all three are looked up in parallel as unbilled singleton fetches and every record found is returned, institution first; `entity_type` `institutions`, `funders`, or `publishers` narrows it to that one. A Crossref Funder Registry DOI (`10.13039/…`) resolves to the funder unless `entity_type` is `works`
- An arXiv ID (`1706.03762`, `hep-th/9901001`, `arXiv:1706.03762`, an arxiv.org `/abs/` or `/pdf/` URL, or its `10.48550/arXiv.…` DOI) resolves to its work under any `entity_type`. A version suffix is dropped and named in `notice`; a work OpenAlex holds under no arXiv DOI is found by its arXiv landing page, one billed list call that `notice` names, and a miss names the several works that page matched or why the lookup failed
- An OpenAlex ID that was merged into another resolves to the surviving record, and `notice` names both IDs
- Short names share the bare OpenAlex ID shape (keyword `p53` reads as publisher `P53`), so a bare OpenAlex ID that resolves nothing is searched as a name next, under `entity_type` when given, and the notice names both outcomes; a real ID still resolves with its one request. Under `entity_type: "keywords"` the shape is searched as a keyword name from the start
- `filters` narrows autocomplete only and requires `entity_type` — a name query passing `filters` without it is rejected before any request (`filters_without_entity_type`). On an identifier lookup they're ignored and named in a notice; a name search that matches nothing under `filters` echoes them and suggests loosening them first
- With `entity_type` set, OpenAlex autocomplete fails on a name over 1,000 characters; that failure is reported once as `query_too_long` with advice to shorten the name, not retried as an outage
- Reports OpenAlex daily-budget cost and remaining balance

---

### `openalex_get_citation_graph` <sub>tool</sub>

- `direction` sets the edge: `citations` (works citing the seed), `references` (the seed's own reference list), `reviews` (peer reviews and book reviews of the seed; OpenAlex links only part of those it holds, so none does not show it was never reviewed), `related_to` (OpenAlex's algorithmic related works, ~8-30 typical, may be empty). `cites` and `cited_by`, OpenAlex's filter names for the first two, still work as synonyms, and the echo names the filter an alias ran as (`direction=references (cited_by)`)
- `seed_id` accepts an OpenAlex work ID (bare, or its OpenAlex record-page or API URL), DOI, PMID, PMCID, or arXiv ID (a version suffix is dropped and named in `notice`; a work OpenAlex holds under no arXiv DOI is found by its arXiv landing page, one billed list call); validated against a live lookup first, so a non-existent seed fails as `NotFound` rather than returning an empty graph, and the ID of another entity type fails as `id_type_mismatch` before any upstream call
- `notice` reports on the seed itself:
  - a seed OpenAlex marks retracted, or withdrawn or removed, is named as such, with the notice works OpenAlex links to it; the edges are listed as they are
  - a seed ID that was merged into another work says the edges are walked from the surviving work
  - on a first page with no `filters`, a `citations`, `references`, or `reviews` walk that matches fewer edges than the seed's own `cited_by_count`, `referenced_works_count`, or `reviewed_by_count` gives both numbers and names the works view inputs not yet widened, without promising they close the gap
- `include_unmatched: true`, on `references`, adds `unmatched_references`: the printed references OpenAlex matched to no work, paged by `per_page` and `unmatched_offset`, apart from `cursor`. Another direction fails as `unmatched_without_references`
- A `references` walk reaches at most 5,000 works, the most OpenAlex keeps in one work's `referenced_works`; `notice` says when the seed is at that limit
- `corpus`, `include_pulled`, and `include_parts` widen the works view of the graph page; the seed lookup answers under any view. Without them a walk can match fewer edges than the seed's own tally; a `reviews` walk leaves out only the expansion corpus. A `cursor` does not carry them: send the same values on every page
- `meta.merged_ids` lists each merged-away ID a filter named with the ID it was merged into
- Stacks with `filters`/`sort`/`select` (`author_list` included) to narrow the graph; `filters` cannot set `cites`/`cited_by`/`related_to`, nor an alias of one such as `cited_works` — those keys are reserved for `direction`
- Cursor pagination, up to 100 results per page (default 25); a page is `per_page` works, whole
- The same 8,000,000-byte `response_too_large` failure (naming a `per_page` that fits) and 100-authorship cap disclosure as `openalex_search_entities`
- `meta.timed_out` marks a walk OpenAlex stopped after 5 seconds, partial as on `openalex_search_entities`
- The seed lookup, the graph page, and the review-link and reference-list lookups share one 50-second deadline, so a slow upstream fails as `upstream_timeout` inside a client's 60-second wait
- Reports OpenAlex daily-budget cost, covering every upstream request — the seed lookup (up to three for an arXiv ID), the graph page, and for `reviews` the link lookup, billed as a list request — plus remaining balance. Past 100 reviews, `filters` run in a request of their own for every 100, priced as a list, or as a search with a `.search` filter

---

### `openalex_check_references` <sub>tool</sub>

- Needs `OPENALEX_API_KEY`, and the operator can switch it off with `OPENALEX_REFERENCE_CHECK=false`
- Takes up to 1,000 printed references, in any citation style or as bare identifiers, and checks the first 100 usable ones per call; `next_position` gives where to continue, and `unchecked` lists the ones left out as blank, under 3 characters, or over 1,000
- Each result has a `status` (`found`, `uncertain`, `not_found`, `error`), the matched or candidate work with its retraction and pull flags, the title, authors, or year that differ, and whether each printed DOI, PMID, PMCID, arXiv ID, or OpenAlex ID belongs to that work
  - `not_found` is not proof that a reference is made up, since OpenAlex lacks many books, theses, reports, and older or non-English works; `found` does not mean that every detail is right
  - `is_retracted: false` is not proof either: OpenAlex can hold a second, unmarked record of a retracted paper, which a reference without its DOI can match
- Costs $0.001 per reference, repeats included; one that comes back as `error` is free
- The text of each reference goes to OpenAlex and to an outside AI provider it uses
- A list usually takes seconds and can take over a minute, so give the client at least 90 seconds: a list it stops waiting for can still be charged
- A list that may have been charged but got no usable answer fails as `check_outcome_unknown` and is not sent again

---

### `openalex_describe_fields` <sub>tool</sub>

- Lists every valid field name for an entity type + context (`filter`, `group_by`, `select`) — the complete pool, never truncated
- `group_by` is the filter set minus what OpenAlex rejects as an aggregation key: raw date fields, `.search`/`.search.exact` operators, `from_*`/`to_*` range modifiers, and a per-entity-type set found by grouping every listed field against the live API — decimal scores such as `fwci`, several source year fields, `display_name`, and external-ID fields among them
- `created_date`, `updated_date`, and their `from_`/`to_` forms are listed filters that OpenAlex serves only on a paid plan; without one, a filter on them, or a sort by `created_date` or `updated_date`, fails on its first request as `upstream_plan_required`, with no retry
- Optional `query` reorders results by name similarity without dropping any field — a nested value's parent object stays reachable further down the list
- Backed by a generated field catalog — no live API calls

---

### `openalex_literature_review` <sub>prompt</sub>

- Arguments: `topic` required; `scope` (`narrow` / `broad`) optional, defaults to `narrow`
- Returns one user message walking a 6-step workflow: resolve entities, search literature, identify key papers, trace citations, analyze the landscape, synthesize findings
- `scope` changes the search step: `narrow` favors exact search with tight topic filters; `broad` adds semantic search across multiple related topic IDs

---

### `openalex_research_landscape` <sub>prompt</sub>

- Arguments: `topic` required
- Returns one user message walking a 7-step quantitative workflow: resolve the topic ID, volume trends, top contributors (institutions/countries/journals), open access rate, funding sources, most-cited works, emerging fronts
- The funding step groups by `funders.id`, which counts every work that lists a funder and labels each group with the funder's name; for grants it groups the topic's works by `awards.id` and opens the top `G…` IDs on `entity_type: "awards"` for amounts and dates, since few awards carry a topic of their own

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

OpenAlex-specific:

- Typed API client with automatic ID normalization (DOI, ORCID, ROR, PMID, PMCID, ISSN, and arXiv IDs; DOI, ORCID, ROR, PubMed, PubMed Central, arXiv, and OpenAlex record-page and API URLs over `http`, `https`, or no scheme)
- Argument aliases for the names callers reach for: `filter` → `filters` (search, trends, resolve, citation graph), `entity` → `entity_type` (search, trends, resolve, describe fields), `limit` → `per_page` (search, trends, citation graph), `search` → `query` (search), `name` → `query` (resolve), `work_id` → `seed_id` (citation graph)
- Keyless by default — an optional API key raises rate and daily-budget limits and turns on `openalex_check_references`, and an optional `mailto` identifies the caller to OpenAlex's polite pool
- HTTP status codes mapped to specific MCP error classes (400 → InvalidParams, or ServiceUnavailable when a semantic search's query embedding failed upstream; 403 → Forbidden, with its own reason when OpenAlex refuses a paid-plan filter or sort; 422 → ValidationError; 429 → RateLimited) with upstream messages surfaced; a redirect OpenAlex sends in a loop, or to a non-http(s) location, fails as `upstream_unavailable` with `retryable: false`, since retrying repeats it
- Timeout-aware request retries and cancellation support via `AbortSignal`; a query OpenAlex stops as too slow (HTTP 504 `query_timeout`) fails at once as a non-retryable `upstream_timeout`, and the billed reference check is resent only when nothing was charged

Agent-friendly output:

- Provenance — every API-calling tool reports OpenAlex daily-budget cost, remaining balance, and reset time (`budget.costUsd`, `remainingUsd`, `resetsInSeconds`)
- Effective-query echo — search, trends, and citation-graph responses echo the criteria that actually ran, so an empty result is diagnosable without re-reading the request
- Discriminated output contracts — typed error reasons (`entity_not_found`, `upstream_budget_exhausted`, `semantic_per_page_cap`, `reserved_filter_key`, and more) each carrying an explicit recovery hint
- Response shaping — abstracts are reconstructed from OpenAlex's inverted-index encoding into plaintext, and `display_name` stays `null` for untitled or paratext records instead of being backfilled
- Clean provider text — OpenAlex passes titles, abstracts, and names through unsanitized; HTML entities are decoded against the full WHATWG table, comments and HTML/JATS/MathML formatting tags are removed, CDATA wrappers and IOP's `<?CDATA …?>` math markers are unwrapped with their TeX kept, MathType equation blobs (`% MathType!MTEF!…!44A1!`) are removed while the TeX that restates them stays, and a double-escaped line break (a literal `\n`) becomes a space; literal text such as `A < B`, `95% CI`, and TeX such as `\nu` is kept. Identifier and URL fields (`id`, `doi`, `ids`, `orcid`, `ror`, `issn`, `*_url`, lineages) are returned exactly as OpenAlex stores them, so each one resolves when passed back. The text output escapes that text for Markdown, so a stray `*`, `<tag>`, or `[x](y)` renders as written, and line breaks, tabs, and leading or trailing spaces read back as the structured output holds them; a multi-line `display_name` renders on its own `**Display Name:**` line. Notices escape caller text the same way. IDs, and URLs that render as links, stay byte-identical

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http openalex-mcp-server https://openalex.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add openalex-mcp-server -- npx -y @cyanheads/openalex-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "openalex-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/openalex-mcp-server"]
    }
  }
}
```

An optional `OPENALEX_API_KEY` — a free [OpenAlex account key](https://openalex.org/settings/api) — raises the rate limits and daily budget over anonymous access and turns on `openalex_check_references`; `OPENALEX_MAILTO` identifies you to OpenAlex's [polite pool](https://developers.openalex.org/guides/authentication). For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto` (resolves to `stateful`). The server declares `stateless` in code; an explicit value overrides it. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_ALLOWED_ORIGINS` | Comma-separated allow-list of browser `Origin` headers for HTTP transport. Unset = loopback-only; set to `*` to disable. | _loopback only_ |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `MCP_LOG_RATE_LIMIT_THRESHOLD` | Most log records kept per level and message per minute; `0` keeps every record. Each 2xx OpenAlex response, $0 lookups included, writes one `OpenAlex response metrics` record at `info` to the process log (route, parameter names, cost, remaining budget), never to the client, so a busy server keeps at most this many per minute. The Docker image sets it to `0`. | `10` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend. | `in-memory` |
| `OPENALEX_API_KEY` | OpenAlex account API key, sent upstream as `api_key=` (free from [openalex.org/settings/api](https://openalex.org/settings/api)). Without it, anonymous rate limits apply and `openalex_check_references` is left out. | — |
| `OPENALEX_MAILTO` | Email sent upstream as `mailto=` to identify yourself to OpenAlex (the "polite pool"); a courtesy identifier, separate from the API key. | — |
| `OPENALEX_BASE_URL` | OpenAlex API base URL. | `https://api.openalex.org` |
| `OPENALEX_FILTER_STRING_INPUT` | Accept unambiguous native filter strings on `openalex_search_entities`. Set `false` to require record objects; invalid boolean values fail startup. | `true` |
| `OPENALEX_CLAMP_PER_PAGE` | Clamp oversized positive integer `per_page` (100 search/citation, 50 semantic, 200 analysis), `slice.limit` (5,000), and `sample` (10,000) with a requested/applied notice. Set `false` to reject each over its cap; invalid boolean values fail startup. | `true` |
| `OPENALEX_FILTER_RECORD_REPAIR` | Accept boolean and number values, nested objects, and quoted keys in the `filters` record of every filter-taking tool, normalized to string values under dotted keys and disclosed in `notice`. Set `false` to require string values; invalid boolean values fail startup. | `true` |
| `OPENALEX_SELECT_STRING_INPUT` | Accept a comma-separated `select` string on `openalex_search_entities` and `openalex_get_citation_graph`, disclosed in `notice`. Set `false` to require an array; invalid boolean values fail startup. | `true` |
| `OPENALEX_BLANK_OPTIONAL_ENUM` | Read an empty string (`""`) sent by form clients for any optional tool input, not only an enum, or the `scope` argument of the `openalex_literature_review` prompt as unset, with no response notice; enum and `scope` blanks are counted in `openalex.optional_enum.blanks`. Set `false` to reject it on inputs that do not accept one; invalid boolean values fail startup. | `true` |
| `OPENALEX_REFERENCE_CHECK` | Offer `openalex_check_references`, which needs `OPENALEX_API_KEY` and bills it $0.001 per reference. Set `false` to leave it out, such as when callers share the key; invalid boolean values fail startup. | `true` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry) (spans, metrics, completion logs). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/openalex-mcp-server.git
  cd openalex-mcp-server && bun install
  cp .env.example .env   # optionally set OPENALEX_API_KEY
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lints, formats, type-checks
  bun run test       # Runs the test suite
  ```

### Docker

```sh
docker run --rm -e OPENALEX_API_KEY=your-key -p 3010:3010 ghcr.io/cyanheads/openalex-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/openalex-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/openalex-mcp-server:latest"]`. To build locally, `docker build -t openalex-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools and prompts. |
| `src/config/` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools/definitions/` | Tool definitions (`*.tool.ts`). |
| `src/mcp-server/prompts/definitions/` | Prompt definitions (`*.prompt.ts`). |
| `src/services/openalex/` | OpenAlex API client, field catalog, and domain types. |
| `skills/` | The published `openalex-guide` agent skill, served over MCP and shipped with the package. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Wrap OpenAlex responses: validate the raw payload → normalize to a domain type → return the output schema; never fabricate missing fields
- Always resolve names to IDs via `openalex_resolve_name` before filtering by entity

## Contributing

Issues are welcome. Run checks before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
