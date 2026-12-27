import {
  type ActorLike,
  type CombatLike,
  type CombatantLike,
  systemId,
} from "../foundry/runtime.js";
import {
  agentReadsStates,
  creatureStates,
  statesValue,
  writeStates,
  type CombatStatesV1,
} from "./combatStates.js";
import {
  contentsOf,
  docId,
  finiteAt,
  hasPath,
  integer,
  record,
  valueAt,
} from "./upsertShared.js";

/**
 * The hit points a creature carries into a combat, and its fall, as the combat
 * mirror reads and writes them (`life`, `defeated`). Always through the
 * combatant's own Actor: a token that is not linked has its own, which keeps
 * only what differs from the world's Actor. Writing that Actor instead would
 * wound every token of it that is still intact.
 *
 * Never a player's character: its counters have their own lanes.
 */

/** Gauge by gauge, those the creature has. `hp` is also Knight's `sante`, a
 * bande's cohesion included; `temp`, the temporary hit points, 0 for none. */
export interface CombatLifeV1 {
  hp?: number;
  temp?: number;
  armour?: number;
  energy?: number;
}

export interface CombatFighterV1 {
  life?: CombatLifeV1;
  /** Out of the fight, as the combat tracker shows it. */
  defeated?: boolean;
  /** Its own states by key, 1 for one without a value: the whole set. */
  states?: CombatStatesV1;
}

export const GAUGES = ["hp", "temp", "armour", "energy"] as const;
type Gauge = (typeof GAUGES)[number];

const MAX_LIFE = 1_000_000;

/** Where a gauge is stored, and its prepared maximum when it has one. */
type Pools = Partial<Record<Gauge, { value: string; max?: string }>>;

const pool = (name: string) => ({ value: `${name}.value`, max: `${name}.max` });
/** Stored empty as often as 0: the same thing, and always said. */
const TEMP = { value: "attributes.hp.temp" };
const SANTE = pool("sante");
const ARMOUR = pool("armure");
const ENERGY = pool("energie");

/** The creatures of each system, by Actor type. A Knight gauge the Actor's
 * `options` switch off is not read; force field, shield, resilience and a
 * bande's overflow stay on each side. */
const CREATURES: Record<string, Record<string, Pools>> = {
  dnd5e: {
    npc: {
      hp: {
        value: "attributes.hp.value",
        // Prepared: `max + tempmax`.
        max: "attributes.hp.effectiveMax",
      },
      temp: TEMP,
    },
  },
  pf2e: { npc: { hp: pool("attributes.hp"), temp: TEMP } },
  knight: {
    pnj: { hp: SANTE, armour: ARMOUR, energy: ENERGY },
    creature: { hp: SANTE, armour: ARMOUR, energy: ENERGY },
    bande: { hp: SANTE },
    vehicule: { armour: ARMOUR, energy: ENERGY },
  },
};

/** What it takes to touch a creature, as its system prepares it: its armor
 * class, or a Knight creature's Défense and Réaction. Its conditions and
 * effects are counted already. Only read: the app never writes it. */
export interface CombatScoresV1 {
  defense?: number;
  reaction?: number;
}

const SCORES: Record<string, Record<keyof CombatScoresV1, string | null>> = {
  dnd5e: { defense: "attributes.ac.value", reaction: null },
  pf2e: { defense: "attributes.ac.value", reaction: null },
  knight: { defense: "defense.value", reaction: "reaction.value" },
};
const MAX_SCORE = 1000;

/** Whether the paired backend said it reads them (`CAP_COMBAT_SCORES`). */
let readsScores = false;

/** Recorded by the channel from each verified backend hello / hello.ack. */
export function setAgentReadsScores(on: boolean): void {
  readsScores = on;
}

export function agentReadsScores(): boolean {
  return readsScores && agentReadsLife();
}

function scoresOf(actor: ActorLike): CombatScoresV1 | undefined {
  const scores: CombatScoresV1 = {};
  for (const [name, path] of Object.entries(SCORES[systemId()] ?? {})) {
    const value = path === null ? undefined : finiteAt(actor.system, path);
    if (value !== undefined)
      scores[name as keyof CombatScoresV1] = Math.min(MAX_SCORE, whole(value));
  }
  return Object.keys(scores).length ? scores : undefined;
}

export function supportsCombatLife(): boolean {
  return systemId() in CREATURES;
}

/** Whether the paired backend said, on its last verified hello / hello.ack,
 * that it reads the creatures' life (`CAP_COMBAT_LIFE`). */
let readsLife = false;

/** Recorded by the channel from each verified backend hello / hello.ack. */
export function setAgentReadsLife(on: boolean): void {
  readsLife = on;
}

export function agentReadsLife(): boolean {
  return readsLife && supportsCombatLife();
}

function poolsOf(actor: ActorLike | null | undefined): Pools | undefined {
  const pools = CREATURES[systemId()]?.[actor?.type ?? ""];
  if (!actor || !pools) return undefined;
  return Object.fromEntries(
    Object.entries(pools).filter(
      ([gauge, { value }]) =>
        (gauge === "temp" || hasPath(actor.system, value)) &&
        valueAt(actor.system, `options.${value.split(".")[0]}`) !== false,
    ),
  );
}

const whole = (value: number) =>
  Math.min(MAX_LIFE, Math.max(0, Math.floor(value)));

function gauges(actor: ActorLike, pools: Pools, of: "value" | "max") {
  const life: CombatLifeV1 = {};
  for (const gauge of GAUGES) {
    const path = pools[gauge]?.[of];
    if (path === undefined) continue;
    const value =
      finiteAt(actor.system, path) ?? (gauge === "temp" ? 0 : undefined);
    if (value !== undefined) life[gauge] = whole(value);
  }
  return Object.keys(life).length ? life : undefined;
}

