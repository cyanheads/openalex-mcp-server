---
name: openalex-guide
description: Gates and identifier chains for the openalex_* tools — which filter key answers the question (topic or text, institution or its lineage, venue, funders or awards), how to read group_by counts, where W/A/S/I/T/P/F/G IDs come from, how to pin an author without picking a namesake, and how to check a bibliography. Use when answering literature, citation, bibliometric, author, institution, or research-funding questions with openalex_* tools.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.3"
---

## Scope

OpenAlex is a CC0 catalog of scholarly metadata: works, authors, sources (journals, repositories, conferences), institutions, topics, keywords, publishers, funders, and awards (grants). Reach for it to find literature and to count it: who published what, where, with whom, funded by whom, and who cites it.

Not here: article full text (a work carries an abstract when OpenAlex has one, and a readable copy's link in `best_oa_location`), trial registries, MeSH indexing, and other databases' citation counts. `cited_by_count` and every count here are OpenAlex's own tallies; cite them as such. Concept IDs (`C…`) are retired; topics replace them.

## Identifiers

| ID | Entity | Where it comes from |
|:---|:-------|:--------------------|
| `W…` | work | search results, the citation graph, `openalex_resolve_name` on a title, DOI, PMID, PMCID, or arXiv ID (`id` on `openalex_search_entities` takes the identifiers directly) |
| `A…` | author | `openalex_resolve_name` on a name or ORCID; a work's `author_list` or `authorships` |
| `S…` | source | `openalex_resolve_name` on a name or ISSN; a work's `primary_location.source` |
| `I…` | institution | `openalex_resolve_name` on a name or ROR; a work's `authorships` |
| `T…` | topic | `openalex_resolve_name` with entity_type topics; a work's `primary_topic` |
| field, subfield, domain | topic hierarchy | a topic record's `field`, `subfield`, `domain`; filter with the trailing number (`primary_topic.field.id: "13"`) |
| slug | keyword | `openalex_resolve_name` with entity_type keywords; keyword IDs are slugs (`groundwater`), never `K…` |
| `P…` | publisher | `openalex_resolve_name`; a journal's `host_organization` (a repository's names its host institution instead) |
| `F…` | funder | `openalex_resolve_name` on a name, ROR, or Funder Registry DOI; a work's `funders` |
| `G…` | award | no name lookup: `openalex_search_entities` on entity_type awards (`query`, or the `funder_award_id` filter); a work's `awards` |

Some works filters take a value rather than an entity ID. `openalex_resolve_name` with no `entity_type` finds these from a name and gives the key in `filter_key`: countries (`authorships.countries`), licenses (`locations.license`), Sustainable Development Goals (`sustainable_development_goals.id`), work types (`type`), and languages (`language`).

OpenAlex answers a merged-away ID with the record it was merged into. An `id` lookup, a citation-graph seed, or a `resolve_name` identifier says so in `notice`; use the surviving ID from then on. A list filter reports each pair in `meta.merged_ids`, and its results and counts are the surviving entity's.

## Gates

### Pick the filter key that matches the question

Each pair returns a different population. Choose deliberately, and name the key in the answer.

- **Topic or text.** `primary_topic.id` holds works whose main topic is T; `topics.id` holds works carrying T among any of their topics, a much larger set. `query` also matches full text where OpenAlex holds it, so it returns works that only mention a phrase; the `title_and_abstract.search` filter keeps to works about it. For a plain-language question, `rerank: true` reorders the top 100 by how well each work answers it, at twice the price of the page. On works, a wildcard needs `search_mode: "exact"` or a `.search.exact` key; a longer keyword query drops it, and `notice` says so.
- **Institution or lineage.** `authorships.institutions.id` counts that exact institution; `authorships.institutions.lineage` adds its child institutions (affiliated hospitals, institutes). Rankings shift between the two. A `status` other than `active` marks a defunct (`inactive`) or `withdrawn` record. An inactive record may name its successor in `associated_institutions`, which needs an explicit `select`; the predecessor's works stay under its own ID, and where its `lineage` lists the successor, the successor's `.lineage` filter counts them too (as of 2026-12-05, Institute of Science Tokyo, I4400009020: 13,238 works by `authorships.institutions.id`, 246,141 by `.lineage`).
- **Venue.** `primary_location.source.id` is where a work was published. `locations.source.id` matches any copy, so a repository or preprint server counts every deposited version: arXiv holds more than twice as many works by `locations` as by `primary_location`.
- **Funding.** On works, `funders.id` holds works that acknowledge a funder, and `awards.funder_id` the smaller set matched to one of its specific grants. The `awards` entity holds the grants themselves, with amounts, dates, and investigators. An agency and its sub-agencies are separate funders (NIH and each of its institutes has its own `F…` ID, and a work often lists both): OR the IDs when the question means the whole agency.
- **Groups of countries.** A country filter takes a collection ID for the whole group: EU27 `col_LV29j8URoX`, OECD `col_WrLDEu2hj4`, high income `col_2CFt5cQgLh`, upper-middle income `col_UR9CThUB32`, lower-middle income `col_GsJkKYB59g`, low income `col_WXiZS2Kp4u`, Africa `col_9efrGJ3bc9`, Americas `col_2oHXPDj8kP`, Latin America and the Caribbean `col_WzKmMjhM92`, Asia `col_iHPNsaFk5D`, Europe `col_fYwE5vyVuM`, Oceania `col_m5Rvr345BN`. The filter selects works, so a country `group_by` still lists co-authors' countries outside the group (the US under EU27). Publishers `country_codes`, funders `country_code`, and awards `recipient_countries.country_code` take no collection ID.

