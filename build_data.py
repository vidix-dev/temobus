#!/usr/bin/env python3
"""Construit data.js (données GTFS TeMo'b compactes) pour la carte temps réel."""
import csv, json, math, os, sys
from collections import defaultdict, Counter

BASE = os.path.dirname(os.path.abspath(__file__))
GTFS = os.path.join(BASE, "data", "gtfs")
OUT = os.path.join(BASE, "data.js")
FEED = "https://proxy.transport.data.gouv.fr/resource/fluo-temob-thionville-gtfs-rt"

def read(name):
    with open(os.path.join(GTFS, name), encoding="utf-8-sig", newline="") as fh:
        return list(csv.DictReader(fh))

# --- routes -----------------------------------------------------------------
routes = []
for r in read("routes.txt"):
    routes.append({
        "id": r["route_id"],
        "short": r["route_short_name"].strip().strip('"'),
        "long": r["route_long_name"].strip().strip('"'),
        "color": ("#" + r["route_color"].strip()).upper() if r.get("route_color") else "#666666",
        "text": ("#" + r["route_text_color"].strip()).upper() if r.get("route_text_color") else "#FFFFFF",
        "type": int(r["route_type"] or 3),
    })
route_index = {r["id"]: i for i, r in enumerate(routes)}

# --- stops ------------------------------------------------------------------
stops = []
stop_index = {}
for s in read("stops.txt"):
    if s.get("location_type", "0").strip() not in ("", "0"):
        continue
    stop_index[s["stop_id"]] = len(stops)
    stops.append({
        "id": s["stop_id"],
        "name": s["stop_name"].strip(),
        "lat": round(float(s["stop_lat"]), 6),
        "lon": round(float(s["stop_lon"]), 6),
        "code": s.get("stop_code", "").strip(),
    })

# --- shapes (simplification Douglas-Peucker puis encodage polyline) ---------
def dist_m(a, b):
    R = 6371000.0
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    dlat, dlon = lat2 - lat1, lon2 - lon1
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))

def seg_dist(p, a, b):
    # distance point->segment en projection équirectangulaire locale (m)
    k = math.cos(math.radians(p[0]))
    ax, ay = (a[1] - p[1]) * k, a[0] - p[0]
    bx, by = (b[1] - p[1]) * k, b[0] - p[0]
    dx, dy = bx - ax, by - ay
    ln = dx * dx + dy * dy
    if ln == 0:
        return math.hypot(ax, ay) * 111320
    t = max(0.0, min(1.0, -(ax * dx + ay * dy) / ln))
    return math.hypot(ax + t * dx, ay + t * dy) * 111320

def dp(pts, tol):
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        best, idx = -1.0, -1
        for k in range(i + 1, j):
            d = seg_dist(pts[k], pts[i], pts[j])
            if d > best:
                best, idx = d, k
        if best > tol and idx > 0:
            keep[idx] = True
            stack.append((i, idx))
            stack.append((idx, j))
    return [p for p, k in zip(pts, keep) if k]

def encode_polyline(pts, precision=5):
    factor = 10 ** precision
    out, prev = [], [0, 0]
    for lat, lon in pts:
        for i, v in enumerate((lat, lon)):
            iv = int(round(v * factor))
            delta = iv - prev[i]
            prev[i] = iv
            delta <<= 1
            if delta < 0:
                delta = ~delta
            chunk = ""
            while delta >= 0x20:
                chunk += chr((0x20 | (delta & 0x1F)) + 63)
                delta >>= 5
            chunk += chr(delta + 63)
            out.append(chunk)
    return "".join(out)

shapes_raw = defaultdict(list)
for r in read("shapes.txt"):
    shapes_raw[r["shape_id"]].append(
        (int(r["shape_pt_sequence"]), float(r["shape_pt_lat"]), float(r["shape_pt_lon"]))
    )
shapes = []
shape_index = {}
raw_pts = simp_pts = 0
for sid, pts in shapes_raw.items():
    pts.sort(key=lambda x: x[0])
    co = [(round(p[1], 6), round(p[2], 6)) for p in pts]
    # retire les doublons consécutifs
    ded = [co[0]]
    for p in co[1:]:
        if p != ded[-1]:
            ded.append(p)
    simp = dp(ded, 4.0)
    raw_pts += len(ded); simp_pts += len(simp)
    shape_index[sid] = len(shapes)
    shapes.append(encode_polyline(simp))

# --- calendrier -------------------------------------------------------------
DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
services = []
service_index = {}
for c in read("calendar.txt"):
    service_index[c["service_id"]] = len(services)
    mask = sum(1 << i for i, d in enumerate(DAYS) if c[d].strip() == "1")
    services.append([mask, c["start_date"], c["end_date"]])
exceptions = defaultdict(list)
for e in read("calendar_dates.txt"):
    idx = service_index.get(e["service_id"])
    if idx is not None:
        exceptions[e["date"]].append([idx, int(e["exception_type"])])

def tsec(v):
    h, m, x = map(int, v.split(":"))
    return h * 3600 + m * 60 + x

