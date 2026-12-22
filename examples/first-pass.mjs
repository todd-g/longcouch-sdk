// Each registration owns its own state. History rebuilds state with effects muted.
export default function firstPass() {
  let announced = false;
  return {
    id: 'first-pass',
    meta: {
      id: 'first-pass', type: 'moment-plugin', name: 'First pass',
      summary: 'Announce the first lead change of each round.',
      scope: { kind: 'genre', genres: ['racing'] },
    },
    onRoundStart() { announced = false; },
    onMoment(moment, ctx) {
      if (announced || moment.kind !== 'lead' || moment.by === null) return;
      announced = true;
      const name = moment.byLabel || 'Player ' + (moment.by + 1);
      ctx.banner(name + ' takes the lead');
    },
  };
}
