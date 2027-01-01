import { useEffect, useRef } from 'react';
import { Map as MapLibreMap, NavigationControl, LngLatBounds, setWorkerUrl } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// MapLibre 6 loads its worker from a separate file next to its module, which a
// bundled build doesn't emit. Bundle the worker ourselves and point MapLibre at it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { STRIPE_PAYMENT_LINK } from './config.js';
import { FILTERS, compareBySqft, sortBySqft } from './mapFilters.js';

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
  fact('Valuation', props.valueRange || 'Not listed', 'mono map-popup-value' + (!props.valueRange || props.valueRange === 'Not listed' ? ' is-missing' : ''));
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
  const applyFilterRef = useRef(null);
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

    const features = sortBySqft(data.features);
    const byId = new Map(features.map((f) => [f.properties.id, f]));
    const filteredFeatures = (key) => {
      const current = FILTERS.find((f) => f.key === key) || FILTERS[0];
      return features.filter((f) => current.test(f.properties));
    };

    const fit = (key = filterRef.current, animate = false) => {
      const shown = filteredFeatures(key);
      if (shown.length === 0) return;
      const bounds = new LngLatBounds();
      shown.forEach((f) => bounds.extend(f.geometry.coordinates));
      const width = container.clientWidth;
      const side = width < 310 ? 30 : width < 520 ? 36 : 50;
      // Extra bottom padding keeps the southernmost pins clear of the attribution control.
      const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      map.fitBounds(bounds, {
        padding: { top: side, left: side, right: side, bottom: side + 24 },
        maxZoom: 12.5,
        duration: animate && !reduce ? 450 : 0,
      });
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
      // Leave enough room to see the callout and the selected pin's halo.
      // Fall back to a smaller gap only when the larger one doesn't fit.
      const gaps = W < 520 ? [44, 32, 22, 14] : [60, 44, 28, 14];
      let left;
      let top;
      for (const gap of gaps) {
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
          continue;
        }
        break;
      }
      if (left === undefined) {
        // Map too small to avoid the pin: pin to the top or bottom edge farther from it.
        left = pt.x - pw / 2;
        top = pt.y > H / 2 ? margin : H - ph - margin;
      }
      popup.style.left = Math.round(clampX(left)) + 'px';
      popup.style.top = Math.round(clampY(top)) + 'px';
      popupShadow.style.left = popup.style.left;
      popupShadow.style.top = popup.style.top;
      const shadowBounds = popup.getBoundingClientRect();
      popupShadow.style.width = shadowBounds.width + 'px';
      popupShadow.style.height = shadowBounds.height + 'px';
      popupShadow.hidden = false;
      drawConnector();
    };

    // ---- Connector between the custom popup card and its pin ----
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svgEl = (tag, attrs = {}) => {
      const n = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      return n;
    };
    const connector = svgEl('svg', { class: 'permit-connector', 'aria-hidden': 'true', focusable: 'false' });
    connector.style.display = 'none';
    // A conic gradient follows the diverging sides of the beam from the pin.
    const beamObject = svgEl('foreignObject', { x: 0, y: 0 });
    const beam = el('div', 'permit-connector-beam');
    beamObject.append(beam);
    connector.append(beamObject);
    // Separate the shadow so the callout can paint above it while staying below the card.
    const popupShadow = el('div', 'permit-popup-shadow');
    popupShadow.hidden = true;
    popupShadow.setAttribute('aria-hidden', 'true');
    container.insertBefore(popupShadow, popup);
    container.insertBefore(connector, popup);

    const SELECTED_HALO_LAYER = 'permit-pin-selected-halo';
    const SELECTED_PIN_LAYER = 'permit-pin-selected';
    const selectedFilter = (id) => ['==', ['get', 'id'], id == null ? '' : id];
    const setSelectedPin = (id) => {
      if (disposed || !map.getLayer(SELECTED_PIN_LAYER)) return;
      map.setFilter(SELECTED_HALO_LAYER, selectedFilter(id));
      map.setFilter(SELECTED_PIN_LAYER, selectedFilter(id));
    };

    const hideConnector = () => {
      connector.style.display = 'none';
      delete connector.dataset.points;
      beam.style.background = '';
    };
    const clearSelection = () => {
      popupShadow.hidden = true;
      hideConnector();
      setSelectedPin(null);
    };

    const drawConnector = () => {
      if (popup.hidden || !popupPinId) { hideConnector(); return; }
      const feature = byId.get(popupPinId);
      if (!feature) { hideConnector(); return; }
      const W = container.clientWidth;
      const H = container.clientHeight;
      const pt = map.project(feature.geometry.coordinates);
      const box = popup.getBoundingClientRect();
      const outer = container.getBoundingClientRect();
      const L = box.left - outer.left - container.clientLeft;
      const T = box.top - outer.top - container.clientTop;
      const R = L + box.width;
      const B = T + box.height;
      const x = pt.x;
      const y = pt.y;

      connector.setAttribute('width', String(W));
      connector.setAttribute('height', String(H));
      connector.setAttribute('viewBox', '0 0 ' + W + ' ' + H);

      const cardStyle = getComputedStyle(popup);
      const radius = Math.max(0, Math.min(parseFloat(cardStyle.borderTopLeftRadius) || 0, box.width / 2, box.height / 2));
      // The popup's bounding rectangle is its outer border box.
      const cx = (L + R) / 2;
      const cy = (T + B) / 2;
      const nearX = Math.max(L + radius, Math.min(x, R - radius));
      const nearY = Math.max(T + radius, Math.min(y, B - radius));

      // If the card completely covers its pin there is no visible gap to connect.
      if (x >= L && x <= R && y >= T && y <= B && Math.hypot(x - nearX, y - nearY) <= radius) {
        hideConnector();
        return;
      }

      // Build the actual rounded outline, including the exact tangent points
      // where a line from the pin touches each rounded corner.
      const centers = [
        [L + radius, T + radius], [R - radius, T + radius],
        [R - radius, B - radius], [L + radius, B - radius],
      ];
      const signs = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
      const starts = [Math.PI, -Math.PI / 2, 0, Math.PI / 2];
      const contour = [];
      centers.forEach(([ccx, ccy], i) => {
        const arc = [];
        for (let j = 0; j <= 12; j++) {
          const t = (Math.PI / 2) * j / 12;
          const angle = starts[i] + t;
          arc.push({ t, p: [ccx + radius * Math.cos(angle), ccy + radius * Math.sin(angle)] });
        }
        const dx = ccx - x;
        const dy = ccy - y;
        const d = Math.hypot(dx, dy);
        if (radius > 0 && d > radius) {
          const base = Math.atan2(dy, dx);
          const alpha = Math.asin(radius / d);
          const len = Math.sqrt(d * d - radius * radius);
          for (const sign of [-1, 1]) {
            const angle = base + sign * alpha;
            const p = [x + Math.cos(angle) * len, y + Math.sin(angle) * len];
            if ((p[0] - ccx) * signs[i][0] >= -0.001 && (p[1] - ccy) * signs[i][1] >= -0.001) {
              let t = Math.atan2(p[1] - ccy, p[0] - ccx) - starts[i];
              while (t < -0.001) t += Math.PI * 2;
              while (t > Math.PI * 2 - 0.001) t -= Math.PI * 2;
              arc.push({ t, p });
            }
          }
        }
        arc.sort((a, b) => a.t - b.t);
        arc.forEach(({ p }) => contour.push(p));
      });

      // Monotone-chain convex hull gives the two outermost lines from the pin.
      const pin = [x, y];
      const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
      const sorted = [...contour, pin].sort((a, b) => {
        const diff = a[0] - b[0] || a[1] - b[1];
        if (diff) return diff;
        return a === pin ? -1 : b === pin ? 1 : 0;
      }).filter((p, i, arr) => i === 0 || p[0] !== arr[i - 1][0] || p[1] !== arr[i - 1][1]);
      const lower = [];
      const upper = [];
      for (const p of sorted) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
        lower.push(p);
      }
      for (let i = sorted.length - 1; i >= 0; i--) {
        const p = sorted[i];
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
        upper.push(p);
      }
      const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
      const pi = hull.indexOf(pin);
      if (pi < 0 || hull.length < 3) { hideConnector(); return; }
      const a = hull[(pi + 1) % hull.length];
      const b = hull[(pi + hull.length - 1) % hull.length];

      const walk = (from, to, step) => {
        const path = [contour[from]];
        let i = from;
        while (i !== to) {
          i = (i + step + contour.length) % contour.length;
          path.push(contour[i]);
        }
        return path;
      };
      const ia = contour.indexOf(a);
      const ib = contour.indexOf(b);
      const hullSet = new Set(hull);
      const paths = [walk(ia, ib, 1), walk(ia, ib, -1)];
      const hullCount = (path) => path.slice(1, -1).filter((p) => hullSet.has(p)).length;
      const front = hullCount(paths[0]) <= hullCount(paths[1]) ? paths[0] : paths[1];

      const toward = (p, target, amount) => {
        const dx = target[0] - p[0];
        const dy = target[1] - p[1];
        const d = Math.hypot(dx, dy);
        if (!d) return p;
        const k = Math.min(amount, d) / d;
        return [p[0] + dx * k, p[1] + dy * k];
      };
      // Tuck the fill under the card far enough that its soft edge reaches the
      // border at full strength. The opaque card hides everything inside it.
      const poly = [pin, a, ...front.map((p) => toward(p, [cx, cy], 8)), b];
      const fmt = (p) => p[0].toFixed(2) + ',' + p[1].toFixed(2);
      connector.dataset.points = poly.map(fmt).join(' ');
      connector.dataset.contacts = [a, b].map(fmt).join(' ');

      let start = Math.atan2(a[1] - y, a[0] - x);
      let span = Math.atan2(b[1] - y, b[0] - x) - start;
      while (span <= -Math.PI) span += Math.PI * 2;
      while (span > Math.PI) span -= Math.PI * 2;
      if (span < 0) {
        start += span;
        span = -span;
      }
      const degrees = (rad) => rad * 180 / Math.PI;
      const cssAngle = (rad) => ((degrees(rad) + 90) % 360 + 360) % 360;
      const stops = [];
      for (let i = 0; i <= 20; i++) {
        const t = i / 20;
        // Transparent at both sides, with the strongest green along the center.
        const weight = i === 0 || i === 20 ? 0 : Math.pow(Math.sin(Math.PI * t), 1.3);
        stops.push('rgba(4, 120, 87, ' + (0.22 * weight).toFixed(4) + ') ' + degrees(span * t).toFixed(3) + 'deg');
      }
      stops.push('rgba(4, 120, 87, 0) 360deg');

      // Add a slight falloff from the pin toward the card.
      const axis = start + span / 2;
      const ux = Math.cos(axis);
      const uy = Math.sin(axis);
      const maskLength = Math.abs(W * ux) + Math.abs(H * uy);
      const project = (px, py) => (px - W / 2) * ux + (py - H / 2) * uy + maskLength / 2;
      const from = project(x, y);
      const to = Math.max(from + 1, project((a[0] + b[0]) / 2, (a[1] + b[1]) / 2));
      const mask = 'linear-gradient(' + cssAngle(axis).toFixed(3) + 'deg, rgba(0, 0, 0, 1) ' +
        from.toFixed(2) + 'px, rgba(0, 0, 0, 0.88) ' + to.toFixed(2) + 'px)';

      beamObject.setAttribute('width', String(W));
      beamObject.setAttribute('height', String(H));
      beam.style.background = 'conic-gradient(from ' + cssAngle(start).toFixed(3) + 'deg at ' +
        x.toFixed(2) + 'px ' + y.toFixed(2) + 'px, ' + stops.join(', ') + ')';
      beam.style.clipPath = 'polygon(' + poly.map((p) => p[0].toFixed(2) + 'px ' + p[1].toFixed(2) + 'px').join(', ') + ')';
      beam.style.maskImage = mask;
      beam.style.webkitMaskImage = mask;
      connector.dataset.pinId = String(popupPinId);
      connector.style.display = '';
    };

    let openRequest = 0;
    let pending = null;
    const cancelTimers = new Set();

    const delay = (ms) => new Promise((resolve) => {
      const t = setTimeout(() => { cancelTimers.delete(t); resolve(); }, ms);
      cancelTimers.add(t);
    });

    // Bottom of the sticky site header, which covers the top of the viewport.
    const visibleTop = () => {
      const nav = document.querySelector('.nav');
      if (nav) {
        const style = getComputedStyle(nav);
        if (style.position === 'sticky' || style.position === 'fixed') {
          return Math.max(0, nav.getBoundingClientRect().bottom);
        }
      }
      return 0;
    };
    const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    const waitForScroll = async () => {
      const start = performance.now();
      let last = window.scrollY;
      let stableSince = start;
      while (!disposed) {
        await delay(40);
        const now = performance.now();
        if (Math.abs(window.scrollY - last) > 0.5) {
          last = window.scrollY;
          stableSince = now;
        }
        if (now - stableSince >= 160 || now - start > 2500) return;
      }
    };

    const scrollPageBy = async (delta) => {
      if (Math.abs(delta) >= 1) {
        window.scrollTo({
          top: Math.max(0, window.scrollY + delta),
          behavior: reducedMotion() ? 'instant' : 'smooth',
        });
      }
      await waitForScroll();
    };

    const moveMapTo = (coords) => new Promise((resolve) => {
      // Stop any earlier animation before listening, so its moveend doesn't
      // resolve this one prematurely.
      map.stop();
      const duration = reducedMotion() ? 0 : 500;
      let done = false;
      let timer;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        map.off('moveend', finish);
        resolve();
      };
      map.on('moveend', finish);
      timer = setTimeout(finish, duration + 1500);
      map.easeTo({ center: coords, duration });
    });

    // Keep the whole popup between the sticky header and the bottom of the viewport.
    const revealPopup = async (request) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (disposed || request !== openRequest || popup.hidden) return;
        const r = popup.getBoundingClientRect();
        const top = visibleTop() + 8;
        const bottom = window.innerHeight - 8;
        let delta = 0;
        if (r.top < top) delta = Math.floor(r.top - top);
        else if (r.bottom > bottom) delta = Math.ceil(Math.min(r.bottom - bottom, r.top - top));
        if (!delta) return;
        await scrollPageBy(delta);
      }
    };

    const closePopup = (restoreFocus) => {
      const wasPending = pending;
      openRequest++;
      pending = null;
      clearSelection();
      if (popup.hidden) {
        if (wasPending && restoreFocus) {
          const target = wasPending.trigger && document.contains(wasPending.trigger) ? wasPending.trigger : map.getCanvas();
          try { target.focus({ preventScroll: true }); } catch { /* ignore */ }
        }
        return;
      }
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

    const showPopup = (feature, trigger) => {
      popupTrigger = trigger || null;
      popupPinId = feature.properties.id;
      popup.replaceChildren();
      const close = el('button', 'permit-popup-close', '×');
      close.type = 'button';
      close.setAttribute('aria-label', 'Close permit details');
      close.addEventListener('click', () => closePopup(true));
      const content = buildPopup(feature.properties, data.meta.permitCount);
      // DOM order: heading, content, Unlock, then close.
      popup.append(content, close);
      popup.setAttribute('aria-labelledby', content.querySelector('.map-popup-area').id);
      popup.hidden = false;
      setSelectedPin(popupPinId);
      positionPopup();
    };

    const isVisibleInFilter = (feature, key) => {
      const current = FILTERS.find((f) => f.key === key) || FILTERS[0];
      return current.test(feature.properties);
    };

    let appliedFilter = filterRef.current;
    applyFilterRef.current = (key) => {
      const open = popupPinId && byId.get(popupPinId);
      const waiting = pending && byId.get(pending.id);
      if ((open && !isVisibleInFilter(open, key)) || (waiting && !isVisibleInFilter(waiting, key))) {
        closePopup(false);
      }
      if (key !== appliedFilter) {
        appliedFilter = key;
        // Changing the filter dismisses the popup and its callout.
        closePopup(false);
        fit(key, true);
      }
    };

    const separatePopupFromPin = (feature) => {
      // On narrow maps a centered pin can end up under the card. Shift the
      // map just enough to show the pin and its callout together.
      const card = popup.getBoundingClientRect();
      const c = container.getBoundingClientRect();
      const pt = map.project(feature.geometry.coordinates);
      const L = card.left - c.left - container.clientLeft;
      const T = card.top - c.top - container.clientTop;
      const dx = Math.max(L - pt.x, 0, pt.x - (L + card.width));
      const dy = Math.max(T - pt.y, 0, pt.y - (T + card.height));
      if (Math.hypot(dx, dy) < 24 && container.clientHeight >= card.height + 48) {
        const H = container.clientHeight;
        const gap = Math.max(24, Math.min(44, H - card.height - 70));
        // Prefer placing the card above the pin.
        const targetY = Math.round((H - card.height - gap) / 2 + card.height + gap);
        map.panBy([0, pt.y - targetY], { duration: 0 });
        positionPopup();
      }
    };

    const openPin = (id, trigger, { fly = false } = {}) => {
      const feature = byId.get(id);
      if (!feature || !loadedRef.current || disposed) return;
      if (!fly) {
        const request = ++openRequest;
        pending = null;
        showPopup(feature, trigger);
        separatePopupFromPin(feature);
        const heading = popup.querySelector('.map-popup-area');
        if (heading) heading.focus({ preventScroll: true });
        revealPopup(request);
        return;
      }

      // Opened from the list: scroll to the map and move it first; create and
      // position the popup only after both have settled.
      popup.hidden = true;
      popup.replaceChildren();
      popupPinId = null;
      popupTrigger = null;
      clearSelection();
      const request = ++openRequest;
      pending = { id, trigger };
      const mapRect = container.getBoundingClientRect();
      const pageScroll = scrollPageBy(mapRect.top - (visibleTop() + 8));
      const mapMove = moveMapTo(feature.geometry.coordinates);
      Promise.all([pageScroll, mapMove]).then(async () => {
        if (disposed || request !== openRequest) return;
        await waitForScroll();
        if (disposed || request !== openRequest) return;
        pending = null;
        showPopup(feature, trigger);
        separatePopupFromPin(feature);
        const heading = popup.querySelector('.map-popup-area');
        if (heading) heading.focus({ preventScroll: true });
        await revealPopup(request);
      });
    };
    openPinRef.current = openPin;

    const onPopupKey = (e) => {
      if (e.key === 'Escape' && !popup.hidden) {
        e.stopPropagation();
        closePopup(true);
        return;
      }
      if (e.key === 'Tab' && !popup.hidden) {
        const items = [...popup.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')]
          .filter((n) => n.getClientRects().length > 0);
        if (!items.length) return;
        const i = items.indexOf(document.activeElement);
        let next;
        if (e.shiftKey) next = i <= 0 ? items.length - 1 : i - 1;
        else next = i === -1 || i === items.length - 1 ? 0 : i + 1;
        e.preventDefault();
        items[next].focus({ preventScroll: true });
      }
    };
    popup.addEventListener('keydown', onPopupKey);
    const onDocKey = (e) => {
      if (e.key === 'Escape' && (!popup.hidden || pending)) closePopup(true);
    };
    document.addEventListener('keydown', onDocKey);

    map.on('move', positionPopup);
    map.on('zoom', positionPopup);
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
        // Larger projects are drawn above smaller ones.
        layout: { 'circle-sort-key': ['coalesce', ['get', 'sqft'], 0] },
        paint: {
          'circle-radius': ['case', ['==', ['get', 'valueRange'], '$1M+'], 11, 7],
          'circle-color': ['case', ['==', ['get', 'valueRange'], '$1M+'], PIN_GREEN_BRIGHT, PIN_GREEN],
          'circle-opacity': 0.92,
          'circle-stroke-width': ['case', ['==', ['get', 'valueRange'], '$1M+'], 3, 2],
          'circle-stroke-color': '#FFFFFF',
        },
      });
      // Separate top layers keep the selected pin above every other pin.
      map.addLayer({
        id: SELECTED_HALO_LAYER,
        type: 'circle',
        source: SOURCE_ID,
        filter: selectedFilter(null),
        paint: {
          'circle-radius': ['case', ['==', ['get', 'valueRange'], '$1M+'], 25, 22],
          'circle-radius-transition': { duration: 0, delay: 0 },
          'circle-color': '#047857',
          'circle-opacity': 0.18,
          'circle-stroke-width': 1.5,
          'circle-stroke-color': '#047857',
          'circle-stroke-opacity': 0.45,
        },
      });
      map.addLayer({
        id: SELECTED_PIN_LAYER,
        type: 'circle',
        source: SOURCE_ID,
        filter: selectedFilter(null),
        paint: {
          'circle-radius': ['case', ['==', ['get', 'valueRange'], '$1M+'], 15, 12],
          'circle-radius-transition': { duration: 0, delay: 0 },
          'circle-color': ['case', ['==', ['get', 'valueRange'], '$1M+'], PIN_GREEN_BRIGHT, PIN_GREEN],
          'circle-opacity': 1,
          'circle-stroke-width': 4,
          'circle-stroke-color': '#FFFFFF',
        },
      });

      const current = FILTERS.find((f) => f.key === filterRef.current);
      if (current && current.expr) map.setFilter(PIN_LAYER, current.expr);
      if (appliedFilter !== filterRef.current) {
        appliedFilter = filterRef.current;
        fit(appliedFilter);
      }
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
      // Capture cycling keys before MapLibre also pans the map with the same key.
      container.addEventListener('keydown', (e) => {
        if (e.target !== canvas) return;
        const pins = filteredFeatures(filterRef.current).slice().sort(compareBySqft);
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
          if (popup.hidden || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
          e.preventDefault();
          e.stopPropagation();
          const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
          const currentIndex = pins.findIndex((f) => f.properties.id === popupPinId);
          if (currentIndex >= 0) kbIndex = currentIndex;
          kbIndex = (Math.max(kbIndex, 0) + dir + pins.length) % pins.length;
          const next = pins[kbIndex];
          const point = map.project(next.geometry.coordinates);
          const edge = 28;
          if (point.x < edge || point.y < edge || point.x > container.clientWidth - edge || point.y > container.clientHeight - edge) {
            // Bring a keyboard-selected pin back into view.
            const targetX = Math.min(Math.max(point.x, edge), container.clientWidth - edge);
            const targetY = Math.min(Math.max(point.y, edge), container.clientHeight - edge);
            map.panBy([point.x - targetX, point.y - targetY], { duration: 0 });
          }
          openPin(next.properties.id, canvas);
        }
      }, true);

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
    const popupRo = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      if (!disposed) positionPopup();
    }) : null;
    if (popupRo) popupRo.observe(popup);
    const onWinResize = () => positionPopup();
    window.addEventListener('resize', onWinResize);

    return () => {
      disposed = true;
      openRequest++;
      cancelTimers.forEach((t) => clearTimeout(t));
      cancelTimers.clear();
      clearTimeout(loadTimer);
      clearTimeout(resizeTimer);
      if (ro) ro.disconnect();
      if (popupRo) popupRo.disconnect();
      connector.remove();
      popupShadow.remove();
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
    if (applyFilterRef.current) applyFilterRef.current(filter);
  }, [filter]);

  return <div ref={containerRef} className="permit-map-canvas" data-testid="permit-map-canvas" />;
}
