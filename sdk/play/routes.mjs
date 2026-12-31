// Retain only the path class. An available relay, a TURN credential or a
// successful connectivity check does not imply that traffic went over TURN.
function classifyPair(report, pair) {
  if (!pair) return 0;
  const local = report.get(pair.localCandidateId);
  const localKind = local !== undefined ? local.candidateType : undefined;
  if (localKind === 'relay') return 2;
  const remote = report.get(pair.remoteCandidateId);
  const remoteKind = remote !== undefined ? remote.candidateType : undefined;
  if (remoteKind === 'relay') return 2;
  const localDirect = localKind === 'host' || localKind === 'srflx' || localKind === 'prflx';
  const remoteDirect = remoteKind === 'host' || remoteKind === 'srflx' || remoteKind === 'prflx';
  return localDirect && remoteDirect ? 1 : 0;
}

export function selectedRoute(report) {
  if (!report || typeof report.get !== 'function' || typeof report.values !== 'function') return 'unknown';
  let transportDirect = true;
  let selectedFound = false;
  let selectedDirect = true;
  let selectedRelay = false;
  let nominatedPair = null;
  let nominatedCount = 0;

  const iter = report.values();
  let step;
  while (!(step = iter.next()).done) {
    const r = step.value;
    const type = r.type;
    if (type === 'transport') {
      const id = r.selectedCandidatePairId;
      if (id) {
        const cls = classifyPair(report, report.get(id));
        if (cls === 2) return 'relay';
        if (cls === 0) transportDirect = false;
        while (!(step = iter.next()).done) {
          const r2 = step.value;
          if (r2.type === 'transport') {
            const id2 = r2.selectedCandidatePairId;
            if (id2) {
              const cls2 = classifyPair(report, report.get(id2));
              if (cls2 === 2) return 'relay';
              if (cls2 === 0) transportDirect = false;
            }
          }
        }
        return transportDirect ? 'direct' : 'unknown';
      }
    } else if (type === 'candidate-pair') {
      if (r.selected === true) {
        selectedFound = true;
        if (!selectedRelay) {
          const cls = classifyPair(report, r);
          if (cls === 2) selectedRelay = true;
          else if (cls === 0) selectedDirect = false;
        }
      } else if (!selectedFound && r.nominated && r.state === 'succeeded') {
        nominatedCount++;
        if (nominatedCount === 1) nominatedPair = r;
      }
    }
  }

  if (selectedFound) return selectedRelay ? 'relay' : selectedDirect ? 'direct' : 'unknown';
  if (nominatedCount === 1) {
    const cls = classifyPair(report, nominatedPair);
    return cls === 2 ? 'relay' : cls === 1 ? 'direct' : 'unknown';
  }
  return 'unknown';
}
export function routeCounts(key, paths) {
  let direct = 0;
  let relay = 0;
  let unknown = 0;
  if (Array.isArray(paths)) {
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      if (path === 'direct') direct++;
      else if (path === 'relay') relay++;
      else unknown++;
    }
  } else {
    for (const path of paths) {
      if (path === 'direct') direct++;
      else if (path === 'relay') relay++;
      else unknown++;
    }
  }
  if (key === 'call') return { callDirect: direct, callRelay: relay, callUnknown: unknown };
  if (key === 'game') return { gameDirect: direct, gameRelay: relay, gameUnknown: unknown };
  return { [key + 'Direct']: direct, [key + 'Relay']: relay, [key + 'Unknown']: unknown };
}
export function routeLabel(sample, key) {
  let direct, relay, unknown;
  if (key === 'call') {
    direct = sample.callDirect || 0;
    relay = sample.callRelay || 0;
    unknown = sample.callUnknown || 0;
  } else if (key === 'game') {
    direct = sample.gameDirect || 0;
    relay = sample.gameRelay || 0;
    unknown = sample.gameUnknown || 0;
  } else {
    direct = sample[key + 'Direct'] || 0;
    relay = sample[key + 'Relay'] || 0;
    unknown = sample[key + 'Unknown'] || 0;
  }
  if (!direct && !relay && !unknown) return '—';
  if (!unknown && (!direct || !relay)) return direct ? 'Direct' : 'TURN';
  let out = '';
  if (direct) out = direct + ' direct';
  if (relay) out = out ? out + ' · ' + relay + ' TURN' : relay + ' TURN';
  if (unknown) out = out ? out + ' · ' + unknown + ' unknown' : unknown + ' unknown';
  return out;
}
