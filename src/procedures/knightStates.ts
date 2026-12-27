import type { ActorLike } from "../foundry/runtime.js";
import { contentsOf, invalid, type Dict } from "./upsertShared.js";

/**
 * The Knight system's statuses, there or not: they carry no value. `dead` is
 * not one of them: it is a combatant's fall (combatLife.ts).
 */
export const KNIGHT_STATUSES = [
  "barrage",
  "choc",
  "couvertreaction",
  "degatscontinus",
  "demoralisant",
  "designation",
  "exposer",
  "fumigene",
  "immobilisation",
  "lumiere",
  "parasitage",
  "peur",
  "soumission",
  "terrifiant",
] as const;

const KNOWN: ReadonlySet<string> = new Set(KNIGHT_STATUSES);

/** The statuses the Actor wears by itself: an effect in force that carries one
 * and nothing else, the only ones Foundry's own toggle takes away. An effect
 * with several is the Gamemaster's own making. */
export function currentStatuses(actor: ActorLike): Set<string> {
  const held = new Set<string>();
  for (const effect of contentsOf(actor.effects) as Dict[]) {
    const statuses = [...((effect.statuses as Iterable<string>) ?? [])];
    if (effect.disabled !== true && statuses.length === 1)
      if (KNOWN.has(statuses[0]!)) held.add(statuses[0]!);
  }
  return held;
}

/** The `conditions` of a request: known ids, each once. */
export function statusesValue(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) invalid(`${path} must be an array`);
  const seen = new Set<string>();
  for (const id of value as unknown[]) {
    if (typeof id !== "string" || !KNOWN.has(id))
      invalid(`${path} holds an unknown status id`);
    if (seen.has(id as string)) invalid(`${path} holds a duplicate id`);
    seen.add(id as string);
  }
  return [...seen];
}

/** Whether this version of the system has the status: Foundry's toggle throws
 * for one it does not know. */
function isOffered(id: string): boolean {
  const config = (globalThis as { CONFIG?: unknown }).CONFIG as
    { statusEffects?: Iterable<{ id?: string }> } | undefined;
  const offered = config?.statusEffects;
  return !offered || [...offered].some((status) => status.id === id);
}

/** Brings the Actor's statuses to `wanted`, by Foundry's own toggle, and
 * answers those that did not take. */
export async function writeStatuses(
  actor: ActorLike,
  wanted: ReadonlySet<string>,
): Promise<string[]> {
  const held = currentStatuses(actor);
  const moved = KNIGHT_STATUSES.filter((id) => wanted.has(id) !== held.has(id));
  for (const id of moved.filter(isOffered))
    await actor.toggleStatusEffect?.(id, { active: wanted.has(id) });
  const after = currentStatuses(actor);
  return moved.filter((id) => wanted.has(id) !== after.has(id));
}
