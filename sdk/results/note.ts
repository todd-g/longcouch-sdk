/** One side of a score: the team as the game's reader names it ("cowboys"), or the player's name. */
export interface ScoreSide {
  readonly team?: string;
  readonly name?: string;
  readonly points: number;
}

/** A score game's scoreboard: every side's points, and the quarter (1–4) or overtime when the game has them. */
export interface ScoreState {
  readonly kind: 'score';
  readonly sides: readonly ScoreSide[];
  readonly quarter?: number;
  readonly overtime?: true;
}

/** A race, for the player who saved the clip: their place of how many racers, and their lap of how many while they race. */
export interface RaceState {
  readonly kind: 'race';
  readonly place: number;
  readonly of: number;
  readonly lap?: number;
  readonly laps?: number;
}

/** Where the game stood. */
export type NoteState = ScoreState | RaceState;
