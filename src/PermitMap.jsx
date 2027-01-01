import { useEffect, useRef } from 'react';
import { Map as MapLibreMap, NavigationControl, Popup, LngLatBounds, setWorkerUrl } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// MapLibre 6 loads its worker from a separate file next to its module, which a
// bundled build doesn't emit. Bundle the worker ourselves and point MapLibre at it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { STRIPE_PAYMENT_LINK } from './config.js';
import { FILTERS } from './mapFilters.js';

setWorkerUrl(workerUrl);

const STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
const SOURCE_ID = 'weekly-permits';
const PIN_LAYER = 'permit-pins';
const PIN_HIT_LAYER = 'permit-pins-hit';
// Site valuation green (--emerald-600 #047857); $1M+ jobs are bigger and use the brighter --emerald #10B981.
const PIN_GREEN = '#047857';
const PIN_GREEN_BRIGHT = '#10B981';

// Keep the popup fully on screen on narrow phones: if it spills past a viewport
// edge, nudge the popup (not the map) back inside with a CSS offset.
function keepPopupOnScreen(popup) {
  const node = popup.getElement();
  if (!node) return;
  node.style.translate = '0px 0px';
  const rect = node.getBoundingClientRect();
  const pad = 8;
  const vw = document.documentElement.clientWidth;
  let dx = 0;
  if (rect.right > vw - pad) dx = vw - pad - rect.right;
  if (rect.left + dx < pad) dx = pad - rect.left;
  if (dx) node.style.translate = Math.round(dx) + 'px 0px';
}

function formatDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return iso || '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return months[Number(m[2]) - 1] + ' ' + Number(m[3]) + ', ' + m[1];
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// Popup built from DOM nodes with textContent, so permit text is never parsed as HTML.
function buildPopup(props, permitCount) {
  const root = el('div', 'map-popup');
  const head = el('p', 'map-popup-area');
  head.append(el('span', 'map-popup-area-name', props.area || 'Austin area'));
  if (props.zip) head.append(el('span', 'map-popup-zip mono', ' (' + props.zip + ')'));
  root.append(head);
  if (props.scope) root.append(el('p', 'map-popup-scope', props.scope));

  const dl = el('dl', 'map-popup-facts');
  const fact = (label, value, cls) => {
    dl.append(el('dt', null, label));
    dl.append(el('dd', cls, value));
  };
  fact('Size', props.sqft ? Number(props.sqft).toLocaleString('en-US') + ' sq ft' : 'Not listed', 'mono');
  fact('Valuation', props.valueRange || 'Not listed', 'mono map-popup-value');
  fact('Issued', formatDate(props.issueDate), 'mono');
  root.append(dl);

  const locked = el('p', 'map-popup-locked', 'Exact address & GC contact: ');
  locked.append(el('span', 'map-popup-lock-value', '🔒 paid edition'));
  root.append(locked);

  const cta = el('a', 'btn btn-emerald map-popup-cta', 'Unlock all ' + permitCount + ' leads — $49/mo');
  cta.href = STRIPE_PAYMENT_LINK;
  cta.target = '_blank';
  cta.rel = 'noopener noreferrer';
  root.append(cta);
  return root;
}

export default function PermitMap({ data, filter, onReady, onError }) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const popupRef = useRef(null);
  const loadedRef = useRef(false);
  const filterRef = useRef(filter);
  filterRef.current = filter;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    let map;
    try {
      map = new MapLibreMap({
        container,
        style: STYLE_URL,
        center: [-97.74, 30.29],
        zoom: 10,
        scrollZoom: false,
        cooperativeGestures: true,
        attributionControl: { compact: true },
      });
    } catch (err) {
      if (onError) onError(err);
      return undefined;
    }
    mapRef.current = map;
    map.addControl(new NavigationControl({ showCompass: false }), 'top-right');

    const features = data.features || [];
    const bounds = new LngLatBounds();
    features.forEach((f) => bounds.extend(f.geometry.coordinates));

    const fit = () => {
      if (features.length === 0) return;
      const narrow = container.clientWidth < 520;
      map.fitBounds(bounds, { padding: narrow ? 36 : 56, maxZoom: 12.5, duration: 0 });
    };
    fit();

    map.on('error', (e) => {
      // Tile/style errors shouldn't crash the page; report for diagnostics.
      if (e && e.error && typeof console !== 'undefined') console.warn('Permit map:', e.error.message || e.error);
    });

    map.on('load', () => {
      map.addSource(SOURCE_ID, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features },
        promoteId: 'id',
      });
      // Invisible larger circle widens the tap target on touch screens.
      map.addLayer({
        id: PIN_HIT_LAYER,
        type: 'circle',
        source: SOURCE_ID,
        paint: { 'circle-radius': 16, 'circle-color': '#000', 'circle-opacity': 0 },
      });
      map.addLayer({
        id: PIN_LAYER,
        type: 'circle',
        source: SOURCE_ID,
        paint: {
          'circle-radius': ['case', ['==', ['get', 'valueRange'], '$1M+'], 11, 7],
          'circle-color': ['case', ['==', ['get', 'valueRange'], '$1M+'], PIN_GREEN_BRIGHT, PIN_GREEN],
          'circle-opacity': 0.92,
          'circle-stroke-width': ['case', ['==', ['get', 'valueRange'], '$1M+'], 3, 2],
          'circle-stroke-color': '#FFFFFF',
        },
      });
      const current = FILTERS.find((f) => f.key === filterRef.current);
      if (current && current.expr) {
        map.setFilter(PIN_LAYER, current.expr);
        map.setFilter(PIN_HIT_LAYER, current.expr);
      }
      loadedRef.current = true;

      const openPopup = (e) => {
        const feature = e.features && e.features[0];
        if (!feature) return;
        if (popupRef.current) popupRef.current.remove();
        const popup = new Popup({ closeButton: true, maxWidth: '300px', offset: 12, className: 'permit-popup' })
          .setLngLat(feature.geometry.coordinates.slice())
          .setDOMContent(buildPopup(feature.properties, data.meta.permitCount))
          .addTo(map);
        keepPopupOnScreen(popup);
        popupRef.current = popup;
      };
      map.on('click', PIN_HIT_LAYER, openPopup);
      map.on('mouseenter', PIN_HIT_LAYER, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', PIN_HIT_LAYER, () => { map.getCanvas().style.cursor = ''; });

      if (typeof window !== 'undefined') window.__permitMap = map;
      if (onReady) onReady(map);
    });

    const canvas = map.getCanvas();
    canvas.setAttribute('aria-label', 'Map of Austin commercial permits for ' + data.meta.weekLabel + '. Pin locations are approximate.');

    let resizeTimer;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { map.resize(); fit(); }, 120);
    }) : null;
    if (ro) ro.observe(container);

    return () => {
      clearTimeout(resizeTimer);
      if (ro) ro.disconnect();
      if (popupRef.current) { popupRef.current.remove(); popupRef.current = null; }
      if (typeof window !== 'undefined' && window.__permitMap === map) delete window.__permitMap;
      map.remove();
      mapRef.current = null;
      loadedRef.current = false;
    };
    // The map is created once per dataset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    const current = FILTERS.find((f) => f.key === filter) || FILTERS[0];
    map.setFilter(PIN_LAYER, current.expr);
    map.setFilter(PIN_HIT_LAYER, current.expr);
    if (popupRef.current) { popupRef.current.remove(); popupRef.current = null; }
  }, [filter]);

  return <div ref={containerRef} className="permit-map-canvas" data-testid="permit-map-canvas" />;
}
