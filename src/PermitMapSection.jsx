import { Component, Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import weeklyMap from './data/weeklyMap.json';
import { FILTERS } from './mapFilters.js';

const PermitMap = lazy(() => import('./PermitMap.jsx'));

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

export default function PermitMapSection() {
  const meta = weeklyMap.meta;
  const features = weeklyMap.features;
  const [filter, setFilter] = useState('all');
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  const holderRef = useRef(null);

  const counts = useMemo(() => {
    const out = {};
    for (const f of FILTERS) out[f.key] = features.filter((ft) => f.test(ft.properties)).length;
    return out;
  }, [features]);
  const pills = FILTERS.filter((f) => counts[f.key] > 0);
  const active = FILTERS.find((f) => f.key === filter) || FILTERS[0];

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

  const fallback = <MapPlaceholder>The map couldn't load. The weekly permit list is in the sample below.</MapPlaceholder>;

  return (
    <section className="section section-map" id="map" aria-labelledby="map-heading">
      <div className="container">
        <div className="section-head">
          <p className="kicker">Weekly Permit Map</p>
          <h2 id="map-heading">This Week's Austin Commercial Build-Outs, Mapped</h2>
          <p className="section-sub">
            Every qualifying commercial permit from the latest weekly issue, plotted by area. Pins are shifted
            0.1–0.2 miles from the actual site; exact addresses and GC contacts are in the paid edition.
          </p>
        </div>

        <div className="map-card" data-testid="permit-map">
          <div className="table-card-head map-stats" data-testid="map-stats">
            <div className="table-title">
              <span className="live-pill"><span className="dot" aria-hidden="true" />Latest Issue</span>
              <span>{meta.weekLabel}</span>
            </div>
            <span className="table-meta mono" data-testid="map-stats-meta">
              {meta.permitCount} permits · {meta.totalSqft.toLocaleString('en-US')} sq ft
            </span>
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
                  <PermitMap data={weeklyMap} filter={filter} onError={() => setFailed(true)} />
                </Suspense>
              </MapErrorBoundary>
            ) : (
              <MapPlaceholder />
            )}
          </div>

          <div className="map-legend">
            <span className="map-legend-item"><span className="map-legend-dot" aria-hidden="true" />Commercial permit</span>
            <span className="map-legend-item"><span className="map-legend-dot is-big" aria-hidden="true" />$1M+ valuation</span>
            <span className="map-legend-note">
              {meta.mappedCount < meta.permitCount
                ? meta.mappedCount + ' of ' + meta.permitCount + ' permits are mapped; the City has not published coordinates for the other ' + (meta.permitCount - meta.mappedCount) + '.'
                : 'All ' + meta.permitCount + ' permits are mapped.'}
              {' '}Filter counts cover mapped pins.
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
