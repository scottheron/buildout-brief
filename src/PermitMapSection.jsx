import { Component, Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import weeklyMap from './data/weeklyMap.json';
import { FILTERS } from './mapFilters.js';

const PermitMap = lazy(() => import('./PermitMap.jsx'));

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function formatDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return iso || '';
  return MONTHS[Number(m[2]) - 1] + ' ' + Number(m[3]) + ', ' + m[1];
}

class MapErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) return this.props.fallback;
    return this.props.children;
  }
}

function MapPlaceholder({ children }) {
  return (
    <div className="permit-map-canvas permit-map-placeholder" role="status">
      <span className="mono">{children || 'Loading map…'}</span>
    </div>
  );
}

// Accessible equivalent of the map pins: a real list that follows the active filter.
function PermitList({ features, filterLabel, total, onShow, canShow, open, onToggle, id }) {
  return (
    <details className="permit-list" open={open} onToggle={(e) => onToggle(e.currentTarget.open)} data-testid="permit-list">
      <summary id="permit-list-summary" className="permit-list-summary">
        View as list ({features.length}{features.length !== total ? ' of ' + total : ''})
        {filterLabel && filterLabel !== 'All' ? ' · ' + filterLabel : ''}
      </summary>
      <div className="permit-list-scroll" id={id}>
        <table className="permit-list-table">
          <caption className="sr-only">Mapped permits for the selected filter. Pin locations are approximate.</caption>
          <thead>
            <tr>
              <th scope="col">Area &amp; ZIP</th>
              <th scope="col">Scope</th>
              <th scope="col">Size</th>
              <th scope="col">Valuation</th>
              <th scope="col">Issued</th>
              <th scope="col"><span className="sr-only">Show on map</span></th>
            </tr>
          </thead>
          <tbody>
            {features.map((f) => {
              const p = f.properties;
              return (
                <tr key={p.id} data-permit-id={p.id}>
                  <td><span className="addr">{p.area}</span> <span className="zip mono">({p.zip})</span></td>
                  <td>{p.scope}</td>
                  <td className="mono nowrap">{p.sqft ? Number(p.sqft).toLocaleString('en-US') + ' sq ft' : 'Not listed'}</td>
                  <td className={'mono nowrap' + (p.valueRange !== 'Not listed' ? ' val' : '')}>{p.valueRange}</td>
                  <td className="mono nowrap"><time dateTime={p.issueDate}>{formatDate(p.issueDate)}</time></td>
                  <td className="nowrap">
                    <button
                      type="button"
                      className="permit-list-show"
                      onClick={(e) => onShow(p.id, e.currentTarget)}
                      disabled={!canShow}
                      aria-label={'Show on map: ' + p.area + ' (' + p.zip + '), ' + p.scope}
                    >
                      Show on map
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export default function PermitMapSection() {
  const meta = weeklyMap.meta;
  const features = weeklyMap.features;
  const [filter, setFilter] = useState('all');
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const holderRef = useRef(null);
  const apiRef = useRef(null);

  const counts = useMemo(() => {
    const out = {};
    for (const f of FILTERS) out[f.key] = features.filter((ft) => f.test(ft.properties)).length;
    return out;
  }, [features]);
  const pills = FILTERS.filter((f) => counts[f.key] > 0);
  const active = FILTERS.find((f) => f.key === filter) || FILTERS[0];
  const listed = useMemo(() => features.filter((ft) => active.test(ft.properties)), [features, active]);
  const unmapped = meta.permitCount - meta.mappedCount;

  // Only download the map library when the section is close to the viewport.
  useEffect(() => {
    const node = holderRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') { setVisible(true); return undefined; }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setVisible(true); io.disconnect(); }
    }, { rootMargin: '400px 0px' });
    io.observe(node);
    return () => io.disconnect();
  }, []);

  // When the map fails, open the list so the data is still visible.
  useEffect(() => {
    if (failed) setListOpen(true);
  }, [failed]);

  const showOnMap = (id, trigger) => {
    const api = apiRef.current;
    if (!api || !api.isReady()) return;
    const canvas = holderRef.current && holderRef.current.querySelector('.permit-map-canvas');
    if (canvas) canvas.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    api.openPin(id, trigger);
  };

  const fallbackMessage = 'The map couldn\'t load. The ' + meta.mappedCount + ' mapped permits from the ' + meta.weekLabel + ' issue are listed below.';
  const fallback = <MapPlaceholder>{fallbackMessage}</MapPlaceholder>;

  return (
    <section className="section section-map" id="map" aria-labelledby="map-heading">
      <div className="container">
        <div className="section-head">
          <p className="kicker">Weekly Permit Map</p>
          <h2 id="map-heading">This Week's Austin Commercial <span className="nowrap">Build&#8209;Outs</span>, Mapped</h2>
          <p className="section-sub">
            {unmapped > 0 ? 'Qualifying commercial permits' : 'Every qualifying commercial permit'} from the latest weekly issue, plotted by area. Pins are shifted
            0.1–0.2 miles from the actual site; exact addresses and GC contacts are in the paid edition.
          </p>
        </div>

        <div className="map-card" data-testid="permit-map">
          <div className="table-card-head map-stats" data-testid="map-stats">
            <div className="table-title map-stats-line">
              <span className="live-pill"><span className="dot" aria-hidden="true" />Latest Issue</span>
              <span className="nowrap">{meta.weekLabel} ·</span>
              <span className="table-meta mono nowrap" data-testid="map-stats-meta">
                {meta.permitCount} permits · {meta.totalSqft.toLocaleString('en-US')} sq ft
              </span>
            </div>
          </div>

          <div className="map-toolbar">
            <div className="map-filters" role="group" aria-label="Filter permits on the map">
              {pills.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  className={'map-filter' + (filter === f.key ? ' is-active' : '')}
                  aria-pressed={filter === f.key}
                  onClick={() => setFilter(f.key)}
                  data-filter={f.key}
                >
                  {f.label} <span className="map-filter-count mono">({counts[f.key]})</span>
                </button>
              ))}
            </div>
            <p className="map-visible mono" aria-live="polite" data-testid="map-visible-count">
              Showing {counts[active.key]} of {features.length} mapped pins
            </p>
          </div>

          <div ref={holderRef} className="permit-map-holder">
            {failed ? fallback : visible ? (
              <MapErrorBoundary fallback={fallback}>
                <Suspense fallback={<MapPlaceholder />}>
                  <PermitMap
                    data={weeklyMap}
                    filter={filter}
                    apiRef={apiRef}
                    onReady={() => setReady(true)}
                    onError={() => setFailed(true)}
                  />
                </Suspense>
              </MapErrorBoundary>
            ) : (
              <MapPlaceholder />
            )}
          </div>

          <PermitList
            features={listed}
            filterLabel={active.label}
            total={features.length}
            onShow={showOnMap}
            canShow={ready && !failed}
            open={listOpen}
            onToggle={setListOpen}
            id="permit-list-panel"
          />

          <div className="map-legend">
            <span className="map-legend-item"><span className="map-legend-dot" aria-hidden="true" />Commercial permit</span>
            <span className="map-legend-item"><span className="map-legend-dot is-big" aria-hidden="true" />$1M+ valuation</span>
            <span className="map-legend-note">
              {meta.mappedCount < meta.permitCount
                ? meta.mappedCount + ' of ' + meta.permitCount + ' permits are mapped; no coordinates could be found for the other ' + unmapped + ' (not in the City data, and the address could not be geocoded).'
                : 'All ' + meta.permitCount + ' permits are mapped.'}
              {' '}Filter counts cover mapped pins.
              {unmapped > 0 ? ' Unmapped permits are included in the full issue.' : ''}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
