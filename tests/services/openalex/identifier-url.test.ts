/**
 * @fileoverview Tests for the identifier-URL readers: every host, scheme, and case a DOI, ORCID,
 * ROR, PubMed, PubMed Central, or Wikidata URL is written in, a bare ROR, and the look-alikes that
 * are none of them. Their timing shapes live in `security.test.ts`.
 * @module services/openalex/identifier-url.test
 */

import { describe, expect, it } from 'vitest';
import {
  isBareRor,
  readIdentifierUrl,
  readWikidataId,
} from '@/services/openalex/identifier-url.js';

const DOI = {
  scheme: 'doi',
  id: '10.1038/nature12373',
  url: 'https://doi.org/10.1038/nature12373',
};
const ORCID = {
  scheme: 'orcid',
  id: '0000-0002-1825-0097',
  url: 'https://orcid.org/0000-0002-1825-0097',
};
const ROR = { scheme: 'ror', id: '021nxhr62', url: 'https://ror.org/021nxhr62' };
const PMID = {
  scheme: 'pmid',
  id: '21491125',
  url: 'https://pubmed.ncbi.nlm.nih.gov/21491125',
};
const PMCID = {
  scheme: 'pmcid',
  id: 'PMC3084216',
  url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216',
};

describe('readIdentifierUrl (gh #172)', () => {
  it.each([
    ['https://doi.org/10.1038/nature12373', DOI],
    ['http://doi.org/10.1038/nature12373', DOI],
    ['https://dx.doi.org/10.1038/nature12373', DOI],
    ['http://dx.doi.org/10.1038/nature12373', DOI],
    ['https://www.doi.org/10.1038/nature12373', DOI],
    ['HTTPS://DOI.ORG/10.1038/nature12373', DOI],
    ['Http://DX.Doi.Org/10.1038/nature12373', DOI],
    ['doi.org/10.1038/nature12373', DOI],
    ['dx.doi.org/10.1038/nature12373', DOI],
    ['www.doi.org/10.1038/nature12373', DOI],

    ['https://orcid.org/0000-0002-1825-0097', ORCID],
    ['http://orcid.org/0000-0002-1825-0097', ORCID],
    ['https://www.orcid.org/0000-0002-1825-0097', ORCID],
    ['HTTPS://ORCID.ORG/0000-0002-1825-0097', ORCID],
    ['orcid.org/0000-0002-1825-0097', ORCID],
    ['https://orcid.org/0000-0002-1825-0097/', ORCID],
    ['https://orcid.org/0000-0002-1825-0097?lang=en', ORCID],
    ['http://orcid.org/0000-0002-1825-0097/?lang=en#works', ORCID],

    ['https://ror.org/021nxhr62', ROR],
    ['http://ror.org/021nxhr62', ROR],
    ['https://www.ror.org/021nxhr62', ROR],
    ['HTTPS://ROR.ORG/021nxhr62', ROR],
    ['ror.org/021nxhr62', ROR],
    ['https://ror.org/021nxhr62/', ROR],
    ['https://ror.org/021nxhr62#names', ROR],
    ['www.ror.org/021nxhr62/?a=b/', ROR],

    ['https://pubmed.ncbi.nlm.nih.gov/21491125', PMID],
    ['https://pubmed.ncbi.nlm.nih.gov/21491125/', PMID],
    ['http://www.pubmed.ncbi.nlm.nih.gov/21491125', PMID],
    ['pubmed.ncbi.nlm.nih.gov/21491125', PMID],
    ['HTTPS://PUBMED.NCBI.NLM.NIH.GOV/21491125/', PMID],
    ['https://pubmed.ncbi.nlm.nih.gov/21491125/#abstract', PMID],
    ['https://pubmed.ncbi.nlm.nih.gov/21491125#abstract', PMID],
    ['https://pubmed.ncbi.nlm.nih.gov/21491125/?from_term=graphene&from_pos=1', PMID],
    ['https://www.ncbi.nlm.nih.gov/pubmed/21491125', PMID],
    ['http://ncbi.nlm.nih.gov/pubmed/21491125/?dopt=Abstract', PMID],

    ['https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/', PMCID],
    ['https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216', PMCID],
    ['http://www.ncbi.nlm.nih.gov/pmc/articles/PMC3084216/', PMCID],
    ['ncbi.nlm.nih.gov/pmc/articles/pmc3084216', PMCID],
    ['https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/?report=reader', PMCID],
    ['https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/#sec1', PMCID],
    // The form OpenAlex itself serves in a work's `ids.pmcid`: the digits alone.
    ['https://www.ncbi.nlm.nih.gov/pmc/articles/3084216', PMCID],
  ])('reads %s', (value, expected) => {
    expect(readIdentifierUrl(value)).toEqual(expected);
  });

  /** A DOI can hold any of these characters, so none is cut, decoded, or folded. */
  it.each([
    '10.1136/BMJ.F5137',
    '10.1038%2Fnature12373',
    '10.1038/nature12373/',
    '10.1038/nature12373?x=1',
    '10.1002/(SICI)1097-4636(199706)35:4<439::AID-JBM4>3.0.CO;2-#',
    '10.1002/1097-0142(19940801)74:3+<1030::aid-cncr2820741510>3.0.co;2-q',
  ])('keeps the DOI suffix of %s as written', (doi) => {
    expect(readIdentifierUrl(`http://dx.doi.org/${doi}`)).toEqual({
      scheme: 'doi',
      id: doi,
      url: `https://doi.org/${doi}`,
    });
  });

  it('keeps the casing of an ORCID or ROR as written', () => {
    expect(readIdentifierUrl('http://orcid.org/0000-0002-1694-233x')?.id).toBe(
      '0000-0002-1694-233x',
    );
    expect(readIdentifierUrl('HTTP://ROR.ORG/021NXHR62')?.url).toBe('https://ror.org/021NXHR62');
  });

  /**
   * OpenAlex finds a ROR at the end of whatever URL it is given, so a query string is cut only
   * after a path that is the ID itself.
   */
  it.each([
    ['ror', 'search?query=021nxhr62'],
    ['ror', 'registry#021nxhr62'],
    ['ror', '021nxhr62x?lang=en'],
    ['ror', ''],
    ['orcid', 'my-orcid?orcid=0000-0002-1825-0097'],
    ['orcid', '0000-0002-1825-0097/print?lang=en'],
  ])('keeps a %s.org path that is not the ID whole: %s', (scheme, path) => {
    expect(readIdentifierUrl(`http://${scheme}.org/${path}`)).toEqual({
      scheme,
      id: path,
      url: `https://${scheme}.org/${path}`,
    });
  });

  it.each([
    // bare identifiers and names
    '10.1038/nature12373',
    'doi:10.1038/nature12373',
    '0000-0002-1825-0097',
    '021nxhr62',
    '21491125',
    'doi.org',
    'ror.org is a registry',
    '',
    // look-alike hosts, left and right
    'https://doi.org.example/10.1038/nature12373',
    'https://notdoi.org/10.1038/nature12373',
    'https://dx.doi.org.example/10.1038/nature12373',
    'https://xdx.doi.org/10.1038/nature12373',
    'https://dx.ror.org/021nxhr62',
    'https://notror.org/021nxhr62',
    'https://ror.org.example/021nxhr62',
    'https://orcid.org@example.com/0000-0002-1825-0097',
    'https://doi.org:8443/10.1038/nature12373',
    'https://doixorg/10.1038/nature12373',
    'https://example.com/doi.org/10.1038/nature12373',
    'https://example.com/?u=https://ror.org/021nxhr62',
    'https://www.www.ror.org/021nxhr62',
    'ftp://doi.org/10.1038/nature12373',
    '//doi.org/10.1038/nature12373',
    'https://pubmed.ncbi.nlm.nih.gov.example/21491125',
    'https://notpubmed.ncbi.nlm.nih.gov/21491125',
    'https://ncbi.nlm.nih.gov.example/pubmed/21491125',
    'https://pmc.ncbi.nlm.nih.gov.example/articles/PMC3084216/',
    // pages that name no one article
    'https://pubmed.ncbi.nlm.nih.gov/advanced',
    'https://pubmed.ncbi.nlm.nih.gov/?term=21491125',
    'https://www.ncbi.nlm.nih.gov/pubmed/?term=21491125',
    'https://www.ncbi.nlm.nih.gov/pubmed',
    'https://www.ncbi.nlm.nih.gov/gene/21491125',
    'https://pubmed.ncbi.nlm.nih.gov/21491125/similar/',
    'https://pubmed.ncbi.nlm.nih.gov/21491125x',
    'https://pmc.ncbi.nlm.nih.gov/about/copyright/',
    'https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/figure/F1/',
    'https://pmc.ncbi.nlm.nih.gov/articles/PMC/',
  ])('leaves %j unread', (value) => {
    expect(readIdentifierUrl(value)).toBeUndefined();
  });
});

