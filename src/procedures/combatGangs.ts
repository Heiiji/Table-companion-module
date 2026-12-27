import { flagValue, FLAG_KEYS } from "./upsertShared.js";
import { systemId, type CombatantLike } from "../foundry/runtime.js";
import { isLinked } from "./combatLife.js";

/**
 * A Knight gang (`bande`) fights as one: its linked tokens are one creature,
 * so they are one fighter to the app, whose turn is that of the first of them
 * in Foundry's order. The turns of the others change nothing there. Gangs of
 * unlinked tokens are as many gangs, each with its own Cohesion.
 */
const gangOf = (c: CombatantLike): string | undefined =>
  systemId() === "knight" && c.actor?.type === "bande" && isLinked(c)
    ? (c.actorId ?? undefined)
    : undefined;

/** The combatants that are one fighter with `c`: its gang's, or itself. */
export function sameFighter(
  combatants: CombatantLike[],
  c: CombatantLike,
): CombatantLike[] {
  const gang = gangOf(c);
  return gang === undefined
    ? [c]
    : combatants.filter((o) => gangOf(o) === gang);
}

/** By place in `turns`, the combatant the app knows there; undefined where a
 * gang seen before plays again. A gang goes by the one the app has a key for,
 * whatever the order becomes. */
export function appFighters(
  turns: CombatantLike[],
): (CombatantLike | undefined)[] {
  const known = new Map<string, CombatantLike>();
  for (const c of turns) {
    const gang = gangOf(c);
    if (gang === undefined) continue;
    const held = known.get(gang);
    if (!held || (!isKeyed(held) && isKeyed(c))) known.set(gang, c);
  }
  const seen = new Set<string>();
  return turns.map((c) => {
    const gang = gangOf(c);
    if (gang === undefined) return c;
    if (seen.has(gang)) return undefined;
    seen.add(gang);
    return known.get(gang);
  });
}

const isKeyed = (c: CombatantLike) =>
  typeof flagValue(c, FLAG_KEYS.combatantKey) === "string";

/** How many turns the app counts from one place of the order, a round and a
 * turn in it, to a later one: a gang that plays again is none. */
export function appTurnsBetween(
  turns: CombatantLike[],
  [round, turn]: [number, number],
  [toRound, toTurn]: [number, number],
): number {
  const fighters = appFighters(turns);
  let count = 0;
  for (
    let at = round * turns.length + turn + 1;
    at <= toRound * turns.length + toTurn;
    at++
  )
    if (fighters[at % turns.length]) count++;
  return count;
}

/** Whose turn it is to the app while Foundry is at `index`: the last one
 * before a gang that plays again. */
export function appTurnAt(
  turns: CombatantLike[],
  index: number,
): CombatantLike | undefined {
  return appFighters(turns)
    .slice(0, index + 1)
    .findLast((c) => c !== undefined);
}
