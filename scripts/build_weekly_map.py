#!/usr/bin/env python3
"""Build the privacy-safe homepage permit map data (src/data/weeklyMap.json).

Reads a weekly BuildOut Brief CSV (issues/YYYY-MM-DD-austin-commercial-permits.csv),
finds each permit's coordinates, and writes a small GeoJSON file that the homepage
map renders. Uses only the Python 3 standard library.

Coordinates come from the CSV's own latitude/longitude columns when present
(scripts/fetch_austin_permits.py appends them). For older CSVs without those
columns, or rows where they are blank, the script looks the permit up in the
City of Austin feed (Socrata 3syk-w9eu) by issue date + address (+ description).

Privacy rules for the public JSON:
  * No street addresses, contractor / GC names, contact or applicant names,
    phone numbers, emails, or permit numbers.
  * Only these feature properties: id, zip, area, scope, sqft, valueRange,
    issueDate, categories.
  * EVERY pin is moved 0.1-0.2 miles in a random direction. The direction and
    distance come from a SHA-256 hash of the permit's stable identity, so
    rebuilding the same CSV gives exactly the same pins.
  * Coordinates are rounded to 4 decimals (~11 m).

Usage:
    python3 scripts/build_weekly_map.py
    python3 scripts/build_weekly_map.py issues/2026-12-28-austin-commercial-permits.csv
    python3 scripts/build_weekly_map.py path/to.csv --output /tmp/weeklyMap.json

Filters (also documented in the JSON metadata):
  * Retail & Restaurants: scope mentions restaurant, retail, store, cafe, bar, etc.
  * Office & Industrial: scope mentions office, industrial, manufacturing,
    warehouse, lab, etc.
  * Large jobs: valuation $1M+ OR more than 10,000 sq ft.
  * $500K+: valuation $500K or more.
"""

import argparse
import csv
import hashlib
import json
import math
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ISSUES_DIR = ROOT / "issues"
DEFAULT_OUTPUT = ROOT / "src" / "data" / "weeklyMap.json"
API_URL = "https://data.austintexas.gov/resource/3syk-w9eu.json"
CSV_NAME_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})-austin-commercial-permits\.csv$")

OFFSET_MIN_MI = 0.1
OFFSET_MAX_MI = 0.2
EARTH_RADIUS_MI = 3958.7613
COORD_DECIMALS = 4
SCOPE_MAX_CHARS = 150
LARGE_SQFT = 10000
PLACEHOLDER_VALUES = {"", "0", "1", "5"}

# Austin-area ZIP codes -> a short area name for the popup ("area + ZIP").
ZIP_AREAS = {
    "78701": "Downtown",
    "78702": "East Austin",
    "78703": "West Austin / Tarrytown",
    "78704": "South Austin / Zilker",
    "78705": "West Campus / UT",
    "78712": "UT Campus",
    "78717": "Avery Ranch",
    "78719": "Austin-Bergstrom Airport",
    "78721": "East Austin",
    "78722": "Cherrywood",
    "78723": "Mueller / Windsor Park",
    "78724": "Northeast Austin",
    "78725": "East Austin / Hornsby Bend",
    "78726": "Four Points",
    "78727": "North Austin",
    "78728": "North Austin / Wells Branch",
    "78729": "Northwest Austin / Pond Springs",
    "78730": "River Place",
    "78731": "Northwest Hills",
    "78732": "Steiner Ranch",
    "78733": "West Austin / Barton Creek",
    "78734": "Lakeway",
    "78735": "Southwest Austin / Barton Creek",
    "78736": "Oak Hill",
    "78737": "Southwest Austin",
    "78738": "Lakeway / Bee Cave",
    "78739": "Circle C",
    "78741": "Riverside / East Riverside",
    "78742": "Southeast Austin",
    "78744": "Southeast Austin",
    "78745": "South Austin",
    "78746": "West Lake Hills / Rollingwood",
    "78747": "South Austin",
    "78748": "South Austin",
    "78749": "Southwest Austin",
    "78750": "Northwest Austin",
    "78751": "Hyde Park",
    "78752": "North Loop / Highland",
    "78753": "North Austin",
    "78754": "Northeast Austin / Harris Branch",
    "78756": "Brentwood / Rosedale",
    "78757": "Crestview / Brentwood",
    "78758": "North Austin",
    "78759": "Northwest Austin / Great Hills",
    "78613": "Cedar Park",
    "78617": "Del Valle",
    "78641": "Leander",
    "78653": "Manor",
    "78660": "Pflugerville",
    "78664": "Round Rock",
    "78681": "Round Rock",
}

