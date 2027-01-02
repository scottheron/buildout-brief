#!/usr/bin/env python3
"""Refresh the BuildOut Brief: Austin free sample CSV from the City of Austin open data API.

Pulls issued commercial building permits from the Socrata dataset 3syk-w9eu
(https://data.austintexas.gov/resource/3syk-w9eu.json), keeps commercial
construction / remodel / tenant finish-out building permits, drops routine
residential and minor trade noise (electrical, mechanical and plumbing trade
permits, sign permits, re-roofs, EV chargers, antennas, foundation/balcony
repairs, etc.), and writes a clean CSV.

Columns: the original 13 (issue_date ... description) followed by latitude and
longitude appended at the end (blank when the City has not geocoded the permit).

Uses only the Python 3 standard library (no pip installs needed).

Examples:
    python3 scripts/fetch_austin_permits.py
    python3 scripts/fetch_austin_permits.py --days 7 --limit 50
    python3 scripts/fetch_austin_permits.py --output /tmp/sample.csv
"""

import argparse
import csv
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, timedelta
from pathlib import Path

API_URL = "https://data.austintexas.gov/resource/3syk-w9eu.json"
DEFAULT_OUTPUT = Path(__file__).resolve().parent.parent / "public" / "austin-commercial-permits-sample.csv"
COLUMNS = [
    "issue_date",
    "work_class",
    "address",
    "zip",
    "sqft",
    "valuation",
    "contractor",
    "contractor_contact",
    "contractor_phone",
    "applicant_name",
    "applicant_org",
    "applicant_phone",
    "description",
    # Appended at the end so existing readers (which look columns up by name)
    # keep working. Used by scripts/build_weekly_map.py for the homepage map.
    "latitude",
    "longitude",
]

# Building-permit work classes that represent real construction activity.
KEEP_WORK_CLASSES = {"Remodel", "New", "Shell", "Addition and Remodel", "Addition"}

# Description keywords that signal minor / routine work rather than a build-out.
NOISE_PATTERNS = [
    r"re-?roof",
    r"roof (replacement|repair)",
    r"\bev(cs)?\b",
    r"charging station",
    r"\bchargers?\b",
    r"antenna",
    r"foundation repair",
    r"repair balcon",
    r"balcony repair",
    r"solar",
    r"\bbattery\b",
    r"irrigation",
    r"sprinkler system",
    r"backflow",
    r"water heater",
    r"change ?out",
    r"panel (swap|upgrade|replacement)",
    r"\bfence\b",
    r"retaining wall",
    r"tub to shower",
    r"sign(age)? permit",
    r"multi-?family",
    # Added Dec 31, 2026 (Scott): non-buildout infrastructure and exterior work.
    r"cell (tower|site)",
    r"\btelecom",
    r"wireless",
    r"monopole",
    r"waste ?water",
    r"\bwwtp\b",
    r"lift station",
    r"water treatment",
    r"utility (facility|building|yard)",
    r"shade structure",
    r"post hip roof",
    r"hip roof (shade )?structure",
    r"\broofing\b",
    r"\btpo\b",
    # No construction work, solar installations, and dated temporary events.
    r"\bno (?:construction )?work (?:is )?proposed\b",
    r"\bpv\b",
    r"photovoltaic",
    r"^\s*20\d{2}/\d{1,2}/\d{1,2}(?:\s*[-&].*)?\s*\|",
]
NOISE_RE = re.compile("|".join(NOISE_PATTERNS), re.IGNORECASE)

# Permits listing under this many sq ft are dropped unless they are retail or
# restaurant spaces (small coffee shops, kiosks, and suites are real leads).
MIN_SQFT = 500
RETAIL_RESTAURANT_RE = re.compile(
    r"restaurant|retail|caf[eé]|coffee|bakery|\bbar\b|food|kitchen|store|shop|boutique|mercantile|kiosk|eatery|grill|pizza|taco|tea\b|juice|dessert",
    re.IGNORECASE,
)

