import {
  gameCombats,
  type ActorLike,
  type CombatantLike,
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
