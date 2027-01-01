// Filter pills for the homepage permit map. Kept apart from PermitMap.jsx so the
// section can compute pill counts without loading the MapLibre bundle.
//
// Category rules (applied by scripts/build_weekly_map.py, stored as
// properties.categories on each feature):
//   retail: scope mentions restaurant, retail, store, shop, cafe, bar, kitchen, mercantile, etc.
//   office: scope mentions office, suite, industrial, manufacturing, warehouse, lab, etc.
// Large jobs: valuation $1M+ OR more than 10,000 sq ft.
// $500K+: valuation $500K or more.
export const LARGE_SQFT = 10000;

export function isLargeJob(p) {
  return p.valueRange === '$1M+' || (p.sqft || 0) > LARGE_SQFT;
}

export function is500kPlus(p) {
  return p.valueRange === '$1M+' || p.valueRange === '$500K–$1M';
}

export const FILTERS = [
  { key: 'all', label: 'All', test: () => true, expr: null },
  { key: 'retail', label: 'Retail & Restaurants', test: (p) => (p.categories || []).includes('retail'), expr: ['in', 'retail', ['get', 'categories']] },
  { key: 'office', label: 'Office & Industrial', test: (p) => (p.categories || []).includes('office'), expr: ['in', 'office', ['get', 'categories']] },
  {
    key: 'large',
    label: 'Large jobs',
    test: isLargeJob,
    expr: ['any', ['==', ['get', 'valueRange'], '$1M+'], ['>', ['coalesce', ['get', 'sqft'], 0], LARGE_SQFT]],
  },
  {
    key: 'value500k',
    label: '$500K+',
    test: is500kPlus,
    expr: ['in', ['get', 'valueRange'], ['literal', ['$1M+', '$500K–$1M']]],
  },
];

// Shared display order: largest square footage first, blanks last. Stable for ties.
function sqftOf(feature) {
  const raw = feature.properties && feature.properties.sqft;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function compareBySqft(a, b) {
  const x = sqftOf(a);
  const y = sqftOf(b);
  if (x === null && y === null) return 0;
  if (x === null) return 1;
  if (y === null) return -1;
  return y - x;
}

export function sortBySqft(features) {
  return (features || []).slice().sort(compareBySqft);
}