RETAIL_RE = re.compile(
    r"\b(restaurants?|retail|stores?|shops?|confectionery|caf[eé]s?|coffee|bakery|bakeries|"
    r"bars?|kitchens?|mercantile|grocery|salons?|bookstores?|dining|food)\b",
    re.IGNORECASE,
)
OFFICE_INDUSTRIAL_RE = re.compile(
    r"\b(offices?|industrial|manufacturing|warehouses?|labs?|laboratory|laboratories|"
    r"admin|administrative|suites?|racking|distribution|flex)\b",
    re.IGNORECASE,
)

# Street suffixes. Case-sensitive on purpose: "sq. ft." must not look like "... SQ".
STREET_SUFFIX = (
    r"(?:ST|St|STREET|Street|RD|Rd|ROAD|Road|BLVD|Blvd|BOULEVARD|Boulevard|DR|Dr|DRIVE|Drive|"
    r"LN|Ln|LANE|Lane|HWY|Hwy|HIGHWAY|Highway|PKWY|Pkwy|AVE|Ave|AVENUE|Avenue|EXPY|Expy|CV|Cv|"
    r"TRL|Trl|CIR|Cir|WAY|Way|PL|Pl|CT|Ct|LOOP|Loop|TER|Ter)"
)
ADDRESS_RE = re.compile(
    r"\b\d{1,6}(?:\s+\d/\d)?\s+(?:(?:[NSEW]|North|South|East|West)\s+)?"
    r"(?:[A-Z0-9][A-Za-z0-9'.]*\s+){0,5}?" + STREET_SUFFIX + r"\b\.?(?:\s+(?:SVRD|NB|SB|EB|WB)\b)*"
    r"(?:\s+(?:BLDG|Building|UNIT|Unit|STE|Suite)\s*\.?\s*[A-Z0-9]+\b)*"
)
# Internal City notes such as "**VOID per Mark/Tom - AP 12/18/26**" (may name staff).
NOTE_RE = re.compile(r"\*\*.*?(?:\*\*|$)")
PERMIT_NO_RE = re.compile(r"\b(?:SP-)?\d{4}[-\s]\d{5,7}(?:\s*[A-Z]{2})?\b|\bSP-\d{4}-\d{4}[A-Z]?\b", re.IGNORECASE)
PHONE_RE = re.compile(r"\(?\b\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b")
EMAIL_RE = re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.]+\b")


def clean_text(value):
    return re.sub(r"\s+", " ", (value or "")).strip()


def norm(value):
    return clean_text(value).upper()


def to_number(value):
    try:
        return float(str(value).replace(",", "").replace("$", "").strip())
    except (TypeError, ValueError):
        return None


def newest_issue_csv():
    candidates = []
    if ISSUES_DIR.is_dir():
        for p in ISSUES_DIR.iterdir():
            m = CSV_NAME_RE.match(p.name)
            if m:
                candidates.append((m.group(1), p))
    if not candidates:
        raise SystemExit(f"error: no YYYY-MM-DD-austin-commercial-permits.csv files in {ISSUES_DIR}")
    return max(candidates)[1]


def issue_label_date(csv_path, rows):
    m = CSV_NAME_RE.match(Path(csv_path).name)
    if m:
        return date.fromisoformat(m.group(1))
    dates = sorted(r["issue_date"] for r in rows if r.get("issue_date"))
    return date.fromisoformat(dates[-1]) if dates else date.today()


