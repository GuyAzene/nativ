const MOTIS_DATASET_PREFIX = 'israel-public-transportation_';

export function extractStopId(motisStopId: string): string {
  if (motisStopId.startsWith(MOTIS_DATASET_PREFIX)) {
    return motisStopId.slice(MOTIS_DATASET_PREFIX.length);
  }
  return motisStopId;
}