# Placeholder valuations the City records when no real value was entered.
PLACEHOLDER_VALUES = {"", "0", "1", "5"}


def fetch_rows(since, until=None, page_size=1000, timeout=60):
    """Fetch all commercial permits issued on/after since (YYYY-MM-DD)."""
    where = f"permit_class_mapped='Commercial' AND issue_date >= '{since}T00:00:00'"
    if until:
        where += f" AND issue_date < '{until}T00:00:00'"
    rows, offset = [], 0
    while True:
        params = {
            "$where": where,
            "$order": "issue_date DESC, permit_number ASC",
            "$limit": page_size,
            "$offset": offset,
        }
        url = f"{API_URL}?{urllib.parse.urlencode(params)}"
        req = urllib.request.Request(url, headers={"User-Agent": "BuildOutBrief/1.0 (getbuildoutbrief.com)"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            batch = json.load(resp)
        rows.extend(batch)
        if len(batch) < page_size:
            return rows
        offset += page_size


def clean_text(value):
    return re.sub(r"\s+", " ", (value or "")).strip()


def clean_company(value):
    """Tidy contractor/applicant names such as 'OHT Construction LLC ***MAIN***'."""
    value = clean_text(value)
    value = re.sub(r"\**\s*MAIN\s*\**", "", value, flags=re.IGNORECASE)
    value = re.sub(r"\{formally[^}]*\}*\**", "", value, flags=re.IGNORECASE)
    value = value.replace("*", "")
    return clean_text(value).strip(" -,")


def format_phone(value):
    """Format US phone numbers consistently as (XXX) XXX-XXXX when 10 digits."""
    digits = re.sub(r"\D", "", value or "")
    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    if len(digits) == 10:
        return f"({digits[:3]}) {digits[3:6]}-{digits[6:]}"
    return clean_text(value)


def to_number(value):
    try:
        return float(str(value).replace(",", "").replace("$", ""))
    except (TypeError, ValueError):
        return None


def pick_sqft(row):
    for field in ("total_new_add_sqft", "remodel_repair_sqft"):
        n = to_number(row.get(field))
        if n and n > 1:
            return str(int(round(n)))
    return ""


def pick_valuation(row):
    for field in ("total_job_valuation", "building_valuation", "total_valuation_remodel", "building_valuation_remodel"):
        raw = clean_text(str(row.get(field) or ""))
        n = to_number(raw)
        if n is not None and raw not in PLACEHOLDER_VALUES and n > 5:
            return str(int(round(n)))
    return ""


def pick_coord(row, key):
    """Latitude/longitude from the feed (top-level field, or nested in `location`)."""
    value = row.get(key)
    if value in (None, "") and isinstance(row.get("location"), dict):
        value = row["location"].get(key)
    n = to_number(value)
    return f"{n:.6f}" if n is not None else ""


# Pure repair / equipment-replacement jobs (no new tenant, no finish-out) aren't
# useful leads for sign shops or cleaners. Kept only when the description also
# mentions a remodel, renovation, finish-out, build-out, tenant, or change of use.
REPAIR_RE = re.compile(
    r"\b(stairs?|stairways?|landings?|handrails?|guardrails?|railings?|hvac|rtus?|rooftop (?:dx |hvac |mechanical )?units?|"
    r"dx units?|condensers?|chillers?|boilers?|cooling towers?|elevators?|escalators?|fire alarms?|sprinklers?|"
    r"generators?|balcon(?:y|ies)|structural repairs?|foundation repairs?|facade repairs?)\b",
    re.IGNORECASE,
)
BUILDOUT_RE = re.compile(
    r"remodel|renovat|finish[- ]?out|build[- ]?out|tenant|change of use|conversion|new construction|shell|"
    r"remediat|fire damage|water damage|drywall|flooring",
    re.IGNORECASE,
)


def is_noise(row):
    # Completed, withdrawn, and void permits are not new build-out leads.
    if (row.get("status_current") or "").strip().lower() in {"final", "withdrawn", "void"}:
        return True
    if row.get("permit_type_desc") != "Building Permit":
        return True  # drop electrical / mechanical / plumbing trade permits, driveways
    if "sign" in (row.get("permit_class") or "").lower():
        return True
    if (row.get("work_class") or "").strip() not in KEEP_WORK_CLASSES:
        return True
    text = f"{row.get('description') or ''} {row.get('permit_class') or ''}"
    if NOISE_RE.search(text):
        return True
    desc = row.get("description") or ""
    desc_pos = re.sub(r"\bno (?:change of use|tenant|remodel|shell)\b", " ", desc, flags=re.IGNORECASE)
    if REPAIR_RE.search(desc) and not BUILDOUT_RE.search(desc_pos):
        return True
    return False


def transform(rows, limit=None, dedupe=True):
    out, seen = [], set()
    for row in rows:
        if is_noise(row):
            continue
        record = {
            "issue_date": (row.get("issue_date") or "")[:10],
            "work_class": clean_text(row.get("work_class")),
            "address": clean_text(row.get("permit_location") or row.get("original_address1")),
            "zip": clean_text(row.get("original_zip"))[:5],
            "sqft": pick_sqft(row),
            "valuation": pick_valuation(row),
            "contractor": clean_company(row.get("contractor_company_name") or row.get("contractor_full_name")),
            "contractor_contact": clean_text(row.get("contractor_full_name")),
            "contractor_phone": format_phone(row.get("contractor_phone")),
            "applicant_name": clean_text(row.get("applicant_full_name")),
            "applicant_org": clean_company(row.get("applicant_org")),
            "applicant_phone": format_phone(row.get("applicant_phone")),
            "description": clean_text(row.get("description")),
            "latitude": pick_coord(row, "latitude"),
            "longitude": pick_coord(row, "longitude"),
        }
        if not record["address"]:
            continue
        if record["sqft"] and int(record["sqft"]) < MIN_SQFT and not RETAIL_RESTAURANT_RE.search(
            f"{record['description']} {row.get('permit_class') or ''}"
        ):
            continue
        key = (record["address"], record["description"].lower())
        if dedupe and key in seen:
            continue
        seen.add(key)
        out.append(record)
    # Biggest jobs first (Scott, Dec 31, 2026); permits with no listed size go last, newest first.
    out.sort(key=lambda r: r["issue_date"], reverse=True)
    out.sort(key=lambda r: int(r["sqft"]) if r["sqft"] else -1, reverse=True)
    return out[:limit] if limit else out


def write_csv(records, path):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(records)


def parse_args(argv=None):
    p = argparse.ArgumentParser(
        description="Refresh the BuildOut Brief: Austin sample CSV from City of Austin open data (Socrata 3syk-w9eu).",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("--days", type=int, default=7, help="Look-back window in days (ignored if --since is given).")
    p.add_argument("--since", help="Start issue date, YYYY-MM-DD (inclusive).")
    p.add_argument("--until", help="End issue date, YYYY-MM-DD (exclusive).")
    p.add_argument("--limit", type=int, default=50, help="Maximum rows to write (0 = no limit).")
    p.add_argument("--output", default=str(DEFAULT_OUTPUT), help="Destination CSV path.")
    p.add_argument("--keep-duplicates", action="store_true", help="Do not drop repeated address + description rows.")
    p.add_argument("--dry-run", action="store_true", help="Print the rows instead of writing the CSV.")
    return p.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    since = args.since or (date.today() - timedelta(days=args.days)).isoformat()
    try:
        raw = fetch_rows(since, args.until)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        print(f"error: could not fetch {API_URL}: {exc}", file=sys.stderr)
        return 1
    records = transform(raw, limit=args.limit or None, dedupe=not args.keep_duplicates)
    if args.dry_run:
        writer = csv.DictWriter(sys.stdout, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(records)
    else:
        write_csv(records, args.output)
    print(
        f"Fetched {len(raw)} commercial permits issued since {since}; "
        f"kept {len(records)} after filtering" + ("" if args.dry_run else f" -> {args.output}"),
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
