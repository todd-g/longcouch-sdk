/**
 * What the readers use at runtime, apart from the schemas in types.ts (which
 * re-exports these): code that only shows results, like the sessions pages'
 * bundle (results-entry.ts), imports the readers' names without pulling in
 * Effect.
 */
import type { Observation, PlayerResult } from './types.ts';

/** Moments kept per result. Past this, later ones are dropped and `timelineCut` says so. */
export const TIMELINE_MAX = 240;

export const IDLE: Observation = { phase: 'idle' };
export const PLAY: Observation = { phase: 'play' };

/**
 * Standard competition ranking: 1-based, ties share a place and the next
 * place skips (scores 9, 7, 7, 3 rank 1, 2, 2, 4).
 */
export const rankBy = (scores: readonly number[], better: 'high' | 'low'): number[] =>
  scores.map((s) => 1 + scores.filter((t) => (better === 'high' ? t > s : t < s)).length);

/** Ports of the players with the best (lowest) place. */
export const bestPlaced = (players: readonly PlayerResult[]): number[] => {
  const places = players.flatMap((p) => (p.place === null ? [] : [p.place]));
  if (places.length === 0) return [];
  const best = Math.min(...places);
  return players.flatMap((p) => (p.place === best ? [p.port] : []));
};
