import type { Format, Team } from './types';

export interface ScoreState {
  points: Record<Team, number>;
  games: Record<Team, number>;
  server: Team;
  /** Doubles: which player (0 or 1) of each team stands in the right service court. */
  rightCourt: Record<Team, 0 | 1>;
  finishedGames: Record<Team, number>[];
  matchWinner: Team | null;
}

export interface RallyResult {
  gameWon: Team | null;
  matchWon: Team | null;
}

const other = (t: Team): Team => (t === 'us' ? 'them' : 'us');

/** Rally-point scoring to 21, win by two, capped at 30, best of three games. */
export class Scoreboard {
  private s: ScoreState;
  private history: string[] = [];

  constructor(readonly format: Format, firstServer: Team = 'us') {
    this.s = {
      points: { us: 0, them: 0 },
      games: { us: 0, them: 0 },
      server: firstServer,
      rightCourt: { us: 0, them: 0 },
      finishedGames: [],
      matchWinner: null,
    };
  }

  get state(): Readonly<ScoreState> {
    return this.s;
  }

  get canUndo() {
    return this.history.length > 0;
  }

  /** The serve goes from the right court on an even score, left on odd. */
  get serviceCourt(): 'right' | 'left' {
    return this.s.points[this.s.server] % 2 === 0 ? 'right' : 'left';
  }

  /** Index of the serving player within the serving team (always 0 in singles). */
  get serverIndex(): 0 | 1 {
    if (this.format === 'singles') return 0;
    const right = this.s.rightCourt[this.s.server];
    return this.serviceCourt === 'right' ? right : ((1 - right) as 0 | 1);
  }

  rallyWon(team: Team): RallyResult {
    if (this.s.matchWinner) return { gameWon: null, matchWon: this.s.matchWinner };
    this.history.push(JSON.stringify(this.s));
    const s = this.s;
    // The serving pair swap courts when they win the rally; receivers never move.
    if (s.server === team) s.rightCourt[team] = (1 - s.rightCourt[team]) as 0 | 1;
    s.points[team]++;
    s.server = team;

    const p = s.points[team], q = s.points[other(team)];
    if ((p >= 21 && p - q >= 2) || p === 30) {
      s.games[team]++;
      s.finishedGames.push({ ...s.points });
      s.points = { us: 0, them: 0 };
      s.rightCourt = { us: 0, them: 0 };
      if (s.games[team] === 2) s.matchWinner = team;
      return { gameWon: team, matchWon: s.matchWinner };
    }
    return { gameWon: null, matchWon: null };
  }

  undo(): boolean {
    const prev = this.history.pop();
    if (!prev) return false;
    this.s = JSON.parse(prev);
    return true;
  }
}
