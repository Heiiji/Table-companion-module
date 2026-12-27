import {
  dnd5eRulesVersion,
  systemId,
  type ActorItemLike,
  type ActorLike,
} from "../foundry/runtime.js";
import {
  DND5E_CONDITION_IDS,
  MAX_EXHAUSTION,
  currentConditions,
} from "./dnd5eResources.js";
import {
  KNIGHT_STATUSES,
  currentStatuses,
  writeStatuses,
} from "./knightStates.js";
import {
  PF2E_CONDITION_SLUGS,
  conditionWrites,
  freeConditions,
} from "./pf2eResources.js";
import {
  effectWrites,
  readAutomation,
  type Pf2eCustomStateV1,
} from "./pf2eStates.js";
import { finiteAt, record } from "./upsertShared.js";

/**
 * The states of a creature in a combat, as the combat mirror reads and writes
 * them. Always through the combatant's own Actor, like its hit points
 * (combatLife.ts): a state set on the world's Actor would come down on every
 * token of it. The writers are the systems' own lanes'.
 */

/** By key, 1 for a state without a value, as all of Knight's. */
export type CombatStatesV1 = Record<string, number>;

const EXHAUSTION = "exhaustion";
const MAX_STATES = 64;
const MAX_VALUE = 99;
const STATE_KEY = /^[a-z][a-z0-9-]{0,31}$/;

/** The states the app and this system both know. The 2014 rules keep their own
 * exhaustion. */
function knownStates(): ReadonlySet<string> {
  switch (systemId()) {
    case "dnd5e":
      return new Set<string>(
        dnd5eRulesVersion() === "legacy"
          ? DND5E_CONDITION_IDS
          : [...DND5E_CONDITION_IDS, EXHAUSTION],
      );
    case "pf2e":
      return new Set<string>(PF2E_CONDITION_SLUGS);
    case "knight":
      return new Set<string>(KNIGHT_STATUSES);
    default:
      return new Set();
  }
}

export function supportsCombatStates(): boolean {
  return knownStates().size > 0;
}

/** Whether the paired backend said, on its last verified hello / hello.ack,
 * that it reads the creatures' states (`CAP_COMBAT_STATES`). */
let readsStates = false;

/** Recorded by the channel from each verified backend hello / hello.ack. */
export function setAgentReadsStates(on: boolean): void {
  readsStates = on;
}

export function agentReadsStates(): boolean {
  return readsStates && supportsCombatStates();
}

/** The creature's own states: not one another state grants, nor one a rule
 * locks. */
export function creatureStates(actor: ActorLike): CombatStatesV1 {
  if (systemId() === "pf2e") return freeConditions(actor);
  const held: CombatStatesV1 = {};
  if (systemId() === "knight") {
    for (const id of currentStatuses(actor)) held[id] = 1;
    return held;
  }
  for (const id of currentConditions(actor)) held[id] = 1;
  const level = finiteAt(actor.system, "attributes.exhaustion") ?? 0;
  if (level >= 1 && knownStates().has(EXHAUSTION))
    held[EXHAUSTION] = Math.min(level, MAX_EXHAUSTION);
  return held;
}

/** The states a pf2e world's own modules lower at the end of a turn. */
export function combatAutomation(): {
  frightened: boolean;
  stunned: boolean;
} | null {
  if (systemId() !== "pf2e") return null;
  const { frightened, stunned } = readAutomation().automation;
  return { frightened, stunned };
}

/** The `states` of a request, held to the app's bounds. */
export function statesValue(
  value: unknown,
  path: string,
  invalid: (message: string) => never,
): CombatStatesV1 {
  const keys =
    typeof value === "object" && value !== null ? Object.keys(value) : [];
  const said = record(value, path, keys);
  if (keys.length > MAX_STATES)
    invalid(`${path} holds more than ${MAX_STATES} states`);
  const states: CombatStatesV1 = {};
  for (const key of keys) {
    const level = said[key];
    if (
      !STATE_KEY.test(key) ||
      !Number.isInteger(level) ||
      (level as number) < 1 ||
      (level as number) > MAX_VALUE
    )
      invalid(`${path}.${key} must be a known state within 1-${MAX_VALUE}`);
    states[key] = level as number;
  }
  return states;
}

/** Writes what the app changed of a creature's states, and answers what it took
 * of `asked`: an immune creature has none of it. `refused` are the ones it did
 * not take last time: not tried again. */
export async function writeStates(
  actor: ActorLike,
  asked: CombatStatesV1,
  keeps: (now: number, value: number, key: string) => boolean,
  refused: ReadonlySet<string>,
): Promise<{ took: CombatStatesV1; refused: string[] }> {
  const now = creatureStates(actor);
  const wanted: CombatStatesV1 = {};
  const took = { ...asked };
  const again: string[] = [];
  for (const key of knownStates()) {
    const held = now[key] ?? 0;
    const value = asked[key] ?? 0;
    if (held === value || keeps(held, value, key)) continue;
    if (held === 0 && refused.has(key)) {
      again.push(key);
      delete took[key];
    } else wanted[key] = value;
  }
  if (!Object.keys(wanted).length) return { took, refused: again };
  if (systemId() === "knight") {
    const now = new Set(Object.keys(creatureStates(actor)));
    for (const [id, value] of Object.entries(wanted))
      if (value > 0) now.add(id);
      else now.delete(id);
    await writeStatuses(actor, now);
  } else if (systemId() === "pf2e") {
    for (const write of conditionWrites(actor, wanted, new Set(), [], {
      hpLoss: 0,
    }))
      await write();
  } else {
    const { [EXHAUSTION]: level, ...conditions } = wanted;
    // A level, moved by the stored number: toggled, dnd5e would add one.
    if (level !== undefined)
      await actor.update({ "system.attributes.exhaustion": level });
    for (const [id, value] of Object.entries(conditions))
      await actor.toggleStatusEffect?.(id, { active: value > 0 });
  }
  const after = creatureStates(actor);
  for (const key of Object.keys(wanted)) {
    if (after[key]) took[key] = after[key];
    else delete took[key];
    if (wanted[key] && !after[key]) again.push(key);
  }
  return { took, refused: again };
}

/** Brings the custom states a Pathfinder creature wears to `states`. */
export async function writeEffects(
  actor: ActorLike,
  states: Pf2eCustomStateV1[],
): Promise<void> {
  if (systemId() !== "pf2e") return;
  for (const write of await effectWrites(actor, states, new Set(), []))
    await write();
}

/** An Item whose coming, change or going moves a creature's states. */
export function isStateItem(item: unknown): item is ActorItemLike {
  return (
    systemId() === "pf2e" &&
    (item as ActorItemLike | undefined)?.type === "condition"
  );
}