describe('isBareRor (gh #185)', () => {
  it.each(['021nxhr62', '00f54p054', '00F54P054', '005781934', '059636586'])(
    'reads %s as a ROR',
    (value) => {
      expect(isBareRor(value)).toBe(true);
    },
  );

  it.each([
    '',
    '21491125',
    '121nxhr62',
    // `i`, `l`, `o`, and `u` are left out of the base32 a ROR is written in
    '02inxhr62',
    '02lnxhr62',
    '02onxhr62',
    '02unxhr62',
    '021nxhr6',
    '021nxhr6x',
    '021nxhr622',
    '021nxhr62/',
    '021nxhr62?lang=en',
    '021nxhr62\n',
    ' 021nxhr62',
    '021nxhr6２',
    'ror:021nxhr62',
    'https://ror.org/021nxhr62',
  ])('does not read %j as one', (value) => {
    expect(isBareRor(value)).toBe(false);
  });
});

describe('readWikidataId (gh #178)', () => {
  it.each([
    'Q390551',
    'q390551',
    // the four spellings OpenAlex stores on funders and publishers
    'https://www.wikidata.org/entity/Q390551',
    'https://www.wikidata.org/wiki/Q390551',
    'https://wikidata.org/entity/Q390551',
    'wikidata.org/wiki/Q390551',
    // and the others one is written in
    'http://www.wikidata.org/entity/Q390551',
    'https://m.wikidata.org/wiki/Q390551',
    'www.wikidata.org/wiki/q390551',
    'HTTPS://WWW.WIKIDATA.ORG/WIKI/Q390551',
    'https://www.wikidata.org/wiki/Q390551/',
    'https://www.wikidata.org/wiki/Q390551#P31',
    'https://www.wikidata.org/wiki/Q390551?uselang=de',
    'https://www.wikidata.org/wiki/Q390551/?uselang=de#P31',
    // the "Wikidata item" link in a Wikipedia sidebar
    'https://www.wikidata.org/wiki/Special:EntityPage/Q390551#sitelinks-wikipedia',
  ])('reads %s', (value) => {
    expect(readWikidataId(value)).toBe('Q390551');
  });

  it.each([
    '',
    'Q',
    'P31',
    'Q390551x',
    'Q390551 Q42',
    'National Science Foundation',
    'https://www.wikidata.org/wiki/Property:P31',
    'https://www.wikidata.org/wiki/Special:EntityData/Q390551.json',
    'https://www.wikidata.org/entity/Special:EntityPage/Q390551',
    'https://www.wikidata.org/wiki/Special:EntityPage/Property:P31',
    'https://www.wikidata.org/wiki/Q390551.json',
    'https://www.wikidata.org/w/index.php?title=Q390551',
    'https://www.wikidata.org/Q390551',
    'https://en.wikipedia.org/wiki/Q390551',
    'https://www.wikidata.org.example/wiki/Q390551',
    'https://notwikidata.org/wiki/Q390551',
    'https://wikidata.org@example.com/wiki/Q390551',
    'https://www.wikidata.org:8443/wiki/Q390551',
    'https://example.com/?u=https://www.wikidata.org/wiki/Q390551',
    'ftp://www.wikidata.org/wiki/Q390551',
  ])('leaves %j unread', (value) => {
    expect(readWikidataId(value)).toBeUndefined();
  });
});
