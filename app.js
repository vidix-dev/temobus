(() => {
  'use strict';

  const D = window.TEMOB_DATA;
  const ROUTES = D.routes;
  const STOPS = D.stops;
  const STOP_INDEX = new Map(STOPS.map((s, i) => [s.id, i]));
  const ROUTE_BY_ID = new Map(ROUTES.map((r) => [r.id, r]));
  const FEED = D.meta.feed;
  const REFRESH_MS = 25000;
  const PARIS_TZ = 'Europe/Paris';

  /* ------------------------------------------------------------------ utils */
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const plural = (n) => (n > 1 ? 's' : '');
  const pad = (n) => String(n).padStart(2, '0');

  const timeFmt = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: PARIS_TZ });
  const clockFmt = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: PARIS_TZ });
  const partsFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: PARIS_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const hhmm = (epoch) => timeFmt.format(new Date(epoch * 1000));

  function parisNow() {
    const o = {};
    for (const p of partsFmt.formatToParts(new Date())) o[p.type] = p.value;
    const ymd = o.year + o.month + o.day;
    const dow = (new Date(Date.UTC(+o.year, +o.month - 1, +o.day)).getUTCDay() + 6) % 7;
    return { ymd, dow, sec: +o.hour * 3600 + +o.minute * 60 + +o.second };
  }

  function luminance(hex) {
    const h = hex.replace('#', '');
    const v = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const r = parseInt(v.slice(0, 2), 16) / 255;
    const g = parseInt(v.slice(2, 4), 16) / 255;
    const b = parseInt(v.slice(4, 6), 16) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const inkOn = (route) => (luminance(route.color) > 0.62 ? '#191a1d' : route.text && luminance(route.text) > 0.5 ? route.text : '#ffffff');
  function lineColor(route) {
    if (luminance(route.color) <= 0.74) return route.color;
    const c = route.color.replace('#', '');
    const v = c.length === 3 ? c.split('').map((x) => x + x).join('') : c;
    const mix = (h) => Math.round(parseInt(h, 16) * 0.64);
    return 'rgb(' + mix(v.slice(0, 2)) + ',' + mix(v.slice(2, 4)) + ',' + mix(v.slice(4, 6)) + ')';
  }
  const cleanPlace = (name) => String(name).replace(/\s*[-–]?\s*quai\s+\S+$/i, '').trim();
  function headsignOf(trip) {
    const r = ROUTE_BY_ID.get(trip.rid);
    const raw = (D.dest && D.dest[trip.rid + '|' + trip.dir]) || D.headsigns[trip.rid + '|' + trip.dir] || r.long;
    return cleanPlace(raw);
  }

  function haversine(a, b) {
    const R = 6371000;
    const p1 = (a[0] * Math.PI) / 180;
    const p2 = (b[0] * Math.PI) / 180;
    const dp = p2 - p1;
    const dl = ((b[1] - a[1]) * Math.PI) / 180;
    const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function angleLerp(a, b, t) {
    const d = ((b - a + 540) % 360) - 180;
    return a + d * t;
  }

  /* ------------------------------------------------------- polyline decoding */
  function decodePolyline(str, precision = 5) {
    const factor = 10 ** precision;
    const out = [];
    let i = 0;
    let lat = 0;
    let lng = 0;
    while (i < str.length) {
      let shift = 0;
      let result = 0;
      let b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lat += result & 1 ? ~(result >> 1) : result >> 1;
      shift = 0; result = 0;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lng += result & 1 ? ~(result >> 1) : result >> 1;
      out.push([lat / factor, lng / factor]);
    }
    return out;
  }

  const shapeCache = new Map();
  function getShape(idx) {
    let sh = shapeCache.get(idx);
    if (sh) return sh;
    const pts = decodePolyline(D.shapes[idx]);
    const cum = new Float64Array(pts.length);
    let d = 0;
    for (let i = 1; i < pts.length; i++) {
      d += haversine(pts[i - 1], pts[i]);
      cum[i] = d;
    }
    sh = { pts, cum, len: d };
    shapeCache.set(idx, sh);
    return sh;
  }

  function pointAt(sh, dist) {
    const { pts, cum } = sh;
    if (dist <= 0) return pts[0];
    if (dist >= sh.len) return pts[pts.length - 1];
    let lo = 0;
    let hi = cum.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= dist) lo = mid; else hi = mid;
    }
    const seg = cum[hi] - cum[lo] || 1;
    const f = (dist - cum[lo]) / seg;
    const a = pts[lo];
    const b = pts[hi];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }
  function bearingAt(sh, dist) {
    const a = pointAt(sh, Math.max(0, dist - 18));
    const b = pointAt(sh, Math.min(sh.len, dist + 18));
    const k = Math.cos((a[0] * Math.PI) / 180);
    const dx = (b[1] - a[1]) * k;
    const dy = b[0] - a[0];
    return (Math.atan2(dx, dy) * 180) / Math.PI;
  }

  const projCache = new Map();
  function projectDistance(sh, shapeIdx, stopIdx) {
    const key = shapeIdx + ':' + stopIdx;
    const hit = projCache.get(key);
    if (hit !== undefined) return hit;
    const s = STOPS[stopIdx];
    const { pts, cum } = sh;
    const k = Math.cos((s.lat * Math.PI) / 180) * 111320;
    const py = s.lat * 110540;
    const px = s.lon * k;
    let best = Infinity;
    let bestD = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const ax = pts[i][1] * k - px;
      const ay = pts[i][0] * 110540 - py;
      const bx = pts[i + 1][1] * k - px;
      const by = pts[i + 1][0] * 110540 - py;
      const dx = bx - ax;
      const dy = by - ay;
      const ln = dx * dx + dy * dy;
      let t = ln ? -(ax * dx + ay * dy) / ln : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = ax + dx * t;
      const qy = ay + dy * t;
      const dist2 = qx * qx + qy * qy;
      if (dist2 < best) { best = dist2; bestD = cum[i] + (cum[i + 1] - cum[i]) * t; }
    }
    projCache.set(key, bestD);
    return bestD;
  }

  /* --------------------------------------------------------------- protobuf */
  const TD = new TextDecoder();
  function readVarint(b, p) {
    let v = 0n;
    let s = 0n;
    let c;
    do { c = b[p++]; v |= BigInt(c & 0x7f) << s; s += 7n; } while (c & 0x80);
    return [v, p];
  }
  function parseFields(b) {
    const out = new Map();
    let p = 0;
    const add = (n, v) => { const arr = out.get(n); if (arr) arr.push(v); else out.set(n, [v]); };
    while (p < b.length) {
      let key;
      [key, p] = readVarint(b, p);
      const num = Number(key >> 3n);
      const wt = Number(key & 7n);
      if (wt === 0) { let v; [v, p] = readVarint(b, p); add(num, v); }
      else if (wt === 2) { let len; [len, p] = readVarint(b, p); const end = p + Number(len); add(num, b.subarray(p, end)); p = end; }
      else if (wt === 5) p += 4;
      else if (wt === 1) p += 8;
      else break;
    }
    return out;
  }
  const one = (m, n) => (m.get(n) ? m.get(n)[0] : undefined);
  const list = (m, n) => m.get(n) || [];
  const asStr = (v) => (v == null ? '' : TD.decode(v));
  const asNum = (v) => (v == null ? 0 : Number(v));
  const asSigned = (v) => (v == null ? 0 : Number(BigInt.asIntN(64, v)));

  function parseFeed(buffer) {
    const msg = parseFields(new Uint8Array(buffer));
    const header = parseFields(one(msg, 1) || new Uint8Array());
    const timestamp = asNum(one(header, 3));
    const trips = [];
    for (const raw of list(msg, 2)) {
      const ef = parseFields(raw);
      const tuRaw = one(ef, 3);
      if (!tuRaw) continue;
      const tf = parseFields(tuRaw);
      const tripD = parseFields(one(tf, 1) || new Uint8Array());
      const tripId = asStr(one(tripD, 1));
      const meta = D.trips[tripId];
      if (!meta) continue;
      const stus = [];
      for (const rawStu of list(tf, 2)) {
        const sf = parseFields(rawStu);
        const si = STOP_INDEX.get(asStr(one(sf, 4)));
        const arr = one(sf, 2);
        const dep = one(sf, 3);
        let t = 0;
        let delay = null;
        if (dep) {
          const df = parseFields(dep);
          const tt = asNum(one(df, 2));
          const dl = one(df, 1);
          if (tt) t = tt;
          if (dl != null) delay = asSigned(dl);
        }
        if (!t && arr) {
          const af = parseFields(arr);
          const tt = asNum(one(af, 2));
          const dl = one(af, 1);
          if (tt) t = tt;
          if (dl != null && delay == null) delay = asSigned(dl);
        }
        if (si == null || !t) continue;
        stus.push({ seq: asNum(one(sf, 1)), si, t, delay });
      }
      if (stus.length < 2) continue;
      stus.sort((a, b) => a.seq - b.seq);
      const route = ROUTES[meta[2]];
      if (!route) continue;
      trips.push({ id: tripId, rid: route.id, dir: meta[1], shapeIdx: meta[0], stus, live: true });
    }
    return { timestamp, trips };
  }

  /* ------------------------------------------------------ horaires théoriques */
  let todayTrips = [];
  let todayById = new Map();
  let todayKey = '';

  function buildTodayTrips(force) {
    const { ymd, dow } = parisNow();
    if (!force && ymd === todayKey) return;
    todayKey = ymd;
    const active = new Set();
    D.services.forEach((s, i) => {
      if (s[1] <= ymd && ymd <= s[2] && (s[0] & (1 << dow))) active.add(i);
    });
    for (const [i, type] of D.exceptions[ymd] || []) {
      if (type === 1) active.add(i); else active.delete(i);
    }
    const out = [];
    for (const tid in D.schedule) {
      const e = D.schedule[tid];
      if (!active.has(e[3])) continue;
      const flat = e[4].split(',');
      const stus = [];
      const times = [];
      for (let k = 0; k < flat.length; k++) {
        const p = flat[k].split('.');
        const arr = parseInt(p[1], 36);
        stus.push({ si: parseInt(p[0], 36), arr, dep: arr + parseInt(p[2], 36) });
        times.push(arr);
      }
      if (stus.length < 2) continue;
      out.push({ id: tid, rid: ROUTES[e[0]].id, dir: e[1], shapeIdx: e[2], stus, times, live: false });
    }
    todayTrips = out;
    todayById = new Map(out.map((t) => [t.id, t]));
  }

  function offlineSample(trip, nowDaySec) {
    const st = trip.stus;
    const n = st.length;
    const t0 = trip.times[0];
    const tn = trip.times[n - 1];
    if (nowDaySec < t0 - 30 || nowDaySec > tn + 30) return null;
    const sh = getShape(trip.shapeIdx);
    if (nowDaySec >= tn) {
      return { sh, d: projectDistance(sh, trip.shapeIdx, st[n - 1].si), speed: 0 };
    }
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (trip.times[mid] <= nowDaySec) lo = mid; else hi = mid - 1;
    }
    const i = lo;
    const d0 = projectDistance(sh, trip.shapeIdx, st[i].si);
    const d1 = projectDistance(sh, trip.shapeIdx, st[i + 1].si);
    const tA = trip.times[i];
    const tB = trip.times[i + 1];
    const f = tB > tA ? (nowDaySec - tA) / (tB - tA) : 0;
    const d = d1 >= d0 ? d0 + (d1 - d0) * Math.max(0, Math.min(1, f)) : d0;
    const seg = Math.abs(d1 - d0);
    const dt = tB - tA;
    let speed = dt > 0 ? seg / dt : 8;
    speed = Math.max(0.5, Math.min(20, speed));
    return { sh, d, speed };
  }

  /* ---------------------------------------------------------------- map init */
  const isMobile = window.matchMedia('(max-width: 900px)').matches;
  const map = new maplibregl.Map({
    container: 'map',
    style: 'https://tiles.openfreemap.org/styles/positron',
    center: [6.1683, 49.3582],
    zoom: isMobile ? 12.1 : 12.6,
    pitch: isMobile ? 34 : 45,
    bearing: -12,
    maxPitch: 70,
    antialias: true,
    attributionControl: false,
    fadeDuration: 120,
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true, showCompass: true }), 'bottom-right');
  window.__temobMap = map;

  let mapReady = false;
  let routeFeatures = [];
  const state = {
    route: null, stop: null, bus: null, follow: null, followBearing: null, followLockUntil: 0,
    trips: [], positions: new Map(), rtIds: new Set(),
    ts: 0, ok: false, lastFetch: 0, detailSig: '', countsSig: '', busPathFor: undefined, boardStop: null, statsOpen: false,
  };

  /* --------------------------------------------------------------- 3D & data */
  function add3dBuildings() {
    if (map.getLayer('temo-3d-buildings')) return;
    const styleLayers = map.getStyle().layers || [];
    const before = styleLayers.find((l) => l.type === 'symbol' && l.id.indexOf('label') !== -1);
    const layer = {
      id: 'temo-3d-buildings',
      type: 'fill-extrusion',
      source: 'openmaptiles',
      'source-layer': 'building',
      minzoom: 12,
      paint: {
        'fill-extrusion-color': [
          'interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 8],
          0, '#e9e5db', 20, '#ddd7ca', 60, '#cfc6b4', 140, '#bcb19a',
        ],
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 0.9,
      },
    };
    if (before) map.addLayer(layer, before.id); else map.addLayer(layer);
    try {
      map.setSky({ 'sky-color': '#dfe8ec', 'horizon-color': '#f2eee4', 'fog-color': '#f2eee4', 'fog-ground-blend': 0.5 });
    } catch (_) { /* version sans ciel */ }
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function mixColor(hex, f) {
    const c = hex.replace('#', '');
    const v = c.length === 3 ? c.split('').map((x) => x + x).join('') : c;
    const ch = (h) => Math.max(0, Math.min(255, Math.round(parseInt(h, 16) * f)));
    return 'rgb(' + ch(v.slice(0, 2)) + ',' + ch(v.slice(2, 4)) + ',' + ch(v.slice(4, 6)) + ')';
  }
  function lighten(hex, amt) {
    const c = hex.replace('#', '');
    const v = c.length === 3 ? c.split('').map((x) => x + x).join('') : c;
    const ch = (h) => Math.round(parseInt(h, 16) + (255 - parseInt(h, 16)) * amt);
    return 'rgb(' + ch(v.slice(0, 2)) + ',' + ch(v.slice(2, 4)) + ',' + ch(v.slice(4, 6)) + ')';
  }

  // Bus en perspective 3/4 : toit, face avant, flanc vitré, roues, ombre.
  function busImage(color, offline) {
    const W = 40;
    const H = 56;
    const r = 2;
    const c = document.createElement('canvas');
    c.width = W * r;
    c.height = H * r;
    const x = c.getContext('2d');
    x.scale(r, r);

    // La couleur de ligne ne sert qu'aux bus réellement diffusés par le temps
    // réel : un bus estimé est gris et pointillé, pour qu'on ne puisse pas le
    // confondre avec un bus en direct.
    const alpha = 1;
    const dark = offline ? '#96928a' : mixColor(color, 0.55);
    const mid = offline ? '#aba79e' : mixColor(color, 0.78);
    const light = offline ? '#dcd8cf' : lighten(color, 0.26);
    const roofMid = offline ? '#cac6bc' : color;
    const roofEnd = offline ? '#b8b4aa' : mixColor(color, 0.9);
    const glass = offline ? 'rgba(62,68,76,.42)' : 'rgba(9,17,26,.72)';
    const outline = offline ? 'rgba(25,26,29,.5)' : 'rgba(0,0,0,.4)';
    x.setLineDash(offline ? [3, 2.2] : []);

    // Ombre au sol
    x.save();
    x.globalAlpha = offline ? 0.12 : 0.24;
    x.fillStyle = '#141414';
    x.beginPath();
    x.ellipse(25, 50, 12, 4.2, 0, 0, Math.PI * 2);
    x.fill();
    x.restore();

    // Volume : flanc + face, décalés vers le bas-droite
    x.save();
    x.globalAlpha = alpha;
    roundRect(x, 12, 12, 18, 36, 6);
    x.fillStyle = dark;
    x.fill();
    x.strokeStyle = outline;
    x.lineWidth = 1;
    x.stroke();

    // Vitres latérales (parallélogrammes sur le flanc droit)
    x.fillStyle = glass;
    for (let i = 0; i < 5; i++) {
      const y = 15 + i * 6.4;
      x.beginPath();
      x.moveTo(23.2, y);
      x.lineTo(28.6, y + 2.6);
      x.lineTo(28.6, y + 5.8);
      x.lineTo(23.2, y + 3.2);
      x.closePath();
      x.fill();
    }
    // Roues sur le flanc
    x.fillStyle = '#111216';
    roundRect(x, 24.4, 21, 4.2, 5.6, 1.6); x.fill();
    roundRect(x, 24.4, 35, 4.2, 5.6, 1.6); x.fill();
    x.restore();

    // Face avant (parallélogramme entre le toit et le volume)
    x.save();
    x.globalAlpha = alpha;
    x.beginPath();
    x.moveTo(4, 3);
    x.lineTo(22, 3);
    x.lineTo(30, 12);
    x.lineTo(12, 12);
    x.closePath();
    x.fillStyle = mid;
    x.fill();
    x.strokeStyle = outline;
    x.lineWidth = 1;
    x.stroke();

    // Pare-brise
    x.beginPath();
    x.moveTo(7.2, 4.8);
    x.lineTo(19.4, 4.8);
    x.lineTo(25.4, 10.1);
    x.lineTo(13.2, 10.1);
    x.closePath();
    x.fillStyle = glass;
    x.fill();

    // Feux avant
    x.fillStyle = offline ? 'rgba(255,255,255,.5)' : '#ffffff';
    x.beginPath(); x.arc(8.2, 8.4, 1.1, 0, Math.PI * 2); x.fill();
    x.beginPath(); x.arc(21.4, 8.4, 1.1, 0, Math.PI * 2); x.fill();
    x.restore();

    // Toit
    x.save();
    x.globalAlpha = alpha;
    const g = x.createLinearGradient(4, 3, 22, 39);
    g.addColorStop(0, light);
    g.addColorStop(0.6, roofMid);
    g.addColorStop(1, roofEnd);
    roundRect(x, 4, 3, 18, 36, 6);
    x.fillStyle = g;
    x.fill();
    x.strokeStyle = outline;
    x.lineWidth = 1;
    x.stroke();

    // Reflet longitudinal
    x.fillStyle = 'rgba(255,255,255,.22)';
    roundRect(x, 6.6, 5.4, 3.4, 31, 1.7);
    x.fill();

    // Équipements de toit
    x.fillStyle = 'rgba(255,255,255,.14)';
    roundRect(x, 11, 14.5, 5, 6.6, 2); x.fill();
    roundRect(x, 11, 24, 5, 5, 1.8); x.fill();

    // Lunette arrière
    x.fillStyle = glass;
    roundRect(x, 5.6, 35.4, 14.8, 3.4, 1.7); x.fill();
    x.restore();

    return x.getImageData(0, 0, c.width, c.height);
  }

  function addBusImages() {
    for (const r of ROUTES) {
      if (map.hasImage('bus-' + r.id)) continue;
      const normal = busImage(r.color, false);
      const ghost = busImage(r.color, true);
      map.addImage('bus-' + r.id, { width: normal.width, height: normal.height, data: new Uint8Array(normal.data.buffer) }, { pixelRatio: 2 });
      map.addImage('busoff-' + r.id, { width: ghost.width, height: ghost.height, data: new Uint8Array(ghost.data.buffer) }, { pixelRatio: 2 });
    }
  }

  function routeShapeIdx(rid) {
    const a = D.routeShapes[rid + '|0'];
    const b = D.routeShapes[rid + '|1'];
    return a != null ? a : b != null ? b : null;
  }

  function addDataLayers() {
    add3dBuildings();
    addBusImages();

    routeFeatures = [];
    for (const r of ROUTES) {
      const idx = routeShapeIdx(r.id);
      if (idx == null) continue;
      const pts = getShape(idx).pts;
      routeFeatures.push({
        type: 'Feature',
        id: r.id,
        properties: { id: r.id, color: lineColor(r) },
        geometry: { type: 'LineString', coordinates: pts.map((p) => [p[1], p[0]]) },
      });
    }
    map.addSource('routes', { type: 'geojson', data: { type: 'FeatureCollection', features: routeFeatures }, promoteId: 'id' });

    map.addLayer({
      id: 'routes-casing', type: 'line', source: 'routes',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#1b1c1f',
        'line-opacity': 0.11,
        'line-width': ['case', ['boolean', ['feature-state', 'on'], false], 9, 5],
      },
    });
    map.addLayer({
      id: 'routes-line', type: 'line', source: 'routes',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': ['case', ['boolean', ['feature-state', 'dim'], false], 0.05, 0.85],
        'line-width': ['interpolate', ['linear'], ['zoom'],
          9, ['case', ['boolean', ['feature-state', 'on'], false], 4, 1.5],
          12, ['case', ['boolean', ['feature-state', 'on'], false], 5, 2.2],
          15, ['case', ['boolean', ['feature-state', 'on'], false], 5.8, 3.2],
          18, ['case', ['boolean', ['feature-state', 'on'], false], 6.6, 4.5]],
      },
    });
    map.addLayer({
      id: 'routes-hit', type: 'line', source: 'routes',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#000000', 'line-opacity': 0.01, 'line-width': 18 },
    });

    map.addSource('buspath', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'buspath', type: 'line', source: 'buspath',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#191a1d', 'line-width': 6, 'line-opacity': 0.95 },
    });

    // Bus volumiques : carrosserie + bandeau vitré + toit, en vraie 3D.
    map.addSource('buses3d', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'buses3d-skirt', type: 'fill-extrusion', source: 'buses3d', minzoom: 16,
      paint: {
        'fill-extrusion-color': ['get', 'skirt'],
        'fill-extrusion-height': 4,
        'fill-extrusion-base': 0,
        'fill-extrusion-opacity': ['case', ['==', ['get', 'live'], 1], 0.95, 0.55],
        'fill-extrusion-vertical-gradient': true,
      },
    });
    map.addLayer({
      id: 'buses3d-glass', type: 'fill-extrusion', source: 'buses3d', minzoom: 16,
      paint: {
        'fill-extrusion-color': ['get', 'glass'],
        'fill-extrusion-height': 12,
        'fill-extrusion-base': 4,
        'fill-extrusion-opacity': ['case', ['==', ['get', 'live'], 1], 0.9, 0.45],
      },
    });
    map.addLayer({
      id: 'buses3d-roof', type: 'fill-extrusion', source: 'buses3d', minzoom: 16,
      paint: {
        'fill-extrusion-color': ['get', 'roof'],
        'fill-extrusion-height': 16,
        'fill-extrusion-base': 12,
        'fill-extrusion-opacity': ['case', ['==', ['get', 'live'], 1], 0.95, 0.55],
        'fill-extrusion-vertical-gradient': true,
      },
    });

    const stopFeatures = STOPS.map((s, i) => ({
      type: 'Feature',
      properties: { sid: i, name: s.name, routes: s.routes || [] },
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    }));
    map.addSource('stops', { type: 'geojson', data: { type: 'FeatureCollection', features: stopFeatures } });
    map.addLayer({
      id: 'stops', type: 'circle', source: 'stops', minzoom: 14,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 14, 2.4, 17, 4.2],
        'circle-color': '#ffffff',
        'circle-stroke-color': '#191a1d',
        'circle-stroke-width': 1.4,
      },
    });
    map.addLayer({
      id: 'stop-labels', type: 'symbol', source: 'stops', minzoom: 15,
      layout: {
        'text-field': ['get', 'name'],
        'text-size': 10,
        'text-font': ['Noto Sans Regular'],
        'text-anchor': 'bottom',
        'text-offset': [0, -0.7],
        'text-allow-overlap': false,
        'text-padding': 3,
      },
      paint: { 'text-color': '#191a1d', 'text-halo-color': '#f6f3ea', 'text-halo-width': 1.6 },
    });

    map.addSource('buses', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'buses', type: 'symbol', source: 'buses', maxzoom: 16,
      layout: {
        'icon-image': ['case', ['==', ['get', 'live'], 1], ['concat', 'bus-', ['get', 'route']], ['concat', 'busoff-', ['get', 'route']]],
        'icon-rotate': ['get', 'heading'],
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'symbol-sort-key': ['case', ['==', ['get', 'live'], 1], 2, 1],
        'icon-size': ['interpolate', ['linear'], ['zoom'],
          10, ['case', ['==', ['get', 'live'], 1], 0.5, 0.4],
          13, ['case', ['==', ['get', 'live'], 1], 0.68, 0.55],
          16, ['case', ['==', ['get', 'live'], 1], 0.95, 0.78],
          18, ['case', ['==', ['get', 'live'], 1], 1.1, 0.9]],
      },
      paint: {
        'icon-opacity': ['case', ['==', ['get', 'live'], 1], 1, 0.9],
      },
    });

    map.addSource('focus', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'focus', type: 'circle', source: 'focus',
      paint: {
        'circle-radius': ['case', ['==', ['get', 'kind'], 'stop'], 7, 22],
        'circle-color': ['case', ['==', ['get', 'kind'], 'stop'], '#ffffff', 'rgba(0,0,0,0)'],
        'circle-stroke-color': '#191a1d',
        'circle-stroke-width': 2,
        'circle-stroke-opacity': 0.55,
      },
    });

    map.on('mouseenter', 'buses', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'buses', () => { map.getCanvas().style.cursor = ''; });
    map.on('mouseenter', 'stops', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'stops', () => { map.getCanvas().style.cursor = ''; });
    map.on('mouseenter', 'routes-hit', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'routes-hit', () => { map.getCanvas().style.cursor = ''; });
    for (const l of ['buses3d-skirt', 'buses3d-glass', 'buses3d-roof']) {
      map.on('mouseenter', l, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', l, () => { map.getCanvas().style.cursor = ''; });
    }

    map.on('click', (e) => {
      const bus = map.queryRenderedFeatures(e.point, { layers: ['buses', 'buses3d-roof', 'buses3d-glass', 'buses3d-skirt'] })[0];
      if (bus) { selectBus(bus.properties.id); return; }
      const stop = map.queryRenderedFeatures(e.point, { layers: ['stops'] })[0];
      if (stop) { selectStop(Number(stop.properties.sid)); return; }
      const route = map.queryRenderedFeatures(e.point, { layers: ['routes-hit'] })[0];
      if (route) selectRoute(route.properties.id);
    });

    mapReady = true;
    applyRouteFocus();
    updateFrame();
  }

  map.on('load', () => {
    addDataLayers();
    applyDeepLink();
    applyUiButton();
  });
  map.on('dragstart', (e) => { if (e.originalEvent && state.follow) stopFollow(); });
  map.on('rotatestart', (e) => { if (e.originalEvent && state.follow) stopFollow(); });
  map.on('wheel', (e) => { if (e.originalEvent && state.follow) stopFollow(); });
  map.on('zoomstart', (e) => { if (e.originalEvent && state.follow) stopFollow(); });

  let styleErrorShown = false;
  map.on('error', (e) => {
    if (styleErrorShown) return;
    const msg = e && e.error ? String(e.error.message || '') : '';
    if (/style|fetch|Failed to load/i.test(msg)) {
      styleErrorShown = true;
      statusUpdated.textContent = 'fond de carte indisponible — vérifie la connexion réseau';
    }
  });

  function fitNetwork() {
    const b = D.meta.bbox;
    map.fitBounds([[b[1], b[0]], [b[3], b[2]]], {
      padding: isMobile ? { top: 90, bottom: 120, left: 10, right: 10 } : { top: 100, bottom: 90, left: 310, right: 60 },
      pitch: 0,
      bearing: 0,
      duration: 0,
    });
    map.easeTo({ pitch: isMobile ? 28 : 38, bearing: -12, zoom: map.getZoom() - 0.15, duration: 0 });
  }

  function fitRoute(rid, animate) {
    const line = routeFeatures.find((x) => x.properties.id === rid);
    if (!line) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const c of line.geometry.coordinates) {
      if (c[0] < minX) minX = c[0];
      if (c[0] > maxX) maxX = c[0];
      if (c[1] < minY) minY = c[1];
      if (c[1] > maxY) maxY = c[1];
    }
    map.fitBounds([[minX, minY], [maxX, maxY]], {
      padding: isMobile ? { top: 100, bottom: 200, left: 20, right: 20 } : { top: 110, bottom: 100, left: 320, right: 380 },
      maxZoom: 14,
      duration: 0,
      pitch: 0,
      bearing: 0,
    });
    map.easeTo({ pitch: isMobile ? 28 : 38, bearing: -12, duration: animate ? 700 : 0 });
  }

  /* ------------------------------------------------------------ bus physics */
  const busStates = new Map();

  function tripSample(trip, nowSec) {
    const stus = trip.stus;
    const n = stus.length;
    if (nowSec < stus[0].t - 60 || nowSec > stus[n - 1].t + 90) return null;
    const sh = getShape(trip.shapeIdx);
    if (nowSec >= stus[n - 1].t) return { sh, d: projectDistance(sh, trip.shapeIdx, stus[n - 1].si), speed: 0 };
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (stus[mid].t <= nowSec) lo = mid; else hi = mid - 1;
    }
    const i = lo;
    const d0 = projectDistance(sh, trip.shapeIdx, stus[i].si);
    const d1 = projectDistance(sh, trip.shapeIdx, stus[i + 1].si);
    const tA = stus[i].t;
    const tB = stus[i + 1].t;
    const f = tB > tA ? Math.max(0, Math.min(1, (nowSec - tA) / (tB - tA))) : 0;
    const d = d1 >= d0 ? d0 + (d1 - d0) * f : d0;
    const seg = Math.abs(d1 - d0);
    const dt = tB - tA;
    let speed = dt > 0 ? seg / dt : 8;
    speed = Math.max(0.8, Math.min(20, speed));
    return { sh, d, speed };
  }

  function stepLive(dt, nowSec) {
    const seen = new Set();
    for (const trip of state.trips) {
      const sample = tripSample(trip, nowSec);
      if (!sample) continue;
      seen.add(trip.id);
      let bs = busStates.get(trip.id);
      if (!bs) {
        bs = { trip, sh: sample.sh, d: sample.d, v: sample.speed };
        busStates.set(trip.id, bs);
      } else {
        bs.trip = trip;
        bs.sh = sample.sh;
        const err = sample.d - bs.d;
        const cap = Math.min(23, Math.max(2.6, sample.speed * 1.85));
        let vt = sample.speed + err * 0.4;
        vt = vt < 0 ? 0 : vt > cap ? cap : vt;
        const k = Math.min(1, dt / 1.1);
        bs.v += (vt - bs.v) * k;
        bs.d += bs.v * dt;
        if (bs.d < 0) bs.d = 0;
        if (bs.d > bs.sh.len) bs.d = bs.sh.len;
      }
      const pt = pointAt(bs.sh, bs.d);
      state.positions.set(trip.id, {
        trip, lat: pt[0], lon: pt[1], heading: bearingAt(bs.sh, bs.d), speed: bs.v, live: true, sh: bs.sh, d: bs.d,
      });
    }
    for (const id of [...busStates.keys()]) {
      if (!seen.has(id)) {
        busStates.delete(id);
        state.positions.delete(id);
        if (state.bus === id) { state.bus = null; renderDetail(true); }
        if (state.follow === id) stopFollow();
      }
    }
  }

  function computeOffline(nowDaySec) {
    const keep = new Set();
    for (const trip of todayTrips) {
      if (state.rtIds.has(trip.id)) continue;
      const sample = offlineSample(trip, nowDaySec);
      if (!sample) continue;
      keep.add(trip.id);
      const pt = pointAt(sample.sh, sample.d);
      state.positions.set(trip.id, {
        trip, lat: pt[0], lon: pt[1], heading: bearingAt(sample.sh, sample.d), speed: sample.speed, live: false, sh: sample.sh, d: sample.d,
      });
    }
    for (const [id, p] of state.positions) {
      if (!p.live && !keep.has(id)) state.positions.delete(id);
    }
  }

  /* ------------------------------------------------------------- map render */
  const emptyFC = { type: 'FeatureCollection', features: [] };
  let renderAcc = 0;

  function busFootprint(lat, lon, heading, lengthM, widthM) {
    const rad = (heading * Math.PI) / 180;
    const s = Math.sin(rad);
    const c = Math.cos(rad);
    const mLat = 111320;
    const mLon = 111320 * Math.cos((lat * Math.PI) / 180);
    const fLat = (c * lengthM) / 2 / mLat;
    const fLon = (s * lengthM) / 2 / mLon;
    const rLat = (-s * widthM) / 2 / mLat;
    const rLon = (c * widthM) / 2 / mLon;
    return [
      [lon + fLon + rLon, lat + fLat + rLat],
      [lon + fLon - rLon, lat + fLat - rLat],
      [lon - fLon - rLon, lat - fLat - rLat],
      [lon - fLon + rLon, lat - fLat + rLat],
      [lon + fLon + rLon, lat + fLat + rLat],
    ];
  }
  let busFeatures = [];

  function updateFrame() {
    if (!mapReady) return;
    const now = parisNow();
    computeOffline(now.sec);

    const feats = [];
    for (const p of state.positions.values()) {
      feats.push({
        type: 'Feature',
        properties: {
          id: p.trip.id,
          route: p.trip.rid,
          heading: Math.round(p.heading * 10) / 10,
          live: p.live ? 1 : 0,
        },
        geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
      });
    }
    busFeatures = feats;
    const src = map.getSource('buses');
    if (src) src.setData({ type: 'FeatureCollection', features: busFeatures });

    const polys = [];
    for (const p of state.positions.values()) {
      const route = ROUTE_BY_ID.get(p.trip.rid);
      polys.push({
        type: 'Feature',
        properties: {
          id: p.trip.id,
          live: p.live ? 1 : 0,
          skirt: p.live ? lineColor(route) : '#a5a19a',
          glass: p.live ? '#17212c' : '#6f747c',
          roof: p.live ? lighten(route.color, 0.34) : '#c2beb5',
        },
        geometry: { type: 'Polygon', coordinates: [busFootprint(p.lat, p.lon, p.heading, 55, 16)] },
      });
    }
    const src3 = map.getSource('buses3d');
    if (src3) src3.setData({ type: 'FeatureCollection', features: polys });
    updateFocus();
    updateCounts();
  }

  function updateBusPath() {
    if (!mapReady) return;
    const src = map.getSource('buspath');
    if (!src) return;
    if (state.bus === state.busPathFor) return;
    state.busPathFor = state.bus;
    const p = state.bus ? state.positions.get(state.bus) : null;
    if (!p) { src.setData(emptyFC); return; }
    const sh = getShape(p.trip.shapeIdx);
    const route = ROUTE_BY_ID.get(p.trip.rid);
    map.setPaintProperty('buspath', 'line-color', lineColor(route));
    src.setData({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: sh.pts.map((q) => [q[1], q[0]]) },
      }],
    });
  }

  function updateFocus() {
    if (!mapReady) return;
    updateBusPath();
    let fc = emptyFC;
    if (state.bus && state.positions.has(state.bus)) {
      const p = state.positions.get(state.bus);
      fc = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { kind: 'bus' }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } }] };
    } else if (state.stop != null) {
      const s = STOPS[state.stop];
      fc = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { kind: 'stop' }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } }] };
    }
    const src = map.getSource('focus');
    if (src) src.setData(fc);
  }

  function followCamera(nowDaySec) {
    if (!state.follow || performance.now() < state.followLockUntil) return;
    let pt = null;
    let heading = null;
    const bs = busStates.get(state.follow);
    if (bs) {
      pt = pointAt(bs.sh, bs.d);
      heading = bearingAt(bs.sh, bs.d);
    } else {
      const trip = todayById.get(state.follow);
      if (!trip) return;
      const sample = offlineSample(trip, nowDaySec);
      if (!sample) return;
      pt = pointAt(sample.sh, sample.d);
      heading = bearingAt(sample.sh, sample.d);
    }
    if (!pt) return;
    state.followBearing = state.followBearing == null ? heading : angleLerp(state.followBearing, heading, 0.2);
    map.jumpTo({ center: [pt[1], pt[0]], bearing: state.followBearing - 18, pitch: 58, zoom: Math.max(map.getZoom(), 16) });
  }

  /* ------------------------------------------------------------- selection */
  function applyRouteFocus() {
    if (!mapReady) return;
    for (const r of ROUTES) {
      try {
        map.setFeatureState({ source: 'routes', id: r.id }, {
          dim: !!state.route && state.route !== r.id,
          on: state.route === r.id,
        });
      } catch (_) { /* pas prêt */ }
    }
    if (state.route) {
      map.setFilter('buses', ['==', ['get', 'route'], state.route]);
      map.setFilter('stops', ['in', state.route, ['get', 'routes']]);
      map.setFilter('stop-labels', ['in', state.route, ['get', 'routes']]);
      map.setLayerZoomRange('stops', 9, 24);
      map.setLayerZoomRange('stop-labels', 14, 24);
      map.setPaintProperty('stops', 'circle-stroke-color', lineColor(ROUTE_BY_ID.get(state.route)));
      map.setPaintProperty('stops', 'circle-radius', ['interpolate', ['linear'], ['zoom'], 9, 2.4, 14, 3.2, 17, 4.4]);
    } else {
      map.setFilter('buses', null);
      map.setFilter('stops', null);
      map.setFilter('stop-labels', null);
      map.setLayerZoomRange('stops', 14, 24);
      map.setLayerZoomRange('stop-labels', 15, 24);
      map.setPaintProperty('stops', 'circle-stroke-color', '#191a1d');
      map.setPaintProperty('stops', 'circle-radius', ['interpolate', ['linear'], ['zoom'], 14, 2.4, 17, 4.2]);
    }
    updateFrame();
  }

  function stopFollow() {
    if (!state.follow) return;
    state.follow = null;
    state.followBearing = null;
    state.followLockUntil = 0;
    renderDetail(true);
  }

  function toggleFollow(id) {
    if (state.follow === id) { stopFollow(); return; }
    state.follow = id;
    state.followBearing = null;
    const p = state.positions.get(id);
    if (p) {
      map.flyTo({ center: [p.lon, p.lat], zoom: 16.2, pitch: 58, bearing: p.heading - 18, duration: 1000, essential: true });
      state.followLockUntil = performance.now() + 1100;
    }
    renderDetail(true);
  }

  function selectRoute(rid) {
    state.route = rid;
    state.stop = null;
    state.bus = null;
    state.follow = null;
    state.followBearing = null;
    applyRouteFocus();
    renderDetail(true);
    renderLineRows();
    syncUrl();
    fitRoute(rid, true);
    if (isMobile) collapseLines();
  }

  function clearSelection() {
    state.route = null;
    state.stop = null;
    state.bus = null;
    state.follow = null;
    state.followBearing = null;
    applyRouteFocus();
    renderDetail(true);
    renderLineRows();
    syncUrl();
  }

  function selectStop(si) {
    state.stop = si;
    state.bus = null;
    state.route = null;
    state.follow = null;
    state.followBearing = null;
    applyRouteFocus();
    const s = STOPS[si];
    map.flyTo({ center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), 15), pitch: 50, duration: 700, essential: true });
    updateFocus();
    renderDetail(true);
    renderLineRows();
    syncUrl();
    if (isMobile) collapseLines();
  }

  function selectBus(id) {
    const p = state.positions.get(id);
    if (!p) return;
    state.bus = id;
    state.stop = null;
    state.route = null;
    state.follow = id;
    state.followBearing = null;
    applyRouteFocus();
    map.flyTo({ center: [p.lon, p.lat], zoom: 16.2, pitch: 58, bearing: p.heading - 18, duration: 1000, essential: true });
    state.followLockUntil = performance.now() + 1100;
    renderDetail(true);
    renderLineRows();
  }

  /* ----------------------------------------------------------- detail panel */
  const detail = document.getElementById('detail');
  const detailBody = document.getElementById('detail-body');

  function etaLabel(t, nowMs) {
    const diff = t * 1000 - nowMs;
    if (diff <= 45000) return { text: 'à quai', cls: 'now' };
    const m = Math.round(diff / 60000);
    if (m <= 1) return { text: '1 min', cls: 'now' };
    return { text: m + ' min', cls: '' };
  }
  function delayChip(delay) {
    if (delay == null) return '';
    const m = Math.round(delay / 60);
    if (Math.abs(m) < 1) return '<span class="delay ok">à l\'heure</span>';
    return '<span class="delay">' + (m > 0 ? '+' : '') + m + ' min</span>';
  }
  function nextStopOf(trip, nowSec) {
    for (const s of trip.stus) {
      const t = s.t != null ? s.t : s.dep;
      if (t > nowSec) return s;
    }
    return trip.stus[trip.stus.length - 1];
  }
  function hhmmDay(sec) {
    const h = Math.floor(sec / 3600) % 24;
    const m = Math.floor((sec % 3600) / 60);
    return pad(h) + ':' + pad(m);
  }

  function renderDetail(force) {
    const nowMs = Date.now();
    const nowSec = nowMs / 1000;
    const dayNow = parisNow().sec;
    let sig = '';
    let html = '';

    if (state.bus && state.positions.has(state.bus)) {
      const p = state.positions.get(state.bus);
      const trip = p.trip;
      const route = ROUTE_BY_ID.get(trip.rid);
      const clock = p.live ? nowSec : dayNow;
      const ns = nextStopOf(trip, clock);
      const stop = STOPS[ns.si];
      const tSec = ns.t != null ? ns.t : ns.dep;
      const eta = p.live ? etaLabel(tSec, nowMs) : { text: hhmmDay(tSec), cls: '' };
      const kmh = Math.round((p.speed || 0) * 3.6);
      const following = state.follow === state.bus;
      sig = 'bus|' + trip.id + '|' + ns.si + '|' + eta.text + '|' + kmh + '|' + (following ? 1 : 0) + '|' + (p.live ? 1 : 0);
      html =
        '<div class="d-head"><span class="badge lg" style="background:' + route.color + ';color:' + inkOn(route) + '">' + esc(route.short) + '</span>' +
        '<div><h2>' + esc(headsignOf(trip)) + '</h2><p>Ligne ' + esc(route.short) + ' · <span class="' + (p.live ? 'state-live' : 'state-est') + '">' + (p.live ? 'en direct' : 'estimé') + '</span></p></div></div>' +
        (p.live ? '' : '<div class="offline-note"><b>Position estimée, pas en direct.</b> Ce bus n\'est pas diffusé par le réseau : sa place suit l\'horaire théorique du jour.</div>') +
        '<div class="d-section"><h3>' + (p.live ? 'En direct' : 'Estimé') + '</h3>' +
        '<div class="metrow"><span>' + (p.live ? 'Vitesse estimée' : 'Vitesse théorique') + '</span><b>' + kmh + ' km/h</b></div>' +
        '<div class="row" style="cursor:default"><div class="grow"><div class="dest">' + esc(stop.name) + '</div>' +
        '<div class="sub">prochain arrêt · ' + (p.live ? hhmm(tSec) : hhmmDay(tSec)) + ' ' + delayChip(ns.delay) + '</div></div>' +
        '<span class="eta ' + eta.cls + '">' + eta.text + '</span></div>' +
        '<button type="button" class="row" data-follow="1"><svg class="follow-ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3"/><circle cx="8" cy="8" r="6.4"/></svg><div class="grow"><div class="dest">' + (following ? 'Arrêter le suivi' : 'Suivre ce bus') + '</div><div class="sub">' + (following ? 'caméra verrouillée sur la direction du bus' : 'plonger sur le bus et suivre sa direction') + '</div></div></button>' +
        '</div>' +
        '<div class="hint">' + (p.live
          ? 'Position estimée à partir des horaires temps réel. À chaque nouveau relevé, la vitesse est corrigée pour recoller à la prévision sans saut.'
          : 'Ce véhicule n\'est pas diffusé par le flux temps réel : sa position suit l\'horaire théorique.') + '</div>';
    } else if (state.stop != null) {
      const s = STOPS[state.stop];
      const deps = departuresAt(state.stop);
      const routesHere = routesServingStop(state.stop);
      sig = 'stop|' + state.stop + '|' + deps.map((d) => d.id + d._dt + (d.live ? 1 : 0)).join(',');
      html =
        '<div class="d-head"><span class="badge lg" style="background:' + (routesHere[0] ? routesHere[0].color : '#191a1d') + ';color:' + (routesHere[0] ? inkOn(routesHere[0]) : '#fff') + '">' + (routesHere[0] ? esc(routesHere[0].short) : '•') + '</span>' +
        '<div><h2>' + esc(s.name) + '</h2><p>' + (routesHere.length ? 'Lignes ' + routesHere.map((r) => esc(r.short)).join(' · ') : 'Arrêt du réseau') + '</p></div></div>' +
        '<div class="d-section"><h3>Prochains passages <span>temps réel + théorique</span></h3>';
      if (!deps.length) {
        html += '<div class="empty">Aucun passage annoncé pour cet arrêt dans l\'immédiat.</div>';
      } else {
        for (const d of deps) {
          const route = ROUTE_BY_ID.get(d.rid);
          html +=
            '<div class="row" data-bus="' + d.id + '"><span class="dot ' + (d.live ? 'live' : 'est') + '"></span><span class="badge sm" style="background:' + route.color + ';color:' + inkOn(route) + '">' + esc(route.short) + '</span>' +
            '<div class="grow"><div class="dest">' + esc(d.dest) + '</div>' +
            '<div class="sub">' + d.time + ' ' + (d.live ? delayChip(d.delay) : '<span class="offline-chip">estimé</span>') + '</div></div>' +
            '<span class="eta ' + d.etaCls + '">' + d.eta + '</span></div>';
        }
      }
      html += '</div>' +
        '<button type="button" class="row" data-board="1"><svg class="board-ico" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="3" width="13" height="9" rx="1.5"/><path d="M4.5 6.4h7M4.5 8.9h4.5"/></svg><div class="grow"><div class="dest">Ouvrir le panneau des départs</div><div class="sub">plein écran, style métro</div></div></button>' +
        '<div class="hint">Les bus <b>en direct</b> sont positionnés à partir du flux temps réel. Les bus <b>estimés</b> ne sont pas diffusés et suivent l\'horaire théorique du jour.</div>';
    } else if (state.route) {
      const route = ROUTE_BY_ID.get(state.route);
      const buses = busesOfRoute(state.route);
      const stopsOf = uniqueRouteStops(state.route);
      const liveN = buses.filter((b) => b.live).length;
      sig = 'line|' + state.route + '|' + buses.length + '|' + liveN + '|' + buses.map((b) => b.id + b.nextSeq).join(',');
      html =
        '<div class="d-head"><span class="badge lg" style="background:' + route.color + ';color:' + inkOn(route) + '">' + esc(route.short) + '</span>' +
        '<div><h2>' + esc(route.long.replace(/\s*<->\s*/g, ' ↔ ')) + '</h2><p>' + stopsOf.length + ' arrêts · ' + liveN + ' en direct · ' + (buses.length - liveN) + ' estimé' + plural(buses.length - liveN) + '</p></div></div>' +
        '<div class="d-section"><h3>Véhicules <span>' + buses.length + '</span></h3>';
      if (!buses.length) {
        html += '<div class="empty">Aucun véhicule sur cette ligne pour le moment.</div>';
      } else {
        for (const b of buses.slice(0, 12)) {
          html +=
            '<div class="row" data-bus="' + b.id + '"><span class="stop-dot' + (b.live ? '' : ' off') + '"></span><div class="grow">' +
            '<div class="dest">vers ' + esc(b.dest) + '</div>' +
            '<div class="sub"><span class="' + (b.live ? 'state-live' : 'state-est') + '">' + (b.live ? 'en direct' : 'estimé') + '</span> · ' + (b.live ? esc(b.nextName) + ' · ' + b.nextTime : b.nextTime) + '</div></div>' +
            '<span class="eta ' + b.etaCls + '">' + b.eta + '</span></div>';
        }
      }
      html += '</div><div class="d-section"><h3>Arrêts <span>' + stopsOf.length + '</span></h3>';
      for (const si of stopsOf) {
        html += '<div class="row" data-stop="' + si + '"><span class="stop-dot"></span><div class="grow"><div class="dest">' + esc(STOPS[si].name) + '</div></div></div>';
      }
      html += '</div>';
    } else {
      sig = 'none';
      detail.hidden = true;
      state.detailSig = sig;
      return;
    }

    if (!force && sig === state.detailSig) return;
    state.detailSig = sig;
    detailBody.innerHTML = html;
    detail.hidden = false;
    detailBody.scrollTop = 0;

    detailBody.querySelectorAll('[data-bus]').forEach((el) => el.addEventListener('click', () => selectBus(el.dataset.bus)));
    detailBody.querySelectorAll('[data-stop]').forEach((el) => el.addEventListener('click', () => selectStop(Number(el.dataset.stop))));
    detailBody.querySelectorAll('[data-line]').forEach((el) => el.addEventListener('click', () => selectRoute(el.dataset.line)));
    detailBody.querySelectorAll('[data-follow]').forEach((el) => el.addEventListener('click', () => toggleFollow(state.bus)));
    detailBody.querySelectorAll('[data-board]').forEach((el) => el.addEventListener('click', () => openBoard(state.stop)));
  }

  function departuresAt(si) {
    const now = parisNow();
    const nowMs = Date.now();
    const out = [];
    for (const trip of state.trips) {
      for (const s of trip.stus) {
        if (s.si !== si) continue;
        if (s.t < nowMs / 1000 - 30) break;
        out.push({
          id: trip.id, rid: trip.rid, dest: headsignOf(trip), live: true, delay: s.delay,
          _t: s.t, _dt: s.t - nowMs / 1000, time: hhmm(s.t),
        });
        break;
      }
    }
    for (const trip of todayTrips) {
      if (state.rtIds.has(trip.id)) continue;
      const idx = trip.stus.findIndex((s) => s.si === si);
      if (idx < 0) continue;
      const t = trip.stus[idx].dep;
      if (t < now.sec - 30) continue;
      out.push({ id: trip.id, rid: trip.rid, dest: headsignOf(trip), live: false, delay: null, _t: t, _dt: t - now.sec, time: hhmmDay(t) });
    }
    out.sort((a, b) => a._dt - b._dt);
    return out.slice(0, 8).map((d) => {
      if (d.live) { const e = etaLabel(d._t, nowMs); return { ...d, eta: e.text, etaCls: e.cls }; }
      return { ...d, eta: d._dt <= 45 ? 'à quai' : Math.max(1, Math.round(d._dt / 60)) + ' min', etaCls: '' };
    });
  }

  function busesOfRoute(rid) {
    const now = parisNow();
    const nowSec = Date.now() / 1000;
    const out = [];
    for (const p of state.positions.values()) {
      if (p.trip.rid !== rid) continue;
      const ns = nextStopOf(p.trip, p.live ? nowSec : now.sec);
      const t = ns.t != null ? ns.t : ns.dep;
      let eta, etaCls, dt;
      if (p.live) { const e = etaLabel(t, Date.now()); eta = e.text; etaCls = e.cls; dt = t - nowSec; }
      else { dt = t - now.sec; eta = dt <= 45 ? 'à quai' : Math.max(1, Math.round(dt / 60)) + ' min'; etaCls = ''; }
      out.push({
        id: p.trip.id, live: p.live, dest: headsignOf(p.trip), nextSeq: ns.seq,
        nextName: STOPS[ns.si].name, nextTime: p.live ? hhmm(t) : hhmmDay(t), eta, etaCls, _dt: dt,
      });
    }
    out.sort((a, b) => a._dt - b._dt);
    return out;
  }

  function uniqueRouteStops(rid) {
    const seen = new Set();
    const out = [];
    for (const si of D.routeStops[rid] || []) {
      const k = norm(STOPS[si].name);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(si);
    }
    return out;
  }

  const stopRoutesCache = new Map();
  function routesServingStop(si) {
    let r = stopRoutesCache.get(si);
    if (r) return r;
    r = ROUTES.filter((route) => (D.routeStops[route.id] || []).includes(si));
    stopRoutesCache.set(si, r);
    return r;
  }

  /* ------------------------------------------------------------- line list */
  const linesList = document.getElementById('lines-list');
  const GROUPS = ['Urbaines', 'Directes', 'Interurbaines', 'Scolaires', 'Nuit'];
  const INTER = new Set(['052', '106', '108', '110']);

  function groupOf(route) {
    const s = route.short;
    if (/^S\d/.test(s)) return 'Scolaires';
    if (/^N\d/.test(s)) return 'Nuit';
    if (/^D\d/.test(s)) return 'Directes';
    if (INTER.has(s)) return 'Interurbaines';
    return 'Urbaines';
  }
  const natural = (a, b) => a.short.localeCompare(b.short, 'fr', { numeric: true });

  const rowEls = new Map();
  function buildLineList() {
    for (const g of GROUPS) {
      const routes = ROUTES.filter((r) => groupOf(r) === g).sort(natural);
      if (!routes.length) continue;
      const label = document.createElement('div');
      label.className = 'group-label';
      label.textContent = g + ' · ' + routes.length;
      linesList.appendChild(label);
      for (const r of routes) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'line-row';
        b.dataset.id = r.id;
        b.innerHTML =
          '<span class="badge" style="background:' + r.color + ';color:' + inkOn(r) + '">' + esc(r.short) + '</span>' +
          '<span class="txt"><span class="dest">' + esc(r.long.replace(/\s*<->\s*/g, ' ↔ ')) + '</span><span class="meta"></span></span>';
        b.addEventListener('click', () => selectRoute(r.id));
        linesList.appendChild(b);
        rowEls.set(r.id, b);
      }
    }
  }

  function renderLineRows() {
    for (const [rid, el] of rowEls) el.classList.toggle('active', state.route === rid);
  }

  function updateCounts() {
    const counts = new Map();
    for (const p of state.positions.values()) {
      let c = counts.get(p.trip.rid);
      if (!c) { c = { live: 0, off: 0 }; counts.set(p.trip.rid, c); }
      if (p.live) c.live++; else c.off++;
    }
    const sig = ROUTES.map((r) => { const c = counts.get(r.id); return c ? c.live + '/' + c.off : ''; }).join('|');
    if (sig === state.countsSig) return;
    state.countsSig = sig;
    for (const [rid, el] of rowEls) {
      const c = counts.get(rid);
      const meta = el.querySelector('.meta');
      if (!c) { if (meta.textContent) meta.textContent = ''; continue; }
      meta.innerHTML = (c.live ? '<span class="hot">' + c.live + ' en direct</span>' : '') +
        (c.off ? '<span class="off-count">' + c.off + ' estimé' + plural(c.off) + '</span>' : '');
    }
  }

  /* ------------------------------------------------------------- feed fetch */
  const livebox = document.getElementById('livebox');
  const liveState = document.getElementById('live-state');
  const statusCount = document.getElementById('status-count');
  const statusUpdated = document.getElementById('status-updated');
  const clockEl = document.getElementById('clock');
  const toastEl = document.getElementById('toast');

  let toastTimer = null;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
  }

  async function refresh() {
    try {
      const res = await fetch(FEED + (FEED.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = await res.arrayBuffer();
      const feed = parseFeed(buf);
      if (!feed.trips.length) throw new Error('flux vide');
      state.trips = feed.trips;
      state.rtIds = new Set(feed.trips.map((t) => t.id));
      state.ts = feed.timestamp || Math.floor(Date.now() / 1000);
      state.lastFetch = Date.now();
      state.ok = true;
      livebox.classList.remove('is-stale');
      liveState.textContent = 'en direct';
      buildTodayTrips(false);
      renderDetail(true);
      updateFrame();
      updateStatus();
    } catch (err) {
      state.ok = false;
      livebox.classList.add('is-stale');
      liveState.textContent = navigator.onLine ? 'reconnexion' : 'hors ligne';
      updateStatus();
      if (!state.lastFetch) toast('Flux temps réel indisponible — horaires théoriques affichés.');
    }
  }

  function updateStatus() {
    if (!state.ok) {
      statusCount.textContent = 'flux indisponible';
      statusUpdated.textContent = 'le temps réel est injoignable, horaires théoriques affichés';
      return;
    }
    let live = 0;
    let off = 0;
    for (const p of state.positions.values()) {
      if (state.route && p.trip.rid !== state.route) continue;
      if (p.live) live++; else off++;
    }
    statusCount.innerHTML = '<span class="sb-live"><i></i>' + live + ' en direct</span>' +
      '<span class="sb-est"><i></i>' + off + ' estimé' + plural(off) + '</span>';
    const age = Math.round((Date.now() - state.lastFetch) / 1000);
    statusUpdated.textContent = 'flux reçu à ' + hhmm(state.ts) + ', il y a ' + age + ' s';
  }

  /* ---------------------------------------------------------------- search */
  const searchInput = document.getElementById('stop-search');
  const searchResults = document.getElementById('search-results');
  const stopSearch = STOPS.map((s, i) => ({ i, s, n: norm(s.name) }));

  function runSearch(q) {
    const nq = norm(q.trim());
    if (nq.length < 2) {
      searchResults.hidden = true;
      searchResults.innerHTML = '';
      return;
    }
    const stops = stopSearch.filter((e) => e.n.includes(nq)).slice(0, 7);
    const routes = ROUTES.filter((r) => norm(r.short).includes(nq) || norm(r.long).includes(nq)).slice(0, 4);
    let html = '';
    for (const e of stops) {
      const lines = routesServingStop(e.i).map((r) => esc(r.short)).join(' · ');
      html += '<button type="button" class="sr-item" data-stop="' + e.i + '"><div class="sr-name">' + esc(e.s.name) + '</div><div class="sr-meta">' + (lines || 'arrêt') + '</div></button>';
    }
    for (const r of routes) {
      html += '<button type="button" class="sr-item" data-line="' + r.id + '"><div class="sr-name">Ligne ' + esc(r.short) + ' · ' + esc(r.long.replace(/\s*<->\s*/g, ' ↔ ')) + '</div><div class="sr-meta">ligne</div></button>';
    }
    if (!html) html = '<div class="sr-empty">Aucun résultat.</div>';
    searchResults.innerHTML = html;
    searchResults.hidden = false;
    searchResults.querySelectorAll('[data-stop]').forEach((el) =>
      el.addEventListener('click', () => { selectStop(Number(el.dataset.stop)); closeSearch(); }));
    searchResults.querySelectorAll('[data-line]').forEach((el) =>
      el.addEventListener('click', () => { selectRoute(el.dataset.line); closeSearch(); }));
  }
  function closeSearch() {
    searchResults.hidden = true;
    searchInput.value = '';
  }

  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(searchInput.value), 90);
  });
  searchInput.addEventListener('focus', () => {
    if (searchInput.value.trim().length >= 2) runSearch(searchInput.value);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search')) searchResults.hidden = true;
  });

  /* ------------------------------------------------------------- deep links */
  function syncUrl() {
    try {
      const p = new URLSearchParams();
      if (state.boardStop != null) p.set('panneau', STOPS[state.boardStop].id);
      else if (state.statsOpen) p.set('stats', '1');
      else {
        if (state.route) p.set('ligne', state.route);
        if (state.stop != null) p.set('arret', STOPS[state.stop].id);
      }
      const q = p.toString();
      history.replaceState(null, '', q ? '?' + q : location.pathname);
    } catch (_) { /* file:// */ }
  }
  function applyDeepLink() {
    const qs = new URLSearchParams(location.search);
    const pq = qs.get('panneau');
    if (pq != null) {
      const si = STOP_INDEX.get(pq);
      if (si != null) { openBoard(si); return; }
    }
    if (qs.get('stats') != null) { openStats(); return; }
    const lq = qs.get('ligne');
    if (lq) {
      const r = ROUTES.find((x) => x.id === lq) || ROUTES.find((x) => x.short.toLowerCase() === lq.toLowerCase());
      if (r) { selectRoute(r.id); return; }
    }
    const aq = qs.get('arret');
    if (aq != null) {
      const si = STOP_INDEX.get(aq);
      if (si != null) selectStop(si);
    }
  }

  /* ---------------------------------------------------------- panneau départs */
  const board = document.getElementById('board');
  const boardName = document.getElementById('board-name');
  const boardSub = document.getElementById('board-sub');
  const boardLines = document.getElementById('board-lines');
  const boardTime = document.getElementById('board-time');
  const boardList = document.getElementById('board-list');

  function openBoard(si) {
    if (si == null) return;
    if (state.statsOpen) closeStats();
    state.boardStop = si;
    const s = STOPS[si];
    boardName.textContent = s.name;
    const routesHere = routesServingStop(si);
    boardLines.innerHTML = routesHere.map((r) => '<span class="badge" style="background:' + r.color + ';color:' + inkOn(r) + '">' + esc(r.short) + '</span>').join('');
    board.hidden = false;
    renderBoard();
    syncUrl();
  }

  function closeBoard() {
    if (state.boardStop == null) return;
    state.boardStop = null;
    board.hidden = true;
    syncUrl();
  }

  function renderBoard() {
    if (state.boardStop == null) return;
    const si = state.boardStop;
    boardTime.textContent = clockFmt.format(new Date());
    const routesHere = routesServingStop(si);
    boardSub.textContent = routesHere.length ? 'Lignes ' + routesHere.map((r) => r.short).join(' · ') : 'Arrêt du réseau';
    const deps = departuresAt(si);
    if (!deps.length) {
      boardList.innerHTML = '<div class="board-empty">Aucun départ annoncé pour le moment.</div>';
      return;
    }
    boardList.innerHTML = deps.map((d) => {
      const r = ROUTE_BY_ID.get(d.rid);
      return '<div class="board-row">' +
        '<span class="dot ' + (d.live ? 'live' : 'est') + '" title="' + (d.live ? 'temps réel' : 'estimation') + '"></span>' +
        '<span class="badge sm" style="background:' + r.color + ';color:' + inkOn(r) + '">' + esc(r.short) + '</span>' +
        '<span class="dest">' + esc(d.dest) + '</span>' +
        '<span class="when">' + d.time + '</span>' +
        '<span class="eta ' + (d.etaCls || '') + '">' + d.eta + '</span>' +
        '</div>';
    }).join('');
  }

  document.getElementById('board-close').addEventListener('click', closeBoard);
  document.getElementById('board-copy').addEventListener('click', async () => {
    const url = new URL(location.href);
    url.search = '?panneau=' + encodeURIComponent(STOPS[state.boardStop].id);
    try {
      await navigator.clipboard.writeText(url.href);
      toast('Lien du panneau copié.');
    } catch (_) {
      toast(url.href);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (state.boardStop != null) closeBoard();
    else if (state.statsOpen) closeStats();
  });

  /* --------------------------------------------------------- état du réseau */
  const stats = document.getElementById('stats');
  const statsKpis = document.getElementById('stats-kpis');
  const statsBar = document.getElementById('stats-bar');
  const statsLegend = document.getElementById('stats-legend');
  const statsTbody = document.getElementById('stats-tbody');
  const statsUpdated = document.getElementById('stats-updated');
  const statsCount = document.getElementById('stats-count');

  const avg = (a) => a.reduce((sum, x) => sum + x, 0) / a.length;
  function fmtDelay(sec) {
    if (sec == null) return '—';
    const m = sec / 60;
    const sign = m > 0.05 ? '+' : '';
    return sign + m.toFixed(1).replace('.', ',') + ' min';
  }
  function delayClass(sec) {
    if (sec == null) return '';
    if (sec <= 60) return 'delay-ok';
    if (sec <= 300) return 'delay-warn';
    return 'delay-bad';
  }

  function computeStats() {
    const nowSec = Date.now() / 1000;
    let liveN = 0;
    let offlineN = 0;
    const delays = [];
    const byRoute = new Map();
    for (const p of state.positions.values()) {
      let r = byRoute.get(p.trip.rid);
      if (!r) { r = { rid: p.trip.rid, live: 0, off: 0, delays: [] }; byRoute.set(p.trip.rid, r); }
      if (!p.live) { r.off++; offlineN++; continue; }
      r.live++;
      liveN++;
      const ns = nextStopOf(p.trip, nowSec);
      let d = ns && ns.delay != null ? ns.delay : null;
      if (d == null) {
        const ds = p.trip.stus.map((s) => s.delay).filter((x) => x != null);
        if (ds.length) d = avg(ds);
      }
      if (d != null) { delays.push(d); r.delays.push(d); }
    }
    const total = liveN + offlineN;
    const mean = delays.length ? avg(delays) : null;
    const sorted = [...delays].sort((a, b) => a - b);
    const median = sorted.length
      ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
      : null;
    const bucket = { early: 0, ontime: 0, slight: 0, late: 0 };
    for (const d of delays) {
      if (d < -60) bucket.early++;
      else if (d <= 60) bucket.ontime++;
      else if (d <= 300) bucket.slight++;
      else bucket.late++;
    }
    const routes = [...byRoute.values()].map((r) => ({
      ...r,
      total: r.live + r.off,
      cov: r.live + r.off ? (r.live / (r.live + r.off)) * 100 : 0,
      mean: r.delays.length ? avg(r.delays) : null,
    }));
    routes.sort((a, b) => {
      if (a.mean == null && b.mean == null) return b.total - a.total;
      if (a.mean == null) return 1;
      if (b.mean == null) return -1;
      return b.mean - a.mean;
    });
    return {
      live: liveN,
      offline: offlineN,
      total,
      coverage: total ? (liveN / total) * 100 : 0,
      mean,
      median,
      bucket,
      vals: delays.length,
      routes,
    };
  }

  function renderStats() {
    if (!state.statsOpen) return;
    const s = computeStats();
    statsUpdated.textContent = 'à ' + clockFmt.format(new Date());
    const pct = (n) => (s.vals ? Math.round((n / s.vals) * 100) : 0);
    statsKpis.innerHTML =
      '<div class="kpi"><div class="kpi-label">Bus en direct</div><div class="kpi-val">' + s.live + '<span>/ ' + s.total + '</span></div><div class="kpi-sub">véhicules en circulation</div></div>' +
      '<div class="kpi"><div class="kpi-label">Couverture temps réel</div><div class="kpi-val">' + Math.round(s.coverage) + '<span>%</span></div><div class="kpi-sub">' + s.offline + ' bus sans temps réel</div></div>' +
      '<div class="kpi"><div class="kpi-label">Retard moyen</div><div class="kpi-val">' + fmtDelay(s.mean) + '</div><div class="kpi-sub">médiane ' + fmtDelay(s.median) + ' · au prochain arrêt</div></div>' +
      '<div class="kpi"><div class="kpi-label">À l\'heure</div><div class="kpi-val">' + pct(s.bucket.ontime) + '<span>%</span></div><div class="kpi-sub">moins de 1 min de retard</div></div>';

    const segs = [
      { cls: 'early', label: 'En avance', n: s.bucket.early },
      { cls: 'ontime', label: 'À l\'heure', n: s.bucket.ontime },
      { cls: 'slight', label: 'Léger retard (1–5 min)', n: s.bucket.slight },
      { cls: 'late', label: 'Retard > 5 min', n: s.bucket.late },
    ];
    statsBar.innerHTML = segs.map((x) => '<span class="seg ' + x.cls + '" style="width:' + (s.vals ? (x.n / s.vals) * 100 : 0) + '%"></span>').join('');
    statsLegend.innerHTML = segs.map((x) => '<span><i class="seg ' + x.cls + '"></i>' + x.label + ' <b>' + pct(x.n) + ' %</b></span>').join('');

    const wrap = statsTbody.closest('.stats-table-wrap');
    const keepScroll = wrap ? wrap.scrollTop : 0;
    statsTbody.innerHTML = s.routes.map((r) => {
      const route = ROUTE_BY_ID.get(r.rid);
      return '<tr>' +
        '<td><span class="badge" style="background:' + route.color + ';color:' + inkOn(route) + '">' + esc(route.short) + '</span></td>' +
        '<td>' + r.live + ' / ' + r.total + '</td>' +
        '<td><span class="mini"><i style="width:' + r.cov + '%"></i></span>' + Math.round(r.cov) + ' %</td>' +
        '<td class="' + delayClass(r.mean) + '">' + fmtDelay(r.mean) + '</td>' +
        '</tr>';
    }).join('');

    if (wrap) wrap.scrollTop = keepScroll;
    const covered = s.routes.filter((r) => r.live > 0).length;
    statsCount.textContent = s.live + ' bus en direct · ' + s.offline + ' estimé' + plural(s.offline) + ' · ' + covered + ' lignes couvertes';
  }

  function openStats() {
    if (state.boardStop != null) closeBoard();
    state.statsOpen = true;
    stats.hidden = false;
    renderStats();
    syncUrl();
  }
  function closeStats() {
    if (!state.statsOpen) return;
    state.statsOpen = false;
    stats.hidden = true;
    syncUrl();
  }

  document.getElementById('stats-toggle').addEventListener('click', () => {
    if (state.statsOpen) closeStats(); else openStats();
  });
  document.getElementById('stats-close').addEventListener('click', closeStats);
  document.getElementById('stats-copy').addEventListener('click', async () => {
    const url = new URL(location.href);
    url.search = '?stats=1';
    try {
      await navigator.clipboard.writeText(url.href);
      toast('Lien des statistiques copié.');
    } catch (_) {
      toast(url.href);
    }
  });

  /* ------------------------------------------------------------------- UI */
  const linesPanel = document.querySelector('.lines-panel');
  const linesToggle = document.getElementById('lines-toggle');
  function collapseLines() {
    linesPanel.classList.add('is-collapsed');
    linesToggle.setAttribute('aria-expanded', 'false');
    linesToggle.textContent = 'Afficher';
  }
  linesToggle.addEventListener('click', () => {
    const collapsed = linesPanel.classList.toggle('is-collapsed');
    linesToggle.setAttribute('aria-expanded', String(!collapsed));
    linesToggle.textContent = collapsed ? 'Afficher' : 'Réduire';
  });

  const uiToggle = document.getElementById('ui-toggle');
  function applyUiButton() {
    const hidden = document.body.classList.contains('ui-hidden');
    uiToggle.setAttribute('aria-pressed', String(hidden));
    uiToggle.setAttribute('aria-label', hidden ? 'Afficher l’interface' : 'Masquer l’interface');
    uiToggle.title = hidden ? 'Afficher l’interface' : 'Masquer l’interface';
  }
  uiToggle.addEventListener('click', () => {
    document.body.classList.toggle('ui-hidden');
    applyUiButton();
  });

  document.getElementById('detail-close').addEventListener('click', clearSelection);
  document.getElementById('reset-lines').addEventListener('click', () => {
    clearSelection();
    fitNetwork();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - state.lastFetch > REFRESH_MS) refresh();
  });

  /* ------------------------------------------------------------------ loop */
  let lastFrame = performance.now();

  function frame(ts) {
    const dt = Math.min(0.25, Math.max(0.001, (ts - lastFrame) / 1000));
    lastFrame = ts;
    if (!document.hidden && state.boardStop == null && !state.statsOpen) {
      if (state.trips.length) stepLive(dt, Date.now() / 1000);
      renderAcc += dt;
      const interval = state.follow ? 0.033 : 0.055;
      if (renderAcc >= interval && mapReady) {
        renderAcc = 0;
        updateFrame();
        if (state.follow) followCamera(parisNow().sec);
      }
    }
    requestAnimationFrame(frame);
  }

  function tick() {
    clockEl.textContent = clockFmt.format(new Date());
    if (state.boardStop != null) renderBoard();
    if (state.statsOpen) {
      stepLive(1, Date.now() / 1000);
      computeOffline(parisNow().sec);
      renderStats();
    }
    if (mapReady) {
      renderDetail(false);
      updateStatus();
    }
  }

  /* ------------------------------------------------------------------ boot */
  buildTodayTrips(true);
  buildLineList();
  renderLineRows();
  applyUiButton();
  if (isMobile) collapseLines();
  tick();
  setInterval(tick, 1000);
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  requestAnimationFrame(frame);
})();
