import {
  foundryHooks,
  systemId,
  type CombatLike,
  type HooksLike,
} from "../foundry/runtime.js";
import { docId, type Dict } from "./upsertShared.js";

/**
 * A turn the app ended is one of Foundry's own « next turn », the function of
 * its button: the world's automations (a condition that goes down, a card at
 * the end of a turn, an effect that runs out, the world clock) run once for
 * each, as if the Gamemaster had clicked. The mirror's mark goes in the very
 * update that moves the turn, through the hook Foundry calls before it, so no
 * read ever sees one without the other.
 */

/** Systems whose turns are played. Elsewhere the turn is set quietly: their
 * own turn hooks were not checked against what the app already does. dnd5e
 * gives back the uses of its items at a turn's bounds, and knight does nothing:
 * the app counts neither. */
const PLAYS_TURNS: ReadonlySet<string> = new Set(["pf2e", "dnd5e", "knight"]);

export function playsTurns(): boolean {
  return PLAYS_TURNS.has(systemId());
}

/** How long one turn's automations may hold the next: pf2e notes the round a
 * turn starts in after the fact, and would note the wrong one. */
const TURN_EVENTS_MS = 2_000;

/** How long the turns of one request may wait in all: well under the time the
 * backend gives an answer. Past it the turns still play, without waiting. */
const REQUEST_WAIT_MS = 5_000;

/** A « next turn » clicked this soon after a turn came from the app was aimed
 * at the turn before: the hand was already on its way. */
const LATE_CLICK_MS = 400;

/** The update option that tells every browser the app moved this turn. */
const OUR_TURN = "tableCompanionTurn";

const hooks = (): HooksLike => {
  const found = foundryHooks();
  if (!found) throw new Error("Foundry Hooks is unavailable");
  return found;
};

/** Calls `move`, one of Foundry's own, adding `mark` to what it is about to
 * write. False: Foundry wrote nothing (a module took the function over). */
async function marked(
  combat: CombatLike,
  move: () => Promise<unknown>,
  names: string[],
  mark: (data: Dict) => Dict,
  waitMs = TURN_EVENTS_MS,
): Promise<boolean> {
  let wrote = false;
  const ids = names.map(
    (name) =>
      [
        name,
        hooks().on(name, (which: CombatLike, data: Dict, options?: Dict) => {
          if (which !== combat) return;
          wrote = true;
          Object.assign(data, mark(data));
          if (options) options[OUR_TURN] = true;
        }),
      ] as const,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over: number | undefined;
  const settled = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(waitMs, 0));
    // Called once the turn's automations are done.
    over = hooks().on("combatTurnChange", (which: CombatLike) => {
      if (which === combat) resolve();
    });
  });
  try {
    await move();
    if (wrote) await settled;
  } finally {
    clearTimeout(timer);
    for (const [name, id] of ids) hooks().off?.(name, id);
    if (over !== undefined) hooks().off?.("combatTurnChange", over);
  }
  return wrote;
}

/** Where a Combat is in its own order, as one number. */
const place = (combat: CombatLike, round: number, turn: number): number =>
  round * (combat.turns?.length ?? 0) + turn;

const placeNow = (combat: CombatLike): number =>
  place(combat, combat.round ?? 0, combat.turn ?? -1);

/** How many turns lie between two places of a Combat's order, each a round and
 * a turn in it. */
export function turnsBetween(
  combat: CombatLike,
  from: [number, number],
  to: [number, number],
): number {
  return place(combat, ...to) - place(combat, ...from);
}

/**
 * Plays the turns up to `round` / the combatant `target`, one by one, each with
 * the mark `mark` gives for where it lands and how many are left (0: arrived).
 * Foundry may pass over the target (a defeated combatant): it stops where it
 * landed, never a turn more, and the app follows. « still »: Foundry does not
 * move; « taken »: somebody else moved it meanwhile.
 */
export async function playTurns(
  combat: CombatLike,
  round: number,
  target: string,
  mark: (round: number, turn: number, left: number) => Dict,
): Promise<"arrived" | "still" | "taken"> {
  const goal = () =>
    place(
      combat,
      round,
      (combat.turns ?? []).findIndex((c) => docId(c) === target),
    );
  const until = Date.now() + REQUEST_WAIT_MS;
  for (let steps = combat.turns?.length ?? 0; steps > 0; steps--) {
    const from = placeNow(combat);
    let landing = NaN;
    let went = false;
    const wrote = await marked(
      combat,
      async () => {
        await combat.nextTurn!();
        went = placeNow(combat) !== from;
      },
      ["combatTurn", "combatRound"],
      (data) => {
        const to = { round: Number(data.round), turn: Number(data.turn ?? 0) };
        landing = place(combat, to.round, to.turn);
        return mark(to.round, to.turn, Math.max(goal() - landing, 0));
      },
      Math.min(TURN_EVENTS_MS, until - Date.now()),
    );
    if (!wrote || !went) return "still";
    if (placeNow(combat) !== landing) return "taken";
    if (landing >= goal()) return "arrived";
  }
  return "still";
}

/** The options of a turn moved back: Foundry's own, which gives the world its
 * time back and plays nothing. */
export function turnMoveOptions(
  combat: CombatLike,
  round: number,
  turn: number,
): Dict {
  const delta = combat.getTimeDelta?.(
    combat.round ?? 0,
    combat.turn ?? null,
    round,
    turn,
  );
  return {
    direction: -1,
    ...(delta !== undefined && { worldTime: { delta } }),
  };
}

/** Begins a Combat as Foundry's button does, its first turn included. */
export function beginCombat(
  combat: CombatLike,
  mark: () => Dict,
): Promise<boolean> {
  return marked(combat, () => combat.startCombat!(), ["combatStart"], mark);
}

/** Holds back a late click on the combat tracker's « next turn » or « next
 * round » (`LATE_CLICK_MS`). The click, never the update: a module that passes
 * a turn by itself clicks nothing. */
export function startLateClickGuard(): void {
  let movedAt = -Infinity;
  foundryHooks()?.on(
    "updateCombat",
    (_combat: unknown, _changes: unknown, options?: Dict) => {
      if (options?.[OUR_TURN] === true) movedAt = Date.now();
    },
  );
  globalThis.document?.addEventListener(
    "click",
    (event) => {
      if (Date.now() - movedAt >= LATE_CLICK_MS) return;
      const button = (event.target as Element | null)?.closest?.(
        '[data-action="nextTurn"], [data-action="nextRound"]',
      );
      if (!button) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    { capture: true },
  );
}
