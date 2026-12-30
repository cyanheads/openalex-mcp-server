/**
 * @fileoverview Identifier URLs: the spellings a DOI, ORCID, ROR, PubMed, or PubMed Central URL
 * is written in, read down to the identifier each carries and its canonical URL, and a Wikidata
 * item's, read down to its Q-ID; and the shape of a bare ROR. ID lookups, the arXiv DOI parse, and
 * filter values all read such a URL here.
 * @module services/openalex/identifier-url
 */

/** An identifier URL as `readIdentifierUrl()` reads it. */
export interface IdentifierUrl {
  /** The identifier alone: `10.1038/nature12373`, `0000-0002-1825-0097`, `21491125`, `PMC1234567`. */
  id: string;
  scheme: 'doi' | 'orcid' | 'pmcid' | 'pmid' | 'ror';
  /** The identifier's canonical URL: `https://doi.org/10.1038/nature12373`. */
  url: string;
}

/**
 * A DOI, ORCID, or ROR URL up to its identifier: `http://`, `https://`, or no scheme; an optional
 * `www.`; `doi.org`, `dx.doi.org`, `orcid.org`, or `ror.org`, in any case. The host is anchored on
 * the left by the start of the value and on the right by the `/`, so a longer domain, a port, or
 * a credential (`doi.org.example`, `notror.org`, `orcid.org@example.com`) is never read as one.
 */
const REGISTRY_URL = /^(?:https?:\/\/)?(?:www\.)?(?:dx\.(?=doi))?(doi|orcid|ror)\.org\//i;

/**
 * A PubMed article URL: the current `pubmed.ncbi.nlm.nih.gov/<PMID>` or the legacy
 * `ncbi.nlm.nih.gov/pubmed/<PMID>` that redirects to it, ending at an optional `/`, query string,
 * or fragment. The host is anchored as `REGISTRY_URL`'s is.
 */
const PUBMED_URL =
  /^(?:https?:\/\/)?(?:www\.)?(?:pubmed\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pubmed)\/(\d+)\/?(?:[?#]|$)/i;

/**
 * A PubMed Central article URL, ending and anchored as `PUBMED_URL` is: the current
 * `pmc.ncbi.nlm.nih.gov/articles/…` or the legacy `ncbi.nlm.nih.gov/pmc/articles/…`. The article
 * is a PMCID, or its digits alone, the form OpenAlex serves in a work's `ids.pmcid`.
 */
const PMC_URL =
  /^(?:https?:\/\/)?(?:www\.)?(?:pmc\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pmc)\/articles\/(?:PMC)?(\d+)\/?(?:[?#]|$)/i;

/**
 * An ORCID or ROR URL's path when it is the ID itself, ending as `PUBMED_URL` does. Any other path
 * (`search?query=<ROR>`) can hold the ID in its query string, where OpenAlex finds a ROR.
 */
const REGISTRY_PAGE = {
  orcid: /^(\d{4}-\d{4}-\d{4}-\d{3}[\dX])\/?(?:[?#]|$)/i,
  ror: /^(0[0-9a-hj-km-np-tv-z]{6}\d{2})\/?(?:[?#]|$)/i,
};

/**
 * Whether `value`, already trimmed, is a bare ROR in either case: a leading `0`, six base32
 * characters, then two check digits.
 *
 * The leading zero is what separates one from a PMID: PMIDs are assigned sequentially and never
 * carry one, so no value of this shape is a reachable PMID. All-digit RORs are ordinary (Baylor
 * `005781934`, Istanbul Technical `059636586`), so no letter is required.
 */
export function isBareRor(value: string): boolean {
  return REGISTRY_PAGE.ror.exec(value)?.[1] === value;
}

/**
 * Read `value`, already trimmed, as an identifier URL, or return undefined for anything else.
 *
 * A DOI is everything after the host, as written: its casing, `%2F`, `?`, `#`, and a trailing `/`
 * can all be part of a DOI. An ORCID or ROR drops a trailing `/`, query string, and fragment, and
 * keeps its casing; a path that is not the ID itself is kept whole, as a DOI is. Runs on
 * caller-sized text in linear time.
 */
export function readIdentifierUrl(value: string): IdentifierUrl | undefined {
  const registry = REGISTRY_URL.exec(value);
  if (registry) {
    const rest = value.slice(registry[0].length);
    const scheme = registry[1]?.toLowerCase() as 'doi' | 'orcid' | 'ror';
    const id = scheme === 'doi' ? rest : (REGISTRY_PAGE[scheme].exec(rest)?.[1] ?? rest);
    return { scheme, id, url: `https://${scheme}.org/${id}` };
  }

  const pmid = PUBMED_URL.exec(value)?.[1];
  if (pmid) return { scheme: 'pmid', id: pmid, url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}` };

  const article = PMC_URL.exec(value)?.[1];
  if (!article) return;
  const id = `PMC${article}`;
  return { scheme: 'pmcid', id, url: `https://pmc.ncbi.nlm.nih.gov/articles/${id}` };
}

/**
 * A Wikidata item: a bare Q-ID, or an item page or entity URL on `wikidata.org`, ending and anchored
 * as `PUBMED_URL` is. `wiki/Special:EntityPage/Q…` is the item page as a Wikipedia sidebar links it.
 */
const WIKIDATA_ITEM =
  /^(?:(Q\d+)|(?:https?:\/\/)?(?:www\.|m\.)?wikidata\.org\/(?:entity|wiki(?:\/Special:EntityPage)?)\/(Q\d+)\/?(?:[?#].*)?)$/is;

/**
 * The Q-ID, in upper case, of `value`, already trimmed, or undefined when it names no Wikidata item.
 * It carries no canonical URL, unlike an `IdentifierUrl`: OpenAlex stores more than one spelling.
 */
export function readWikidataId(value: string): string | undefined {
  const item = WIKIDATA_ITEM.exec(value);
  return (item?.[1] ?? item?.[2])?.toUpperCase();
}
