#!/usr/bin/env python3
"""
Enrich the Israeli MoT GTFS zip with synthesized parent_station entries
and a transfers.txt sidecar so MOTIS treats clustered stop poles as one
logical station.

Inputs:
  --in     path to the source GTFS zip
  --out    path to write the enriched GTFS zip
  --csv-dir directory holding stations.csv, members.csv, transfers.csv
            (output of cluster.sql)

Why: the MoT feed almost never populates parent_station, so MOTIS sees
every bus pole as its own station and counts every inter-pole footpath
as a transfer. That's how we end up with itineraries like
"66 → walk → 7 → walk → 347" — three transit legs across two adjacent
poles that should logically be one station.

This script:
  1. Reads the source GTFS zip
  2. Adds synthetic-station rows (location_type=1) to stops.txt
  3. Sets parent_station on every member pole
  4. Writes a fresh transfers.txt with intra-cluster pairs
     (transfer_type=2, min_transfer_time = walk seconds)
  5. Re-zips to the output path

Standard library only — runs anywhere with python3.
"""

import argparse
import csv
import io
import os
import sys
import zipfile


def read_csv(path):
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.reader(f))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="src", required=True)
    ap.add_argument("--out", dest="dst", required=True)
    ap.add_argument("--csv-dir", required=True)
    args = ap.parse_args()

    stations = read_csv(os.path.join(args.csv_dir, "stations.csv"))
    members = read_csv(os.path.join(args.csv_dir, "members.csv"))
    transfers = read_csv(os.path.join(args.csv_dir, "transfers.csv"))

    member_to_parent = {row[0]: row[1] for row in members}

    print(
        f"[enrich] {len(stations)} synthetic stations, "
        f"{len(members)} member poles, "
        f"{len(transfers)} transfer pairs",
        file=sys.stderr,
    )

    with zipfile.ZipFile(args.src, "r") as src, zipfile.ZipFile(
        args.dst, "w", compression=zipfile.ZIP_DEFLATED
    ) as dst:
        names = set(src.namelist())
        if "stops.txt" not in names:
            sys.exit("source zip missing stops.txt")

        for name in src.namelist():
            data = src.read(name)
            if name == "stops.txt":
                data = rewrite_stops(data, stations, member_to_parent)
            elif name == "transfers.txt":
                # Replace existing transfers entirely with our synthesized
                # set. The MoT feed's transfers.txt (when present) is
                # usually sparse and wouldn't cover our new clusters.
                data = build_transfers(transfers)
            dst.writestr(name, data)

        if "transfers.txt" not in names:
            dst.writestr("transfers.txt", build_transfers(transfers))

    print(f"[enrich] wrote {args.dst}", file=sys.stderr)


def rewrite_stops(raw_bytes: bytes, stations, member_to_parent):
    """
    Read stops.txt, set parent_station on member poles, append synthetic
    station rows. Return the new file bytes (UTF-8 with header).
    """
    text = raw_bytes.decode("utf-8-sig")  # strip BOM if present
    reader = csv.reader(io.StringIO(text))
    header = next(reader)

    if "stop_id" not in header:
        sys.exit("stops.txt header missing stop_id")
    idx = {col: i for i, col in enumerate(header)}

    # Ensure parent_station column exists; add it if not.
    if "parent_station" not in idx:
        header.append("parent_station")
        idx["parent_station"] = len(header) - 1
    if "location_type" not in idx:
        header.append("location_type")
        idx["location_type"] = len(header) - 1

    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(header)

    n_parented = 0
    for row in reader:
        # Pad row if it's shorter than the (possibly extended) header.
        while len(row) < len(header):
            row.append("")
        sid = row[idx["stop_id"]]
        # Idempotence: drop any existing SYN_ rows from a prior run.
        if sid.startswith("SYN_"):
            continue
        parent = member_to_parent.get(sid)
        if parent:
            row[idx["parent_station"]] = parent
            # Members must be location_type=0 (regular stop).
            row[idx["location_type"]] = "0"
            n_parented += 1
        writer.writerow(row)

    # Synthetic station rows (location_type=1, blank parent_station).
    for parent_id, name, lat, lon in stations:
        synthetic_row = [""] * len(header)
        synthetic_row[idx["stop_id"]] = parent_id
        if "stop_name" in idx:
            synthetic_row[idx["stop_name"]] = name
        if "stop_lat" in idx:
            synthetic_row[idx["stop_lat"]] = lat
        if "stop_lon" in idx:
            synthetic_row[idx["stop_lon"]] = lon
        synthetic_row[idx["location_type"]] = "1"
        synthetic_row[idx["parent_station"]] = ""
        writer.writerow(synthetic_row)

    print(
        f"[enrich] stops.txt: {n_parented} poles got parent_station, "
        f"{len(stations)} synthetic stations appended",
        file=sys.stderr,
    )
    return out.getvalue().encode("utf-8")


def build_transfers(transfers):
    out = io.StringIO()
    out.write("from_stop_id,to_stop_id,transfer_type,min_transfer_time\n")
    for u, v, sec in transfers:
        out.write(f"{u},{v},2,{sec}\n")
    return out.getvalue().encode("utf-8")


if __name__ == "__main__":
    main()
