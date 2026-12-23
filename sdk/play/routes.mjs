// Retain only the path class. An available relay, a TURN credential or a
// successful connectivity check does not imply that traffic went over TURN.
function classifyPair(report, pair) {
  const localKind = report.get(pair?.localCandidateId)?.candidateType;
  if (localKind === 'relay') return 2;
  const remoteKind = report.get(pair?.remoteCandidateId)?.candidateType;
  if (remoteKind === 'relay') return 2;
  const localDirect = localKind === 'host' || localKind === 'srflx' || localKind === 'prflx';
  const remoteDirect = remoteKind === 'host' || remoteKind === 'srflx' || remoteKind === 'prflx';
  return localDirect && remoteDirect ? 1 : 0;
}

export function selectedRoute(report) {
  if (!report?.get || !report.values) return 'unknown';
  let transportFound = false;
  let transportDirect = true;
  let selectedFound = false;
  let selectedDirect = true;
  let selectedRelay = false;
  let nominatedPair = null;
  let nominatedCount = 0;

  for (const r of report.values()) {
    const type = r.type;
    if (type === 'transport') {
      const id = r.selectedCandidatePairId;
      if (id) {
        transportFound = true;
        const cls = classifyPair(report, report.get(id));
        if (cls === 2) return 'relay';
        if (cls === 0) transportDirect = false;
      }
    } else if (!transportFound && type === 'candidate-pair') {
      if (r.selected === true) {
        selectedFound = true;
        const cls = classifyPair(report, r);
        if (cls === 2) selectedRelay = true;
        else if (cls === 0) selectedDirect = false;
      } else if (!selectedFound && r.nominated && r.state === 'succeeded') {
        nominatedCount++;
        if (nominatedCount === 1) nominatedPair = r;
      }
    }
  }

  if (transportFound) return transportDirect ? 'direct' : 'unknown';
  if (selectedFound) return selectedRelay ? 'relay' : selectedDirect ? 'direct' : 'unknown';
  if (nominatedCount === 1) {
    const cls = classifyPair(report, nominatedPair);
    return cls === 2 ? 'relay' : cls === 1 ? 'direct' : 'unknown';
  }
  return 'unknown';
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