### Read group_by counts against `meta.count`

- A multi-valued field (institutions, countries, authors, topics, funders, sources at any location) counts a work once in every group it belongs to, so the groups can sum past the total; a work with no value falls in no group unless that field carries `:include_unknown` (or `include_unknown: true` is set), so the sum can also fall short. Compute shares with `meta.count` as the denominator, never the group sum. Single-valued fields (`publication_year`, `type`, `oa_status`) partition the total.
- A comma-separated `group_by` (up to three fields) nests each field's groups under the previous one's. Read a nested count against its parent group's `count`, not `meta.count`. `per_page` caps every level, so a nested list holding `per_page` groups may be missing its tail, and `meta.groups_count` counts top-level groups only.
- `min_count` leaves small groups out of `groups`. For a figure over everything matched, read `summary` (returned with `measures`), never an average of the groups.
- `meta.timed_out` means OpenAlex stopped at 5 seconds: the count, the groups, and `summary` are all partial, so compute no share or total from them. Follow `notice` and rerun.
- The current year is partial. Its point on a trend is not a decline; stop at the last full year or label it "to date".
- On awards, groups count grants; `rank_by` `{"field": "amount_usd", "stat": "sum"}` adds each group's summed dollars (Funding behind a topic, step 4).

### Know what a works list leaves out

Works lists, `group_by` counts, and citation-graph pages draw from OpenAlex's default view: the curated core, without the expansion corpus (mostly dataset and single-repository records, `is_xpac`), pulled works (retracted, withdrawn, or removed), or components of other works (a figure or data file with its own DOI, a book's front matter). A reference list, a grant's outputs, or a dataset count can come back short of the record's own `referenced_works_count`, `cited_by_count`, or `funded_outputs_count`.

- `corpus: "all"` adds the expansion corpus, `include_pulled: true` pulled works, and `include_parts: true` components; `false` keeps pulled works or components out even under an `openalex` or `doi` ID filter, which otherwise brings them back. Works only; an `id` lookup answers under any view.
- On a first unfiltered `citations`, `references`, or `reviews` page, `openalex_get_citation_graph` names the gap between the seed's own count and the edges it matched, and the inputs not yet widened. The seed's count is OpenAlex's own tally, so even the widest view can land a few works off it either way.
- A `cursor` does not carry these inputs: send the same values on every page, or the walk mixes two views.
- A retracted or pulled work shows in `is_retracted` and `is_pulled` (`openalex_resolve_name` marks `is_pulled`); a `pull_notice_works` link on a work neither flag marks is no sign it was retracted.
- For careful bibliometrics stay on the default view and say so; to find one specific dataset or measure total coverage, use `corpus: "all"`.

### Pin the author before listing works

1. Holding an ORCID, skip the name: `openalex_resolve_name` takes the ORCID directly, and the works filter `authorships.author.orcid` takes it without an author ID.
2. A name returns at most 10 matches, and a common name has thousands of profiles, so the right person may not be among them. Narrow with `filters` on entity_type authors, `last_known_institutions.id` or `affiliations.institution.id` (any past affiliation), before choosing.
3. Matches can include other forms of the name ("W. Wang" for "Wei Wang"), so check `display_name` first. Choose by the `hint` (last institution), `works_count`, and topics, then confirm on one paper you know is theirs: their `A…` ID must appear in its `author_list`.
4. A person can have stray or split profiles beside the main one. OR every confirmed `A…` ID in `authorships.author.id`; never add an unconfirmed namesake.

