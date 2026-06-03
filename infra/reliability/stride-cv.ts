// Stride reliability backfill — computes real per-line headway CV from Hasadna's
// Open Bus Stride historical archive and emits upsert SQL for line_reliability.
//
// WHY: research6's bundle wait-variance + transfer buffers need a per-line
// headway CV (how erratic a line's gaps actually are). We used a constant 0.4;
// Stride's ~2022->present SIRI position history lets us measure it now (the
// "hybrid bridge") instead of waiting months for our own veh_obs to fill.
//
// CV needs only ACTUAL pass-times (GPS-fix recorded_at_time gated by distance to
// stop) — no planned side. Per (line, day-type): pick the stop with the most
// samples, collect actual pass-times per day, diff consecutive buses -> headways,
// pool across the bucket's days -> CV = stddev/mean.
//
// Run:   bun infra/reliability/stride-cv.ts > /tmp/rel.sql 2>/tmp/rel.log
// Apply: docker exec -i nativ-pg psql -U nativ -d nativ -f - < /tmp/rel.sql
// Read results/progress on stderr. stdout is pure SQL (pipe-able). Read-only on
// Stride; does NOT touch our DB itself (psql applies the emitted SQL).

const STRIDE = "https://open-bus-stride-api.hasadna.org.il";
const DIST_GATE_M = 150;
const MIN_GAPS = 10; // don't emit a CV from too few observed headways

// Stride's real archive is ~2024. Israel week = Sun-Thu weekday, Fri, Sat.
const BUCKETS: Record<string, string[]> = {
  weekday: ["2024-06-02", "2024-06-03", "2024-06-04"], // Sun, Mon, Tue
  friday: ["2024-06-07"],
  saturday: ["2024-06-08"],
};
const LINES = [
  "24", "25", "125", "126", "347", "90", "66", "608",
  "34", "39", "48", "9", "55", "61",
];

async function getJson(path: string, params: Record<string, string>): Promise<any[]> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${STRIDE}${path}?${qs}`);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return (await res.json()) as any[];
}
const secOfDay = (iso: string) =>
  Number(iso.slice(11, 13)) * 3600 + Number(iso.slice(14, 16)) * 60 + Number(iso.slice(17, 19));
function statsOf(gaps: number[]) {
  if (gaps.length < 2) return { n: gaps.length, mean: 0, median: 0, cv: 0 };
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const variance = gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length;
  const sorted = [...gaps].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return { n: gaps.length, mean, median, cv: mean > 0 ? Math.sqrt(variance) / mean : 0 };
}

type Sample = { bucket: string; day: string; stop: string; sec: number };

async function lineSamples(line: string): Promise<Sample[]> {
  const out: Sample[] = [];
  for (const [bucket, days] of Object.entries(BUCKETS)) {
    for (const day of days) {
      let rides: any[];
      try {
        rides = await getJson("/siri_rides/list", {
          gtfs_route__route_short_name: line,
          scheduled_start_time_from: `${day}T00:00:00+03:00`,
          scheduled_start_time_to: `${day}T23:59:59+03:00`,
          limit: "2000",
        });
      } catch {
        continue;
      }
      const ids = rides.map((r) => r.id);
      for (let i = 0; i < ids.length; i += 20) {
        let stops: any[];
        try {
          stops = await getJson("/siri_ride_stops/list", {
            siri_ride_ids: ids.slice(i, i + 20).join(","),
            limit: "2000",
          });
        } catch {
          continue;
        }
        for (const s of stops) {
          const rec = s.nearest_siri_vehicle_location__recorded_at_time;
          const dist = s.nearest_siri_vehicle_location__distance_from_siri_ride_stop_meters;
          const code = s.gtfs_stop__code;
          if (!rec || code == null || dist == null || dist > DIST_GATE_M) continue;
          out.push({ bucket, day, stop: String(code), sec: secOfDay(rec) });
        }
      }
    }
  }
  return out;
}

const sqlStr = (s: string) => `'${s.replace(/'/g, "''")}'`;
console.error(`Stride per-line CV backfill (dist<=${DIST_GATE_M}m)`);
console.error("line  bucket    stop      gaps  median_hw  CV");

for (const line of LINES) {
  let samples: Sample[];
  try {
    samples = await lineSamples(line);
  } catch (e) {
    console.error(`${line}: ERROR ${(e as Error).message}`);
    continue;
  }
  // Representative stop = most-sampled across all buckets.
  const counts = new Map<string, number>();
  for (const s of samples) counts.set(s.stop, (counts.get(s.stop) ?? 0) + 1);
  let modal = "";
  let best = 0;
  for (const [stop, n] of counts) if (n > best) { best = n; modal = stop; }
  if (!modal) {
    console.error(`${line}: no samples`);
    continue;
  }
  for (const [bucket, days] of Object.entries(BUCKETS)) {
    const gaps: number[] = [];
    for (const day of days) {
      const times = samples
        .filter((x) => x.bucket === bucket && x.day === day && x.stop === modal)
        .map((x) => x.sec)
        .sort((a, b) => a - b);
      for (let i = 1; i < times.length; i++) {
        const g = times[i] - times[i - 1];
        if (g > 60 && g < 7200) gaps.push(g);
      }
    }
    const st = statsOf(gaps);
    console.error(
      `${line.padEnd(5)} ${bucket.padEnd(9)} ${modal.padEnd(9)} ${String(st.n).padStart(4)}  ${(st.median / 60).toFixed(1).padStart(7)}m  ${st.cv.toFixed(2)}`,
    );
    if (st.n >= MIN_GAPS) {
      console.log(
        `INSERT INTO line_reliability (route_short_name, dow_bucket, headway_cv, median_headway_sec, sample_count, source, updated_at) ` +
          `VALUES (${sqlStr(line)}, ${sqlStr(bucket)}, ${st.cv.toFixed(4)}, ${Math.round(st.median)}, ${st.n}, 'stride', now()) ` +
          `ON CONFLICT (route_short_name, dow_bucket, source) DO UPDATE SET ` +
          `headway_cv=EXCLUDED.headway_cv, median_headway_sec=EXCLUDED.median_headway_sec, sample_count=EXCLUDED.sample_count, updated_at=now();`,
      );
    }
  }
}
console.error("done");
