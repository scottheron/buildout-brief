import { useEffect, useRef } from 'react';
import { Map as MapLibreMap, NavigationControl, LngLatBounds, setWorkerUrl } from 'maplibre-gl';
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
// Site valuation green (--emerald-600 #047857); $1M+ jobs are bigger and use the brighter --emerald #10B981.
const PIN_GREEN = '#047857';
const PIN_GREEN_BRIGHT = '#10B981';
// Click tolerance around the pointer, in px. Among pins within reach, the one
// closest to the pointer wins, so neighbouring pins don't steal the click.
const HIT_RADIUS_MOUSE = 10;
const HIT_RADIUS_TOUCH = 18;
const LOAD_TIMEOUT_MS = 8000;

export function formatDate(iso) {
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
  const head = el('h3', 'map-popup-area');
  head.id = 'map-popup-title-' + props.id;
  head.tabIndex = -1;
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

export default function PermitMap({ data, filter, apiRef, onReady, onError }) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const loadedRef = useRef(false);
  const filterRef = useRef(filter);
  const openPinRef = useRef(null);
  filterRef.current = filter;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    let map;
    let disposed = false;
    let failed = false;
    const fail = (reason) => {
      if (disposed || failed || loadedRef.current) return;
      failed = true;
      if (onError) onError(reason);
    };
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

    // Keep the compact attribution collapsed so it never covers pins on phones.
    const collapseAttribution = () => {
      const attrib = container.querySelector('.maplibregl-ctrl-attrib');
      if (!attrib) return;
      attrib.classList.remove('maplibregl-compact-show');
      attrib.removeAttribute('open');
      const summary = attrib.querySelector('summary');
      if (summary && !summary.getAttribute('aria-label')) summary.setAttribute('aria-label', 'Map attribution');
    };
    collapseAttribution();

    const features = data.features || [];
    const byId = new Map(features.map((f) => [f.properties.id, f]));
    const bounds = new LngLatBounds();
    features.forEach((f) => bounds.extend(f.geometry.coordinates));

    const fit = () => {
      if (features.length === 0) return;
      const narrow = container.clientWidth < 520;
      const side = narrow ? 36 : 56;
      // Extra bottom padding keeps the southernmost pins clear of the attribution control.
      map.fitBounds(bounds, { padding: { top: side, left: side, right: side, bottom: side + 28 }, maxZoom: 12.5, duration: 0 });
    };
    fit();

    // ---- Popup (a plain element inside the map box, so it is always fully visible) ----
    const popup = el('div', 'permit-popup-panel');
    popup.hidden = true;
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-modal', 'false');
    container.appendChild(popup);
    let popupPinId = null;
    let popupTrigger = null;

    const visibleFeatures = () => {
      if (!loadedRef.current) return [];
      const seen = new Set();
      return map.queryRenderedFeatures({ layers: [PIN_LAYER] }).filter((f) => {
        const id = f.properties.id;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    };

    const positionPopup = () => {
      if (popup.hidden || !popupPinId) return;
      const feature = byId.get(popupPinId);
      if (!feature) return;
      const W = container.clientWidth;
      const H = container.clientHeight;
      const margin = 8;
      popup.style.maxWidth = Math.max(160, W - margin * 2) + 'px';
      popup.style.maxHeight = Math.max(120, H - margin * 2) + 'px';
      const pw = popup.offsetWidth;
      const ph = popup.offsetHeight;
      const pt = map.project(feature.geometry.coordinates);
      const clampX = (x) => Math.min(Math.max(x, margin), Math.max(margin, W - pw - margin));
      const clampY = (y) => Math.min(Math.max(y, margin), Math.max(margin, H - ph - margin));
      const gap = 14;
      let left;
      let top;
      if (pt.y - gap - ph >= margin) {
        // above the pin
        left = pt.x - pw / 2;
        top = pt.y - gap - ph;
      } else if (pt.y + gap + ph <= H - margin) {
        // below the pin
        left = pt.x - pw / 2;
        top = pt.y + gap;
      } else if (pt.x + gap + pw <= W - margin) {
        // right of the pin
        left = pt.x + gap;
        top = pt.y - ph / 2;
      } else if (pt.x - gap - pw >= margin) {
        // left of the pin
        left = pt.x - gap - pw;
        top = pt.y - ph / 2;
      } else {
        // Map too small to avoid the pin: pin to the top or bottom edge farther from it.
        left = pt.x - pw / 2;
        top = pt.y > H / 2 ? margin : H - ph - margin;
      }
      popup.style.left = Math.round(clampX(left)) + 'px';
      popup.style.top = Math.round(clampY(top)) + 'px';
    };

    const closePopup = (restoreFocus) => {
      if (popup.hidden) return;
      popup.hidden = true;
      popup.replaceChildren();
      popupPinId = null;
      const trigger = popupTrigger;
      popupTrigger = null;
      if (restoreFocus) {
        const target = trigger && document.contains(trigger) ? trigger : map.getCanvas();
        try { target.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    };

    const openPin = (id, trigger, { fly = false } = {}) => {
      const feature = byId.get(id);
      if (!feature || !loadedRef.current) return;
      popupTrigger = trigger || null;
      popupPinId = id;
      popup.replaceChildren();
      const close = el('button', 'permit-popup-close', '×');
      close.type = 'button';
      close.setAttribute('aria-label', 'Close permit details');
      close.addEventListener('click', () => closePopup(true));
      const content = buildPopup(feature.properties, data.meta.permitCount);
      popup.append(close, content);
      popup.setAttribute('aria-labelledby', content.querySelector('.map-popup-area').id);
      popup.hidden = false;
      const coords = feature.geometry.coordinates;
      if (fly) {
        const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        map.easeTo({ center: coords, duration: reduced ? 0 : 500 });
      }
      positionPopup();
      const heading = popup.querySelector('.map-popup-area');
      if (heading) heading.focus({ preventScroll: true });
      // Make sure the popup is on screen on short phones.
      const rect = popup.getBoundingClientRect();
      if (rect.top < 72 || rect.bottom > window.innerHeight - 8) {
        popup.scrollIntoView({ block: 'nearest', behavior: 'auto' });
        positionPopup();
      }
    };
    openPinRef.current = openPin;

    const onPopupKey = (e) => {
      if (e.key === 'Escape' && !popup.hidden) {
        e.stopPropagation();
        closePopup(true);
      }
    };
    popup.addEventListener('keydown', onPopupKey);
    const onDocKey = (e) => {
      if (e.key === 'Escape' && !popup.hidden) closePopup(true);
    };
    document.addEventListener('keydown', onDocKey);

    map.on('move', positionPopup);
    map.on('resize', positionPopup);

    // If the style never loads (style host down), show the fallback.
    const loadTimer = setTimeout(() => fail('timeout'), LOAD_TIMEOUT_MS);

    map.on('error', (e) => {
      const msg = (e && e.error && (e.error.message || String(e.error))) || '';
      if (typeof console !== 'undefined') console.warn('Permit map:', msg);
      // Style failed to load: no pins can be drawn.
      if (!loadedRef.current && (!map.getStyle || !map.isStyleLoaded()) && /style|Failed to fetch|AJAXError|40\d|50\d/i.test(msg)) {
        // Give the style a moment; the timeout is the backstop, but fail fast on a clear style error.
        if (/style/i.test(msg) || !e.sourceId) fail(msg);
      }
    });

    map.on('load', () => {
      if (disposed) return;
      clearTimeout(loadTimer);
      collapseAttribution();
      map.addSource(SOURCE_ID, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features },
        promoteId: 'id',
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
      if (current && current.expr) map.setFilter(PIN_LAYER, current.expr);
      loadedRef.current = true;

      const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      map.on('click', (e) => {
        const reach = coarse || (e.originalEvent && e.originalEvent.pointerType === 'touch') ? HIT_RADIUS_TOUCH : HIT_RADIUS_MOUSE;
        const candidates = visibleFeatures();
        let best = null;
        let bestDist = Infinity;
        for (const f of candidates) {
          const p = map.project(f.geometry.coordinates);
          const d = Math.hypot(p.x - e.point.x, p.y - e.point.y);
          if (d <= reach && d < bestDist) { best = f; bestDist = d; }
        }
        if (!best) {
          // Click on empty map closes an open popup.
          closePopup(false);
          return;
        }
        openPin(best.properties.id, map.getCanvas());
      });
      map.on('mousemove', (e) => {
        const reach = HIT_RADIUS_MOUSE;
        const near = visibleFeatures().some((f) => {
          const p = map.project(f.geometry.coordinates);
          return Math.hypot(p.x - e.point.x, p.y - e.point.y) <= reach + 2;
        });
        map.getCanvas().style.cursor = near ? 'pointer' : '';
      });

      // Keyboard: Enter/Space opens the pin nearest the map centre; arrows cycle pins.
      let kbIndex = -1;
      const canvas = map.getCanvas();
      canvas.addEventListener('keydown', (e) => {
        const pins = visibleFeatures().slice().sort((a, b) => String(a.properties.id).localeCompare(String(b.properties.id)));
        if (!pins.length) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (kbIndex < 0 || kbIndex >= pins.length) {
            const c = map.project(map.getCenter());
            let best = 0;
            let bd = Infinity;
            pins.forEach((f, i) => {
              const p = map.project(f.geometry.coordinates);
              const d = Math.hypot(p.x - c.x, p.y - c.y);
              if (d < bd) { bd = d; best = i; }
            });
            kbIndex = best;
          }
          openPin(pins[kbIndex].properties.id, canvas);
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          if (popup.hidden) return;
          e.preventDefault();
          const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
          kbIndex = (Math.max(kbIndex, 0) + dir + pins.length) % pins.length;
          openPin(pins[kbIndex].properties.id, canvas);
        }
      });

      if (typeof window !== 'undefined') window.__permitMap = map;
      if (onReady) onReady(map);
    });

    const canvas = map.getCanvas();
    canvas.setAttribute('aria-label', 'Map of Austin commercial permits for ' + data.meta.weekLabel + '. Pin locations are approximate. Press Enter to open the permit nearest the centre, or use the list below the map.');
    canvas.setAttribute('aria-describedby', 'permit-list-summary');

    if (apiRef) {
      apiRef.current = {
        openPin: (id, trigger) => openPin(id, trigger, { fly: true }),
        closePopup: () => closePopup(false),
        isReady: () => loadedRef.current,
      };
    }

    let resizeTimer;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        map.resize();
        fit();
        collapseAttribution();
        positionPopup();
      }, 120);
    }) : null;
    if (ro) ro.observe(container);
    const onWinResize = () => positionPopup();
    window.addEventListener('resize', onWinResize);

    return () => {
      disposed = true;
      clearTimeout(loadTimer);
      clearTimeout(resizeTimer);
      if (ro) ro.disconnect();
      window.removeEventListener('resize', onWinResize);
      document.removeEventListener('keydown', onDocKey);
      if (apiRef) apiRef.current = null;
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
  }, [filter]);

  return <div ref={containerRef} className="permit-map-canvas" data-testid="permit-map-canvas" />;
}
