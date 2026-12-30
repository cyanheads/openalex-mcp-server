/**
 * @fileoverview The reference list of W2741809807 as `/works/W2741809807/references` answers it
 * (live, 2026-12-29): 52 printed lines, 10 of them matched to no work.
 * @module tests/helpers/reference-list
 */

/** Each line as `[work ID, DOI, text]`, the ID and DOI without their URL prefixes. */
const LINES: readonly (readonly [string | null, string | null, string | null])[] = [
  [
    null,
    null,
    'Anderson. 2017. When the wolf finally arrives: big deal cancelations in North American Libraries',
  ],
  [
    null,
    null,
    'Anderson. 2017. The forbidden forecast: thinking about open access and library subscriptions',
  ],
  [
    'W3012252063',
    null,
    'Antelman. 2017. Leveraging the growth of open access in library collection decision making',
  ],
  [
    'W6892301120',
    null,
    'Archambault. 2013. Proportion of open access peer-reviewed papers at the European and world levels–2004–2011',
  ],
  [
    'W2299516731',
    null,
    'Archambault. 2014. Proportion of open access papers published in peer-reviewed journals at the European and world levels–1996–2013',
  ],
  [
    'W2511663072',
    null,
    'Archambault. 2016. Research impact of paywalled versus open access papers',
  ],
  [null, null, 'Berg. 2010. Measuring the scientific output and impact of NIGMS grants'],
  ['W2520991028', '10.1016/j.joi.2016.08.002', null],
  ['W2306268324', '10.1002/leap.1021', null],
  ['W2587705861', '10.1002/leap.1096', null],
  ['W1560783210', '10.1002/asi.22963', null],
  ['W2140880926', '10.1371/journal.pone.0011273', null],
  ['W2343014812', '10.1126/science.352.6285.508', null],
  ['W2563251083', '10.1007/s11192-016-2225-6', null],
  [
    'W2762597540',
    null,
    'Chawla. 2017. Publishers take ResearchGate to court, alleging massive copyright infringement',
  ],
  ['W2020807482', '10.1080/19322909.2013.795426', null],
  ['W2345375849', '10.1080/00987913.2016.1182672', null],
  ['W2089123513', '10.1016/j.joi.2007.04.001', null],
  [null, null, 'Creative Commons. 2018. Attribution 4.0 International (CC BY 4.0)'],
  ['W2160597895', '10.1096/fj.11-183988', null],
  ['W2003844967', '10.3163/1536-5050.99.3.008', null],
  ['W6887727194', null, 'Fortney. 2015. A social networking site is not an open access repository'],
  ['W2048185449', '10.1371/journal.pone.0013636', null],
  [
    'W1944943415',
    null,
    'Gargouri. 2012. Green and gold open access percentages and growth, by discipline',
  ],
  ['W2231201268', '10.1016/j.joi.2015.11.008', null],
  ['W2953072907', '10.12688/f1000research.11366.1', null],
  [
    'W1931854307',
    null,
    'Hajjem. 2006. Ten-year cross-disciplinary comparison of the growth of open access and how it increases research citation impact',
  ],
  ['W1989318653', '10.1080/00987913.2008.10765150', null],
  ['W2785823074', '10.7287/peerj.preprints.3100v1', null],
  ['W2588027260', '10.1007/s11192-017-2291-4', null],
  ['W2115339903', '10.1186/1741-7015-10-124', null],
  ['W2029057325', '10.1002/asi.22856', null],
  ['W2016860460', '10.1371/journal.pone.0020961', null],
  ['W2031754690', '10.3163/1536-5050.97.1.002', null],
  ['W3121567788', '10.1111/ecin.12064', null],
  ['W2463568293', '10.7554/eLife.16800', null],
  ['W1767272795', '10.1007/s11192-015-1765-5', null],
  ['W2511661767', '10.1371/journal.pone.0159614', null],
  ['W1957687230', '10.47678/cjhe.v39i3.479', null],
  [null, null, 'PLOS. 2018. Reviewer guidelines: criteria for publication'],
  ['W2566143661', '10.1038/nature.2016.21223', null],
  [
    'W2753353163',
    null,
    'Smith. Knowledge sharing in global health research; the impact, uptake and cost of open access to scholarly literature',
  ],
  [
    null,
    null,
    'SPARC Europe. 2015. The open access citation advantage: list of studies until 2015',
  ],
  [null, null, 'Suber. 2008. Gratis and libre open access'],
  ['W4298108315', '10.14293/S2199-1006.1.SOR-EDU.CLPDPZB.v1', null],
  ['W2322381034', '10.12688/f1000research.8460.3', null],
  [null, null, 'Universitat Konstanz. 2014. Teurer als die Wissenschaft erlaubt'],
  [
    null,
    null,
    'Université de Montréal. 2017. UdeM Libraries cancel Big Deal subscription to 2231 periodical titles published by Taylor & Francis Group',
  ],
  ['W6948399261', '10.5062/F4Q81B0W', null],
  ['W2078310052', '10.1241/johokanri.41.678', null],
  ['W1724212071', null, 'Willinsky. 2003. The nine flavours of open access scholarly publishing'],
  [
    null,
    null,
    'Willinsky. 2009. The access principle: the case for open access to research and scholarship',
  ],
];

export const UNMATCHED_POSITIONS = [1, 2, 7, 19, 40, 43, 44, 47, 48, 52];

/** The answer's body. */
export const REFERENCE_LIST = {
  references: LINES.map(([workId, doi, text]) => ({
    raw_reference_string: text,
    raw_doi: doi === null ? null : `https://doi.org/${doi}`,
    work_id: workId === null ? null : `https://openalex.org/${workId}`,
  })),
};
