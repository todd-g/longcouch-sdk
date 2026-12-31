/**
 * What a reader keeps for `now` (a clip's top line, web/src/clip-notes), in
 * the match's `seen`. Every key starts with NOW: `watch` never reads one, so
 * keeping them can't change a moment, a restart or a result. They travel in
 * the observer's snapshot like the rest of `seen`.
 */
import type { RaceState } from './note.ts';

export const NOW = 'now:';

/** Remove every key kept for `now` that starts with `prefix` (all of them by default). */
export const forgetNow = (seen: Map<string, number>, prefix = NOW): void => {
  if (seen.size === 0) return;
  // Deleting the key being visited is safe in a Map iteration.
  for (const key of seen.keys()) if (key.startsWith(prefix)) seen.delete(key);
};

const RACE = `${NOW}race:`;

/** One player's place at a look: `lap` while they race, none once they're over the line. */
export interface KeptPlace {
  readonly port: number;
  readonly place: number;
  readonly lap?: number;
}

/** Keep a race's places at this look, replacing the last look's: of how many racers, of how many laps. */
export const keepRace = (seen: Map<string, number>, of: number, laps: number, places: readonly KeptPlace[]): void => {
  forgetNow(seen, RACE);
  seen.set(`${RACE}of`, of);
  seen.set(`${RACE}laps`, laps);
  for (let i = 0; i < places.length; i++) {
    const p = places[i]!;
    seen.set(`${RACE}place:${p.port}`, p.place);
    if (p.lap !== undefined) seen.set(`${RACE}lap:${p.port}`, p.lap);
  }
};

/** The place `keepRace` kept for the player at `port`, or null. */
export const raceNow = (seen: ReadonlyMap<string, number>, port: number | null): RaceState | null => {
  if (port === null) return null;
  const of = seen.get(`${RACE}of`);
  const laps = seen.get(`${RACE}laps`);
  const place = seen.get(`${RACE}place:${port}`);
  const lap = seen.get(`${RACE}lap:${port}`);
  if (of === undefined || place === undefined) return null;
  if (lap === undefined || laps === undefined) return { kind: 'race', place, of };
  return { kind: 'race', place, of, lap, laps };
};