/** What a combatant shows of its creature, or null for a player's character,
 * and for a combatant that is no creature of its own. */
export function fighterState(c: CombatantLike): {
  linked: boolean;
  life: CombatLifeV1;
  defeated: boolean;
  states?: CombatStatesV1;
  lifeMax?: CombatLifeV1;
  scores?: CombatScoresV1;
} | null {
  const actor = c.actor;
  const pools = poolsOf(actor);
  const life = actor && pools && gauges(actor, pools, "value");
  if (!actor || !life) return null;
  // No token, of an Actor whose tokens are creatures of their own: written on
  // the Actor, its wounds would be every new token's.
  if (!c.token && !isLinked(c)) return null;
  const lifeMax = gauges(actor, pools, "max");
  const scores = agentReadsScores() ? scoresOf(actor) : undefined;
  return {
    linked: isLinked(c),
    life,
    defeated: isDefeated(c),
    ...(agentReadsStates() && { states: creatureStates(actor) }),
    ...(lifeMax && { lifeMax }),
    ...(scores && { scores }),
  };
}

/** Whether the combatant is the world's Actor itself: its token is linked, or
 * would be. */
export const isLinked = (c: CombatantLike): boolean =>
  (c.token ?? c.actor?.prototypeToken)?.actorLink === true;

/** The status counts too: a damage card of Knight sets it and leaves
 * `defeated` as it was. */
const isDefeated = (c: CombatantLike): boolean =>
  c.isDefeated === true || c.defeated === true;

/** The `life`, `defeated` and `states` a combatant of a request carries. */
export function fighterValues(
  p: { life?: unknown; defeated?: unknown; states?: unknown },
  path: string,
  invalid: (message: string) => never,
): CombatFighterV1 {
  const fighter: CombatFighterV1 = {};
  if (p.life !== undefined) {
    const said = record(p.life, `${path}.life`, [...GAUGES]);
    const life: CombatLifeV1 = {};
    for (const gauge of GAUGES)
      if (said[gauge] !== undefined)
        life[gauge] = integer(
          said[gauge],
          `${path}.life.${gauge}`,
          0,
          MAX_LIFE,
        );
    if (!Object.keys(life).length) invalid(`${path}.life says no gauge`);
    fighter.life = life;
  }
  if (p.defeated !== undefined) {
    if (typeof p.defeated !== "boolean")
      invalid(`${path}.defeated must be a boolean`);
    fighter.defeated = p.defeated;
  }
  if (p.states !== undefined)
    fighter.states = statesValue(p.states, `${path}.states`, invalid);
  return fighter;
}

/** Foundry's status of the fallen. */
function defeatedStatus(): string {
  const config = (globalThis as { CONFIG?: unknown }).CONFIG as
    { specialStatusEffects?: { DEFEATED?: string } } | undefined;
  return config?.specialStatusEffects?.DEFEATED ?? "dead";
}

/** Writes what the app changed of a creature, on the combatant's own Actor:
 * its hit points in one update, never above their maximum, its states, then its
 * fall as the combat tracker marks it. `keeps` says a value is Foundry's to
 * keep; `refused`, the states it did not take last time. Answers what it took of
 * the states asked. */
export async function writeFighter(
  combat: CombatLike,
  c: CombatantLike,
  asked: CombatFighterV1,
  keeps: <T>(
    now: T,
    value: T,
    of: (f: CombatFighterV1) => T | undefined,
  ) => boolean,
  refused: ReadonlySet<string>,
): Promise<{ took: CombatStatesV1; refused: string[] } | undefined> {
  const now = fighterState(c);
  const actor = c.actor;
  if (!now || !actor) return undefined;
  const pools = poolsOf(actor)!;
  const changes: Record<string, unknown> = {};
  for (const gauge of GAUGES) {
    const value = asked.life?.[gauge];
    const shown = now.life[gauge];
    if (value === undefined || shown === undefined || shown === value) continue;
    if (keeps(shown, value, (f) => f.life?.[gauge])) continue;
    const most = now.lifeMax?.[gauge];
    changes[`system.${pools[gauge]!.value}`] =
      most === undefined ? value : Math.min(value, most);
  }
  if (Object.keys(changes).length) await actor.update(changes);
  const states =
    asked.states &&
    (await writeStates(
      actor,
      asked.states,
      (held, value, key) =>
        keeps(held, value, (f) => f.states && (f.states[key] ?? 0)),
      refused,
    ));
  const defeated = asked.defeated;
  if (
    defeated !== undefined &&
    // Read again: a system may mark the fall on the update above.
    isDefeated(c) !== defeated &&
    !keeps(now.defeated, defeated, (f) => f.defeated)
  ) {
    if (c.defeated !== defeated)
      await combat.updateEmbeddedDocuments("Combatant", [
        { _id: docId(c), defeated },
      ]);
    // On a linked token the status would outlive the combat, and leave the
    // creature out of the next one: its combatant alone is marked.
    if (!defeated || !isLinked(c))
      await actor.toggleStatusEffect?.(defeatedStatus(), {
        overlay: true,
        active: defeated,
      });
  }
  return states;
}

/** True for a change of `actor` a shared combat shows. */
export function isFighter(
  actor: ActorLike | null | undefined,
  combats: Iterable<CombatLike>,
): boolean {
  if (!poolsOf(actor)) return false;
  return [...combats].some((combat) =>
    contentsOf(combat.combatants).some(
      (c) => c.actor === actor || (c.actorId && c.actorId === docId(actor!)),
    ),
  );
}
