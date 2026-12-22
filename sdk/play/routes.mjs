// Retain only the path class. An available relay, a TURN credential or a
// successful connectivity check does not imply that traffic went over TURN.
export function selectedRoute(report) {
  if (!report?.get || !report.values) return 'unknown';
  const rows = Array.from(report.values());
  const ids = rows
    .filter((r) => r.type === 'transport' && r.selectedCandidatePairId)
    .map((r) => r.selectedCandidatePairId);
  let pairs = ids.map((id) => report.get(id));
  if (!pairs.length) {
    pairs = rows.filter((r) => r.type === 'candidate-pair' && r.selected === true);
    if (!pairs.length) {
      const nominated = rows.filter((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
      if (nominated.length === 1) pairs = nominated;
    }
  }
  if (!pairs.length) return 'unknown';
  let direct = true;
  for (const pair of pairs) {
    for (const id of [pair?.localCandidateId, pair?.remoteCandidateId]) {
      const kind = report.get(id)?.candidateType;
      if (kind === 'relay') return 'relay';
      if (!['host', 'srflx', 'prflx'].includes(kind)) direct = false;
    }
  }
  return direct ? 'direct' : 'unknown';
}
export function routeCounts(key, paths) {
  const counts = { [key + 'Direct']: 0, [key + 'Relay']: 0, [key + 'Unknown']: 0 };
  for (const path of paths) counts[key + (path === 'direct' ? 'Direct' : path === 'relay' ? 'Relay' : 'Unknown')]++;
  return counts;
}
export function routeLabel(sample, key) {
  const direct = sample[key + 'Direct'] || 0,
    relay = sample[key + 'Relay'] || 0,
    unknown = sample[key + 'Unknown'] || 0;
  if (!direct && !relay && !unknown) return '—';
  if (!unknown && (!direct || !relay)) return direct ? 'Direct' : 'TURN';
  return [direct && direct + ' direct', relay && relay + ' TURN', unknown && unknown + ' unknown']
    .filter(Boolean)
    .join(' · ');
}
