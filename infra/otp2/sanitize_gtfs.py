#!/usr/bin/env python3
"""Copy a GTFS zip, fixing the things OTP's strict GTFS parser rejects.

    python3 sanitize_gtfs.py <in.zip> <out.zip>

Checked against the 2026-12-01 MoT feed; each fix prints how many rows it
touched, so a fix that stops being needed shows up as 0 in the build log.

- agency.txt: an empty agency_url (a required field) gets https://www.gov.il
- routes.txt: route_type 8 is not a GTFS type; MoT uses it for a few
  shared-taxi lines, so they become 3 (bus)
- stops.txt: MoT marks ~240 stations location_type=1 and then lists some of
  them in stop_times, which GTFS forbids. Every stop becomes a plain stop
  (location_type 0, no parent_station); OTP links nearby stops through the
  street network instead
- translations.txt and the fare files are dropped (old format, unused)

Standard library only, so it runs anywhere python3 does.
"""
import csv
import io
import sys
import zipfile

DROP = {"translations.txt", "fare_attributes.txt", "fare_rules.txt"}


def read_rows(data):
    return list(csv.reader(io.StringIO(data.decode("utf-8-sig"))))


def write_rows(rows):
    out = io.StringIO()
    csv.writer(out, lineterminator="\n").writerows(rows)
    return out.getvalue().encode("utf-8")


def fix_agency(rows):
    i = rows[0].index("agency_url")
    n = 0
    for r in rows[1:]:
        if len(r) > i and not r[i].strip():
            r[i] = "https://www.gov.il"
            n += 1
    return n


def fix_routes(rows):
    i = rows[0].index("route_type")
    n = 0
    for r in rows[1:]:
        if len(r) > i and r[i] == "8":
            r[i] = "3"
            n += 1
    return n


def fix_stops(rows):
    header = rows[0]
    lt = header.index("location_type") if "location_type" in header else None
    ps = header.index("parent_station") if "parent_station" in header else None
    n = 0
    for r in rows[1:]:
        if lt is not None and len(r) > lt and r[lt] not in ("", "0"):
            r[lt] = "0"
            n += 1
        if ps is not None and len(r) > ps:
            r[ps] = ""
    return n


FIXES = {
    "agency.txt": ("empty agency_url filled", fix_agency),
    "routes.txt": ("route_type 8 -> 3", fix_routes),
    "stops.txt": ("stations flattened to stops", fix_stops),
}


def main(src, dst):
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            name = item.filename
            if name in DROP:
                print(f"{src}: dropped {name}")
                continue
            data = zin.read(name)
            if name in FIXES:
                label, fix = FIXES[name]
                rows = read_rows(data)
                count = fix(rows)
                data = write_rows(rows)
                print(f"{src}: {label}: {count}")
            zout.writestr(name, data)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