def fetch_feed(since, until, timeout=60):
    """All commercial permits issued in [since, until) (YYYY-MM-DD)."""
    where = (
        f"permit_class_mapped='Commercial' AND issue_date >= '{since}T00:00:00'"
        f" AND issue_date < '{until}T00:00:00'"
    )
    rows, offset, page = [], 0, 5000
    while True:
        params = {"$where": where, "$order": "issue_date ASC, permit_number ASC", "$limit": page, "$offset": offset}
        url = f"{API_URL}?{urllib.parse.urlencode(params)}"
        req = urllib.request.Request(url, headers={"User-Agent": "BuildOutBrief/1.0 (getbuildoutbrief.com)"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            batch = json.load(resp)
        rows.extend(batch)
        if len(batch) < page:
            return rows
        offset += page


def feed_coords(row):
    lat = to_number(row.get("latitude") or (row.get("location") or {}).get("latitude"))
    lng = to_number(row.get("longitude") or (row.get("location") or {}).get("longitude"))
    if lat is None or lng is None or (lat == 0 and lng == 0):
        return None
    return lat, lng


def match_feed_row(csv_row, feed):
    """Find the feed record for a CSV row: permit number if the CSV has one,
    otherwise issue date + address, narrowed by description / building permit."""
    permit_no = clean_text(csv_row.get("permit_number"))
    if permit_no:
        hits = [f for f in feed if clean_text(f.get("permit_number")) == permit_no]
        if hits:
            return hits[0]
    addr = norm(csv_row.get("address"))
    day = (csv_row.get("issue_date") or "")[:10]
    hits = [
        f for f in feed
        if (f.get("issue_date") or "")[:10] == day
        and addr in (norm(f.get("permit_location")), norm(f.get("original_address1")))
    ]
    if not hits:  # tolerate a date mismatch: same address anywhere in the window
        hits = [f for f in feed if addr in (norm(f.get("permit_location")), norm(f.get("original_address1")))]
    if len(hits) > 1:
        desc = norm(csv_row.get("description"))
        by_desc = [f for f in hits if norm(f.get("description")) == desc]
        hits = by_desc or hits
    if len(hits) > 1:
        building = [f for f in hits if f.get("permit_type_desc") == "Building Permit"]
        hits = building or hits
    if len(hits) > 1:
        wc = norm(csv_row.get("work_class"))
        by_wc = [f for f in hits if norm(f.get("work_class")) == wc]
        hits = by_wc or hits
    return hits[0] if hits else None


def valuation_number(raw):
    raw = clean_text(raw)
    n = to_number(raw)
    if n is None or raw in PLACEHOLDER_VALUES or n <= 5:
        return None
    return n


def value_range(raw):
    n = valuation_number(raw)
    if n is None:
        return "Not listed"
    if n >= 1_000_000:
        return "$1M+"
    if n >= 500_000:
        return "$500K–$1M"
    if n >= 250_000:
        return "$250K–$500K"
    return "Under $250K"


def make_scope(row):
    """Short public scope text: the description with permit numbers, phone
    numbers, emails and street addresses removed, trimmed to a sentence."""
    desc = clean_text(NOTE_RE.sub(" ", row.get("description") or ""))
    desc = re.sub(r"^ePlan:\s*[^-]*?-\s*", "", desc, flags=re.IGNORECASE)
    desc = PERMIT_NO_RE.sub("", desc)
    desc = PHONE_RE.sub("", desc)
    desc = EMAIL_RE.sub("", desc)
    desc = ADDRESS_RE.sub("", desc)
    desc = re.sub(r"\s+", " ", desc).strip(" -;,.")
    if not desc:
        desc = f"{clean_text(row.get('work_class')) or 'Commercial'} permit"
    if len(desc) > SCOPE_MAX_CHARS:
        cut = desc[:SCOPE_MAX_CHARS]
        sentence = re.search(r"^(.+?[.!?])\s", cut)
        if sentence and len(sentence.group(1)) >= 40:
            desc = sentence.group(1)
        else:
            desc = cut.rsplit(" ", 1)[0].rstrip(" -;,.") + "…"
    return desc[0].upper() + desc[1:]


def categories_for(row, scope):
    text = f"{scope} {row.get('description') or ''}"
    cats = []
    if RETAIL_RE.search(text):
        cats.append("retail")
    if OFFICE_INDUSTRIAL_RE.search(text):
        cats.append("office")
    return cats


def area_for(zip_code, feed_row):
    if zip_code in ZIP_AREAS:
        return ZIP_AREAS[zip_code]
    district = clean_text((feed_row or {}).get("council_district"))
    if district:
        return f"Council District {district}"
    return "Austin area"


def stable_key(row, feed_row):
    if feed_row and feed_row.get("permit_number"):
        return "permit:" + clean_text(feed_row["permit_number"])
    return "row:" + "|".join(norm(row.get(k)) for k in ("issue_date", "address", "description", "sqft"))


def offset_point(lat, lng, key):
    """Move a point 0.1-0.2 mi in a hash-seeded direction. Returns the rounded
    offset coordinate, re-rolling deterministically if rounding pushes the
    distance outside the 0.1-0.2 mi band."""
    digest = hashlib.sha256(("buildout-brief-map-v1|" + key).encode()).digest()
    for attempt in range(50):
        h = hashlib.sha256(digest + bytes([attempt])).digest()
        u1 = int.from_bytes(h[:8], "big") / 2**64
        u2 = int.from_bytes(h[8:16], "big") / 2**64
        dist = OFFSET_MIN_MI + u1 * (OFFSET_MAX_MI - OFFSET_MIN_MI)
        bearing = u2 * 2 * math.pi
        ang = dist / EARTH_RADIUS_MI
        lat1, lng1 = math.radians(lat), math.radians(lng)
        lat2 = math.asin(math.sin(lat1) * math.cos(ang) + math.cos(lat1) * math.sin(ang) * math.cos(bearing))
        lng2 = lng1 + math.atan2(
            math.sin(bearing) * math.sin(ang) * math.cos(lat1),
            math.cos(ang) - math.sin(lat1) * math.sin(lat2),
        )
        olat, olng = round(math.degrees(lat2), COORD_DECIMALS), round(math.degrees(lng2), COORD_DECIMALS)
        moved = haversine_mi(lat, lng, olat, olng)
        if OFFSET_MIN_MI <= moved <= OFFSET_MAX_MI:
            return olat, olng, moved
    raise RuntimeError("could not place offset within range")


def haversine_mi(lat1, lng1, lat2, lng2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_MI * math.asin(math.sqrt(a))


def fmt_day(d):
    return f"{d.strftime('%b')} {d.day}"


def build(csv_path, output):
    csv_path = Path(csv_path)
    with csv_path.open(newline="", encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    if not rows:
        raise SystemExit(f"error: {csv_path} has no rows")

    # Look up the feed when any row lacks CSV coordinates, and to get a stable
    # permit identity for the offset seed.
    dates = sorted((r.get("issue_date") or "")[:10] for r in rows if r.get("issue_date"))
    feed = []
    feed_error = None
    try:
        since = (date.fromisoformat(dates[0]) - timedelta(days=3)).isoformat()
        until = (date.fromisoformat(dates[-1]) + timedelta(days=4)).isoformat()
        feed = fetch_feed(since, until)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ValueError) as exc:
        feed_error = str(exc)

    located, dropped, from_csv, from_feed = [], [], 0, 0
    for row in rows:
        feed_row = match_feed_row(row, feed) if feed else None
        lat, lng = to_number(row.get("latitude")), to_number(row.get("longitude"))
        source = "csv"
        if lat is None or lng is None:
            coords = feed_coords(feed_row) if feed_row else None
            if coords:
                lat, lng = coords
                source = "feed"
        if lat is None or lng is None:
            dropped.append(row)
            continue
        if source == "csv":
            from_csv += 1
        else:
            from_feed += 1
        located.append((row, feed_row, lat, lng))

    if dropped and feed_error:
        print(f"warning: city feed lookup failed ({feed_error}); rows without CSV coordinates were dropped", file=sys.stderr)

    # Stable order -> stable sequential ids.
    located.sort(key=lambda t: (t[0].get("issue_date") or "", stable_key(t[0], t[1])))

    features, distances = [], []
    for i, (row, feed_row, lat, lng) in enumerate(located, start=1):
        olat, olng, moved = offset_point(lat, lng, stable_key(row, feed_row))
        distances.append(moved)
        zip_code = clean_text(row.get("zip"))[:5]
        sqft = to_number(row.get("sqft"))
        scope = make_scope(row)
        features.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [olng, olat]},
            "properties": {
                "id": f"p{i:02d}",
                "zip": zip_code,
                "area": area_for(zip_code, feed_row),
                "scope": scope,
                "sqft": int(round(sqft)) if sqft else None,
                "valueRange": value_range(row.get("valuation")),
                "issueDate": (row.get("issue_date") or "")[:10],
                "categories": categories_for(row, scope),
            },
        })

    label_date = issue_label_date(csv_path, rows)
    total_sqft = int(round(sum(to_number(r.get("sqft")) or 0 for r in rows)))
    issued_from = dates[0] if dates else ""
    issued_to = dates[-1] if dates else ""
    meta = {
        "sourceCsv": csv_path.name,
        "weekOf": label_date.isoformat(),
        "weekLabel": f"Week of {fmt_day(label_date)}, {label_date.year}",
        "issuedFrom": issued_from,
        "issuedTo": issued_to,
        "permitCount": len(rows),
        "mappedCount": len(features),
        "droppedNoCoordinates": len(dropped),
        "totalSqft": total_sqft,
        "coordinatesFromCsv": from_csv,
        "coordinatesFromFeed": from_feed,
        "offsetMiles": {"min": OFFSET_MIN_MI, "max": OFFSET_MAX_MI},
        "filters": {
            "retail": "Retail & Restaurants: scope mentions restaurant, retail, store, shop, cafe, bar, kitchen, etc.",
            "office": "Office & Industrial: scope mentions office, suite, industrial, manufacturing, warehouse, lab, etc.",
            "large": f"Large jobs: valuation $1M+ or more than {LARGE_SQFT:,} sq ft.",
            "value500k": "Valuation $500K or more.",
        },
    }
    out = {"type": "FeatureCollection", "meta": meta, "features": features}
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(f"Source: {csv_path} ({len(rows)} permits, {meta['weekLabel']}, issued {issued_from} to {issued_to})")
    print(f"Mapped: {len(features)} (coords from CSV: {from_csv}, from city feed: {from_feed}); dropped for missing coordinates: {len(dropped)}")
    print(f"Total sq ft (all {len(rows)} CSV rows): {total_sqft:,}")
    if distances:
        print(f"Offset distance from true location: min {min(distances):.4f} mi, max {max(distances):.4f} mi")
    print(f"Wrote {output}")
    return out


def main(argv=None):
    p = argparse.ArgumentParser(description="Build src/data/weeklyMap.json for the homepage permit map.")
    p.add_argument("csv", nargs="?", help="Weekly CSV (default: newest issues/YYYY-MM-DD-austin-commercial-permits.csv).")
    p.add_argument("--output", default=str(DEFAULT_OUTPUT), help="Destination JSON path.")
    args = p.parse_args(argv)
    csv_path = Path(args.csv) if args.csv else newest_issue_csv()
    if not csv_path.is_file():
        print(f"error: CSV not found: {csv_path}", file=sys.stderr)
        return 1
    build(csv_path, args.output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
