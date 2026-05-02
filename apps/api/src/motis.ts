const motisUrl = process.env.MOTIS_URL ?? "http://localhost:8080";

type PlanRequest = {
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  time: string; // ISO 8601 UTC
  arriveBy?: boolean;
};

export async function motisPlan(req: PlanRequest): Promise<unknown> {
  const params = new URLSearchParams({
    fromPlace: `${req.fromLat},${req.fromLon}`,
    toPlace: `${req.toLat},${req.toLon}`,
    time: req.time,
    ...(req.arriveBy ? { arriveBy: "true" } : {}),
  });

  const url = `${motisUrl}/api/v1/plan?${params}`;
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`MOTIS plan failed: ${res.status} ${res.statusText}`);
  }

  return res.json();
}

export async function motisGeocode(text: string): Promise<unknown> {
  const params = new URLSearchParams({ text });
  const url = `${motisUrl}/api/v1/geocode?${params}`;
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`MOTIS geocode failed: ${res.status} ${res.statusText}`);
  }

  return res.json();
}