### Reproducible samples

A seed reproduces a draw from the same filters, but OpenAlex updates its catalog continuously. Keep the drawn IDs, and record the seed, the exact filters, and the retrieval date with them. For a stratified sample, draw one seeded sample per stratum filter, sized from that stratum's `analyze_trends` count.

## Workflows

### Who leads a field, and how output moved

1. Resolve the topic to `T…` (or take a field or subfield ID from its record for a broader cut).
2. `openalex_analyze_trends` on works, `group_by` `authorships.institutions.id` (or `.lineage`), filtered by the topic and a `publication_year` range (`2020-2024`, or `2020..2024`): the ranking. For impact, add `rank_by` `{"field": "cited_by_count", "stat": "sum"}`: groups rank by their works' total citations, each carrying `metric.value`. Rank by `sum` for total impact: `max` ranks a group by its one most-cited work. For typical impact, rank by a `median` or `mean` (of `fwci`, say) or a `percent`, with `min_count` so that single-work groups do not lead; `measures` puts more statistics on each group. A `mean` or `min` ranking with neither `measures` nor `min_count` lists groups with no value (`null`) first, so a small `per_page` can hold only them. A ranking alone also gets nothing for the `summary_stats` fields and `citation_normalized_percentile.value` (`null`, or 0 under `sum`; the notice says the groups are not ranked): pass the same field and stat in `measures`, though works venue `summary_stats` are computed only on entity_type sources.
3. For each leader, group by `publication_year` with the institution ID added to the same filters: its trend.

### Who cites a work, and where

- The distribution of citing works by venue, institution, country, or year is one `openalex_analyze_trends` call on works with the `cites` filter set to the `W…` ID, grouped by the field you want. It costs far less than paging the graph.
- `openalex_get_citation_graph` direction `citations`, sorted `-cited_by_count`, lists the citing works themselves; take venue from `primary_location.source`.
- For a complete reference list, walk direction `references` with `corpus: "all"` and `include_pulled: true`, and compare the count with the seed's `referenced_works_count`. Add `include_unmatched: true` for the printed references OpenAlex matched to no work. A walk reaches at most 5,000 references.
- Direction `reviews` lists the peer reviews and book reviews of a work (the seed's `reviewed_by_count`). OpenAlex links only part of those it holds, so none is no sign the work was never reviewed.

### Check a bibliography

1. Pass the references as printed, all in one list, to `openalex_check_references`; continue from `next_position`. It costs $0.001 a reference and sends their text to OpenAlex and an outside AI provider. It needs an API key and the operator can switch it off; without the tool, search each title and author by hand.
2. Read `status`, then `differences`, each identifier's own `status`, and the work's `is_retracted` and `is_pulled`. `uncertain` means compare the candidate yourself. `not_found` is not proof of fabrication, and `found` does not mean every detail is right. `is_retracted: false` is no proof either: a reference without its DOI can match a second, unmarked record of a retracted paper (a title ending "(Retracted article …)"), so where it matters, resolve the paper's DOI.
3. On `check_outcome_unknown`, sending the list again may be charged again.

### Funding behind a topic

1. Count funders of the topic's works: `openalex_analyze_trends` on works, `group_by` `funders.id`, filtered by the topic.
2. Reach the grants from the works side: group the topic's works by `awards.id`, which ranks grants by how many of those works each funded. Few awards carry a topic classification of their own, so an awards search filtered by topic is a lower bound, not the topic's grants. A work's `awards` field names its `G…` IDs; works filtered by `awards.id` are one grant's outputs.
3. A grant number is not unique: one `funder_award_id` can sit on award records of different funders. Narrow with the `funder.id` filter before treating a record as the grant.
4. Funding totals: `amount_usd` is converted from `amount` and `currency`; many awards carry none, and some carry 0 or a negative value. Sum in one call instead of paging: `openalex_analyze_trends` on awards with the grants' filter (`id` ORing their `G…` IDs, or `funder.id`), `group_by` `funder.id`, `rank_by` `{"field": "amount_usd", "stat": "sum"}`. Repeat it with `amount_usd` `>0` added: that group's `count` is how many awards carry a positive amount, and negative amounts lower the unfiltered sum. Report the sum with that coverage; never present it as the full amount.