B36 = "0123456789abcdefghijklmnopqrstuvwxyz"

def b36(n):
    n = int(n)
    if n <= 0:
        return "0"
    out = ""
    while n:
        out = B36[n % 36] + out
        n //= 36
    return out

def enc_stops(flat):
    parts = []
    for i in range(0, len(flat), 3):
        si, arr, dep = flat[i], flat[i + 1], flat[i + 2]
        parts.append(b36(si) + "." + b36(arr) + "." + b36(max(0, dep - arr)))
    return ",".join(parts)

# --- trips ------------------------------------------------------------------
trips = read("trips.txt")
trip_shape = {}
trip_meta = {}
headsigns = defaultdict(Counter)
route_stops = defaultdict(set)
shape_use = defaultdict(Counter)
for t in trips:
    rid = t["route_id"]
    sid = t["shape_id"]
    if sid not in shape_index:
        continue
    trip_shape[t["trip_id"]] = shape_index[sid]
    shape_use[(rid, int(t["direction_id"] or 0))][shape_index[sid]] += 1
    trip_meta[t["trip_id"]] = (route_index.get(rid, -1), int(t["direction_id"] or 0))
    hs = t["trip_headsign"].strip()
    if hs:
        headsigns[(rid, int(t["direction_id"] or 0))][hs] += 1

# stops desservis par ligne + terminus réels (via stop_times)
stop_names = {s["stop_id"]: s["stop_name"].strip() for s in read("stops.txt")}
trip_route = {t["trip_id"]: t["route_id"] for t in trips}
trip_dir = {t["trip_id"]: int(t["direction_id"] or 0) for t in trips}
last_stop = {}
trip_seq = defaultdict(list)
for st in read("stop_times.txt"):
    tid = st["trip_id"]
    seq = int(st["stop_sequence"])
    sid = stop_index.get(st["stop_id"])
    rid = trip_route.get(tid)
    if sid is not None and rid is not None:
        route_stops[rid].add(sid)
    if tid not in last_stop or seq > last_stop[tid][0]:
        last_stop[tid] = (seq, st["stop_id"])
    if sid is not None:
        trip_seq[tid].append((seq, sid, tsec(st["arrival_time"]), tsec(st["departure_time"])))

trip_stops = {}
for tid, rows in trip_seq.items():
    rows.sort()
    flat = []
    for _, si, arr, dep in rows:
        flat.extend((si, arr, dep))
    trip_stops[tid] = flat

# --- horaires théoriques (tous services confondus) --------------------------
schedule = {}
for t in trips:
    tid = t["trip_id"]
    sid = t["service_id"]
    if tid in trip_shape and sid in service_index and tid in trip_stops:
        schedule[tid] = [
            route_index[t["route_id"]],
            trip_dir[tid],
            trip_shape[tid],
            service_index[sid],
            enc_stops(trip_stops[tid]),
        ]

destinations = defaultdict(Counter)
origins = defaultdict(Counter)
for t in trips:
    tid = t["trip_id"]
    if tid not in last_stop:
        continue
    key = (t["route_id"], trip_dir[tid])
    last_name = stop_names.get(last_stop[tid][1])
    if last_name:
        destinations[key][last_name] += 1

stop_routes = defaultdict(set)
for rid, sset in route_stops.items():
    for si in sset:
        stop_routes[si].add(rid)
for i, s in enumerate(stops):
    s["routes"] = sorted(stop_routes[i])

payload = {
    "meta": {
        "network": "TeMo'b",
        "operator": "Keolis Thionville Fensch",
        "feed": FEED,
        "built": __import__("datetime").date.today().isoformat(),
        "center": [49.3582, 6.1683],
        "bbox": [49.28, 5.91, 49.51, 6.35],
    },
    "routes": routes,
    "stops": stops,
    "shapes": shapes,
    "trips": {tid: [si, trip_meta[tid][1], trip_meta[tid][0]] for tid, si in trip_shape.items()},
    "headsigns": {f"{rid}|{d}": c.most_common(1)[0][0] for (rid, d), c in headsigns.items()},
    "dest": {f"{rid}|{d}": c.most_common(1)[0][0] for (rid, d), c in destinations.items()},
    "routeStops": {rid: sorted(s) for rid, s in route_stops.items()},
    "routeShapes": {f"{rid}|{d}": c.most_common(1)[0][0] for (rid, d), c in shape_use.items()},
    "services": services,
    "exceptions": dict(exceptions),
    "schedule": schedule,
}

with open(OUT, "w", encoding="utf-8") as fh:
    fh.write("/* Données GTFS TeMo'b — générées le %s — source transport.data.gouv.fr (Licence Ouverte) */\n" % payload["meta"]["built"])
    fh.write("window.TEMOB_DATA = ")
    json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
    fh.write(";\n")

print(f"routes={len(routes)} stops={len(stops)} shapes={len(shapes)} trips={len(trip_shape)}")
print(f"points tracés: {raw_pts} -> {simp_pts}")
print(f"data.js: {os.path.getsize(OUT)/1024:.0f} Ko")
