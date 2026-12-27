import {
  foundryGame,
  gameCombats,
  type ActorLike,
  type CombatantLike,
  type TokenLike,
} from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import { FLAG_KEYS, contentsOf, docId, flagValue } from "./upsertShared.js";

/** The combatant the app knows as `key` (its row in the combat), or none. */
export function combatantOf(key: string): CombatantLike | undefined {
  return contentsOf(gameCombats())
    .flatMap((combat) => contentsOf(combat.combatants))
    .find((c) => flagValue(c, FLAG_KEYS.combatantKey) === key);
}

/**
 * The creature that acts as the combatant `key`: its token's own Actor, so
 * its own conditions, and never those of another token of the same Actor.
 * `actorId` is the world's Actor the app names: a key given to another
 * creature since is refused.
 */
export function fighterOf(
  procedure: string,
  key: string,
  actorId: string,
): { combatant: CombatantLike; actor: ActorLike } {
  const combatant = combatantOf(key);
  const actor = combatant?.actor;
  if (!combatant || !actor || docId(actor) !== actorId)
    throw new RpcError(
      "combatant_not_found",
      `${procedure}: no combatant of that Actor carries that key`,
    );
  return { combatant, actor };
}

/** Rolls currently lending the Gamemaster other targets, and the ones they
 * have. */
let lent: { targets: unknown; rolls: number } | null = null;

/**
 * Runs `roll` with the responder Gamemaster's targets swapped for `token`, or
 * for nobody, then puts the very same set back: nothing is untargeted, no hook
 * fires, and the Gamemaster's selection is unchanged after the call. The last
 * of overlapping rolls puts it back.
 */
export async function aimingAt<T>(
  token: TokenLike | null | undefined,
  roll: () => Promise<T>,
): Promise<T> {
  const user = foundryGame()?.user as { targets?: unknown } | undefined;
  if (!user) return roll();
  const loan = (lent ??= { targets: user.targets, rolls: 0 });
  loan.rolls++;
  user.targets = new Set(token ? [{ document: token }] : []);
  try {
    return await roll();
  } finally {
    if (--loan.rolls === 0) {
      user.targets = loan.targets;
      lent = null;
    }
  }
}

export const withoutGmTargets = <T>(roll: () => Promise<T>): Promise<T> =>
  aimingAt(null, roll);
