#!/usr/bin/env python3
"""Build the privacy-safe homepage permit map data (src/data/weeklyMap.json).

Reads a weekly BuildOut Brief CSV (issues/YYYY-MM-DD-austin-commercial-permits.csv),
finds each permit's coordinates, and writes a small GeoJSON file that the homepage
map renders. Uses only the Python 3 standard library.

Coordinates come from the CSV's own latitude/longitude columns when present
(scripts/fetch_austin_permits.py appends them). For older CSVs without those
columns, or rows where they are blank, the script looks the permit up in the
City of Austin feed (Socrata 3syk-w9eu) by issue date + address (+ description).

If a permit has no coordinates in the CSV or the City feed, its street address is
geocoded with the free U.S. Census Geocoder (no key). If that also fails, the
script uses the nearest house number on the same street in the City feed as an
approximation and logs it. If nothing qualifies, the permit is dropped and a
warning is printed. Geocodes are cached in
issues/.geocode-cache.json (untracked; never deployed).

Privacy rules for the public JSON:
  * No street addresses, contractor / GC names, contact or applicant names,
    phone numbers, emails, or permit numbers.
  * Only these feature properties: id, zip, area, scope, sqft, valueRange,
    issueDate, categories.
  * Scope is a generic description built from work class + keyword rules
    (see make_scope); site, tenant, school and facility names and suite/unit
    numbers are never copied from the permit description.
  * EVERY pin is moved in a random direction: 0.1-0.2 miles for coordinates from
    the CSV or the City feed, and 0.18-0.28 miles for Census-geocoded or
    same-street-approximated coordinates to allow for geocoding error. The
    direction and distance come from a SHA-256 hash of the permit's stable
    identity, so rebuilding the same CSV gives exactly the same pins.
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
APPROX_OFFSET_MIN_MI = 0.18
APPROX_OFFSET_MAX_MI = 0.28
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


CENSUS_URL = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress"
# Cache lives in issues/ (untracked, never deployed). Delete it to force fresh lookups.
GEOCACHE_PATH = ISSUES_DIR / ".geocode-cache.json"
UNIT_RE = re.compile(
    r"\s+(?:(?:UNIT|STE|SUITE|APT|BLDG|BUILDING|RM|ROOM|FL|FLR|FLOOR)\b\.?\s*\#?\s*[A-Z0-9-]*|\#\s*[A-Z0-9-]+)\s*$",
    re.IGNORECASE,
)
SERVICE_ROAD_RE = re.compile(r"\s+(?:SVRD|SERVICE\s+RD)\b(?:\s+(?:NB|SB|EB|WB))?\s*$", re.IGNORECASE)
DIRECTION_RE = re.compile(r"\s+(?:NB|SB|EB|WB)\s*$", re.IGNORECASE)


def load_geocache():
    try:
        return json.loads(GEOCACHE_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_geocache(cache):
    try:
        GEOCACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        GEOCACHE_PATH.write_text(json.dumps(cache, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    except OSError as exc:
        print(f"warning: could not write geocode cache {GEOCACHE_PATH}: {exc}", file=sys.stderr)


def address_variants(address):
    """Full address first, then progressively stripped: unit/suite/building, service road, direction."""
    variants = []
    current = clean_text(address).upper()
    variants.append(current)
    for rx in (UNIT_RE, UNIT_RE, SERVICE_ROAD_RE, DIRECTION_RE):
        stripped = rx.sub("", current).strip(" ,")
        if stripped and stripped != current:
            current = stripped
            if current not in variants:
                variants.append(current)
    return variants


def census_lookup(one_line, timeout=20):
    params = {"address": one_line, "benchmark": "Public_AR_Current", "format": "json"}
    url = f"{CENSUS_URL}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers={"User-Agent": "BuildOutBrief/1.0 (getbuildoutbrief.com)"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.load(resp)
    matches = (data.get("result") or {}).get("addressMatches") or []
    if not matches:
        return None
    c = matches[0].get("coordinates") or {}
    lat, lng = to_number(c.get("y")), to_number(c.get("x"))
    if lat is None or lng is None:
        return None
    return lat, lng


def geocode_address(row, cache, timeout=20):
    """Geocode a permit street address with the U.S. Census Geocoder.
    Returns (lat, lng) or None. Successful results are cached by address."""
    address = clean_text(row.get("address"))
    if not address:
        return None
    zip_code = clean_text(row.get("zip"))[:5]
    key = f"{address.upper()}|{zip_code}"
    if key in cache:
        lat, lng = cache[key]
        return lat, lng
    for variant in address_variants(address):
        one_line = f"{variant}, Austin, TX" + (f" {zip_code}" if zip_code else "")
        try:
            coords = census_lookup(one_line, timeout=timeout)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as exc:
            print(f"warning: Census geocoder request failed for one address ({exc})", file=sys.stderr)
            return None
        if coords:
            cache[key] = [coords[0], coords[1]]
            return coords
    return None


NEARBY_NUMBER_RANGE = 300
NEARBY_LIMIT = 200
DIRECTIONS = {"NORTH": "N", "SOUTH": "S", "EAST": "E", "WEST": "W"}


def parse_street_address(address):
    """Split an address into (house number, base street).
    "12234 N IH 35 SVRD SB BLDG A" -> (12234, "N IH 35")."""
    text = norm(address).split(",")[0]
    m = re.match(r"^(\d+)(?:\s+\d+/\d+)?\s+(.+)$", text)
    if not m:
        return None
    number, street = int(m.group(1)), m.group(2)
    street = re.split(r"\s+(?:(?:UNIT|STE|SUITE|APT|BLDG|BUILDING|RM|ROOM)\b|#)|\s*#", street)[0]
    street = re.sub(r"\b(?:SVRD|SERVICE\s+RD|SERVICE\s+ROAD|NB|SB|EB|WB)\b", " ", street)
    street = re.sub(r"\b(?:IH|I|INTERSTATE(?:\s+(?:HWY|HY|HIGHWAY))?)\s*-?\s*(\d+)\b", r"IH \1", street)
    words = re.findall(r"[A-Z0-9']+", street)
    if words and len(words) > 1:
        words[0] = DIRECTIONS.get(words[0], words[0])
    street = " ".join(words)
    return (number, street) if street else None


def nearby_city_address(row, cache, timeout=20):
    """Last resort: coordinates of the nearest house number on the same street
    from the City feed. Returns (lat, lng) or None."""
    address = clean_text(row.get("address"))
    parsed = parse_street_address(address)
    if not parsed:
        return None
    number, street = parsed
    zip_code = clean_text(row.get("zip"))[:5]
    key = f"nearest-same-street|{address.upper()}|{zip_code}"
    cached = cache.get(key)
    if cached:
        return cached["coordinates"][0], cached["coordinates"][1]

    digits = str(number)
    # Start with the leading digits; widen once by dropping one digit.
    initial = min(3, len(digits)) if len(digits) >= 5 else min(2, len(digits))
    wider = max(1, initial - 1)
    street_sql = street.replace("'", "''")

    for length in (initial, wider):
        prefix = digits[:length]
        where = (
            f"original_address1 like '{prefix}%{street_sql}%'"
            f" AND latitude IS NOT NULL"
        )
        params = {
            "$select": "original_address1,original_zip,latitude,longitude,count(*)",
            "$group": "original_address1,original_zip,latitude,longitude",
            "$where": where,
            "$order": "original_address1 ASC, original_zip ASC, latitude ASC, longitude ASC",
            "$limit": NEARBY_LIMIT,
        }
        req = urllib.request.Request(
            f"{API_URL}?{urllib.parse.urlencode(params)}",
            headers={"User-Agent": "BuildOutBrief/1.0 (getbuildoutbrief.com)"},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                records = json.load(resp)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as exc:
            print(f"warning: nearest same-street lookup failed ({exc})", file=sys.stderr)
            return None
        if not isinstance(records, list):
            print("warning: nearest same-street lookup returned unexpected data", file=sys.stderr)
            return None

        best = None
        for rec in records:
            candidate = parse_street_address(rec.get("original_address1"))
            coords = feed_coords(rec)
            if not candidate or not coords or candidate[1] != street:
                continue
            if not all(math.isfinite(c) for c in coords):
                continue
            diff = abs(candidate[0] - number)
            cand_zip = clean_text(rec.get("original_zip"))[:5]
            same_zip = bool(zip_code and cand_zip and zip_code == cand_zip)
            if diff > NEARBY_NUMBER_RANGE and not same_zip:
                continue
            rank = (diff, 0 if same_zip else 1, cand_zip, coords)
            if best is None or rank < best[0]:
                best = (rank, coords, rec)
        if best:
            _, coords, rec = best
            cache[key] = {
                "coordinates": [coords[0], coords[1]],
                "matchedAddress": clean_text(rec.get("original_address1")),
            }
            return coords
    return None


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


# Generic, non-identifying scope text.
#
# Permit descriptions often name the school, tenant, facility, building or suite,
# which would identify the site even though the pin is offset. Instead of
# publishing the description, the public scope is assembled only from a fixed
# vocabulary: the work class, the type of work detected by keyword, and the type
# of facility/use detected by keyword. No free text from the description is
# copied, so business, school and facility names, suite/unit/building numbers
# and addresses cannot leak into the public JSON.
WORK_KEYWORDS = [
    # (label, regex) -- first match wins, so the more specific kinds come first.
    ("Fire damage restoration", r"fire (damage|remediation)|restoration after"),
    ("Tenant finish-out", r"finish[\s-]?out|tenant improvement|tenant build[\s-]?out"),
    ("Shade structure installation", r"shade structure|hip roof structure|canopy"),
    ("Cell tower equipment upgrade", r"cell (tower|site)|tower equipment|antenna"),
    ("Demising / landlord turnover", r"demis(e|ing)|give back .* landlord|landlord turnover"),
    ("Exterior wall / facade work", r"exterior (wall|facade|demo)|facade|cladding"),
    ("Portable / modular building", r"portable|modular building"),
    ("Change of use", r"(?<!no )change of use|change[\s-]of[\s-]occupancy"),
]
FACILITY_KEYWORDS = [
    ("school facility", r"\b(school|elementary|middle school|high school|college|university|classroom|campus|academy|isd)\b"),
    ("wastewater / utility facility", r"\b(wwtp|wastewater|water treatment|utility|substation|pump station|disinfection)\b"),
    ("restaurant", r"\b(restaurants?|cafe|caf\u00e9|coffee|bakery|bar & kitchen|kitchen)\b"),
    ("retail space", r"\b(retail|stores?|shops?|mercantile|book ?store|confectionery|grocery)\b"),
    ("medical / care facility", r"\b(clinic|medical|dental|hospital|care center|urgent care)\b"),
    ("fitness / recreation space", r"\b(fitness|gym|pilates|dance|recreation|screening)\b"),
    ("lab space", r"\b(labs?|laboratory|laboratories|rf chambers?)\b"),
    ("manufacturing / industrial space", r"\b(manufacturing|industrial|warehouse|racking|distribution|mezzanine)\b"),
    ("office suite", r"\b(offices?|suites?|admin|administrative|breakroom|break room)\b"),
    ("cell tower", r"\b(cell (tower|site)|tower equipment)\b"),
    ("multifamily building", r"\b(apartments?|multifamily|multi-family|condos?)\b"),
    ("hotel", r"\b(hotel|motel)\b"),
    ("worship / assembly space", r"\b(church|worship|assembly)\b"),
]


def work_class_label(row):
    wc = clean_text(row.get("work_class"))
    return {
        "Remodel": "Remodel",
        "New": "New construction",
        "Shell": "Shell building",
        "Addition": "Addition",
        "Addition and Remodel": "Addition and remodel",
    }.get(wc, wc or "Commercial permit")


def make_scope(row):
    """Generic public scope, e.g. "Tenant finish-out \u2014 retail space" or
    "Remodel \u2014 school facility". Built only from the fixed vocabulary above."""
    desc = clean_text(NOTE_RE.sub(" ", row.get("description") or ""))
    work = None
    for label, pattern in WORK_KEYWORDS:
        if re.search(pattern, desc, re.IGNORECASE):
            work = label
            break
    facility = None
    # "change of use from retail to restaurant": describe the resulting use.
    m = re.search(r"change of use from [^.;]*? to ([^.;]*)", desc, re.IGNORECASE)
    search_texts = [m.group(1), desc] if m else [desc]
    for text in search_texts:
        for label, pattern in FACILITY_KEYWORDS:
            if re.search(pattern, text, re.IGNORECASE):
                facility = label
                break
        if facility:
            break
    if work is None:
        work = work_class_label(row)
        if re.search(r"\binterior\b", desc, re.IGNORECASE) and work == "Remodel":
            work = "Interior remodel"
        elif re.search(r"\bexterior\b", desc, re.IGNORECASE) and work == "Remodel" and not re.search(r"\binterior\b", desc, re.IGNORECASE):
            work = "Exterior remodel"
    if work == "Change of use" and (row.get("work_class") or "").strip() == "Remodel":
        work = "Remodel with change of use"
    return f"{work} \u2014 {facility}" if facility else work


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


def offset_point(lat, lng, key, approximate=False):
    """Move a point 0.1-0.2 mi in a hash-seeded direction. Returns the rounded
    offset coordinate, re-rolling deterministically if rounding pushes the
    distance outside the 0.1-0.2 mi band. For approximate locations the range
    is 0.18-0.28 mi."""
    min_mi = APPROX_OFFSET_MIN_MI if approximate else OFFSET_MIN_MI
    max_mi = APPROX_OFFSET_MAX_MI if approximate else OFFSET_MAX_MI
    digest = hashlib.sha256(("buildout-brief-map-v1|" + key).encode()).digest()
    for attempt in range(50):
        h = hashlib.sha256(digest + bytes([attempt])).digest()
        u1 = int.from_bytes(h[:8], "big") / 2**64
        u2 = int.from_bytes(h[8:16], "big") / 2**64
        dist = min_mi + u1 * (max_mi - min_mi)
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
        if min_mi <= moved <= max_mi:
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

    located, dropped, from_csv, from_feed, from_census, from_nearby = [], [], 0, 0, 0, 0
    geocache = load_geocache()
    approximate = set()
    fallback_rows = set()
    cache_before = json.dumps(geocache, sort_keys=True)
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
            # Neither the CSV nor the City feed has coordinates: geocode the street
            # address with the free U.S. Census Geocoder (no key needed).
            near_key = f"nearest-same-street|{clean_text(row.get('address')).upper()}|{clean_text(row.get('zip'))[:5]}"
            # A cached approximation is reused directly so reruns stay fast.
            coords = None
            if near_key not in geocache:
                coords = geocode_address(row, geocache)
            if coords:
                lat, lng = coords
                source = "census"
            else:
                coords = nearby_city_address(row, geocache)
                if coords:
                    lat, lng = coords
                    source = "nearby"
        if lat is None or lng is None:
            dropped.append(row)
            print(f"warning: no coordinates for a permit issued {(row.get('issue_date') or '')[:10]} "
                  f"(CSV, City feed, Census geocoder and nearest same-street lookup); dropped from the map", file=sys.stderr)
            continue
        if source == "csv":
            from_csv += 1
        elif source == "feed":
            from_feed += 1
        elif source == "nearby":
            from_nearby += 1
            approximate.add(id(row))
        else:
            from_census += 1
        if source in ("census", "nearby"):
            fallback_rows.add(id(row))
        located.append((row, feed_row, lat, lng))

    if json.dumps(geocache, sort_keys=True) != cache_before:
        save_geocache(geocache)
    if feed_error:
        print(f"warning: city feed lookup failed ({feed_error})", file=sys.stderr)

    # Stable order -> stable sequential ids.
    located.sort(key=lambda t: (t[0].get("issue_date") or "", stable_key(t[0], t[1])))

    for i, (row, _, _, _) in enumerate(located, start=1):
        if id(row) in approximate:
            key = f"nearest-same-street|{clean_text(row.get('address')).upper()}|{clean_text(row.get('zip'))[:5]}"
            matched = geocache[key].get("matchedAddress", "")
            print(f"Approximated p{i:02d} (issued {(row.get('issue_date') or '')[:10]}): "
                  f"{clean_text(row.get('address'))} -> nearest same-street address {matched} "
                  f"(City feed; privacy offset applied)", file=sys.stderr)

    features, distances = [], []
    for i, (row, feed_row, lat, lng) in enumerate(located, start=1):
        olat, olng, moved = offset_point(lat, lng, stable_key(row, feed_row), approximate=id(row) in fallback_rows)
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
        "coordinatesFromCensusGeocoder": from_census,
        "coordinatesFromNearbyCityAddress": from_nearby,
        "offsetMiles": {"min": OFFSET_MIN_MI, "max": OFFSET_MAX_MI},
        "approximateOffsetMiles": {"min": APPROX_OFFSET_MIN_MI, "max": APPROX_OFFSET_MAX_MI},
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
    print(f"Mapped: {len(features)} (coords from CSV: {from_csv}, from city feed: {from_feed}, geocoded with Census: {from_census}, approximated from nearby City address: {from_nearby}); dropped for missing coordinates: {len(dropped)}")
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
