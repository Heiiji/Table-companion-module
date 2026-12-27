import type { Channel } from "../rpc/channel.js";
import type { Procedure } from "../rpc/registry.js";
import {
  foundryHooks,
  gameCombats,
  type ActorLike,
  type CombatLike,
  type CombatantLike,
} from "../foundry/runtime.js";
import { isResponder } from "../setup/election.js";
import { pairedAgentUserId } from "../setup/identity.js";
import {
  agentReadsLife,
  agentReadsScores,
  fighterState,
  isFighter,
  type CombatLifeV1,
  type CombatScoresV1,
} from "./combatLife.js";
import { appFighters, appTurnAt } from "./combatGangs.js";
import {
  agentReadsStates,
  combatAutomation,
  isStateItem,
  type CombatStatesV1,
} from "./combatStates.js";
import { isAutomationSetting } from "./pf2eStates.js";
import { MAX_ENVELOPE_BYTES } from "../constants.js";
import {
  appName,
  PF2E_NAMES_SETTING,
  combatSyncSettled,
  combatSyncTaken,
  readsHidden,
  supportsCombatSyncV1Runtime,
  writtenValues,
  type CombatValuesV1,
} from "./combatSync.js";
import {
  FLAG_KEYS,
  bindingId,
  contentsOf,
  docId,
  documentId,
  flagValue,
  type Dict,
} from "./upsertShared.js";

/**
 * The way back of the combat mirror: every Combat of the world as the
 * companion apps read it (`combat.state.v1`), in Foundry's own turn order with
 * the active combatant named, and our flags (the app combat a Combat mirrors,
 * the last sequence applied, the app entry a combatant mirrors). A signed-only
 * read: the backend reads it after each handshake and whenever the elected
 * responder nudges it with the content-free `combat.state` event, so only a
 * signed reply ever carries the combats.
 */

/** The « combats changed » nudge: no content, the backend reads
 * `combat.state.v1` (signed) in answer. */
export const COMBAT_STATE_EVENT = "combat.state";

const MAX_COMBATS = 16;
const MAX_COMBATANTS = 64;
const MAX_ROUND = 9999;
const MAX_INITIATIVE = 1_000_000;
const DEBOUNCE_MS = 250;

interface CombatantStateV1 {
  id: string;
  actorId: string | null;
  name: string;
  initiative: number | null;
  hidden: boolean;
  appKey: string | null;
  /** Of a creature, for a backend that reads it. Not linked: its token has hit
   * points of its own. */
  linked?: boolean;
  life?: CombatLifeV1;
  defeated?: boolean;
  states?: CombatStatesV1;
  lifeMax?: CombatLifeV1;
  /** What it takes to touch it. */
  scores?: CombatScoresV1;
}

interface CombatStateEntryV1 {
  id: string;
  active: boolean;
  round: number;
  activeCombatantId: string | null;
  appCombatId: string | null;
  appliedSequence: number | null;
  combatants: CombatantStateV1[];
  /** What the app last asked this Combat to show, stored with
   * `appliedSequence`; only for a backend that reads it. */
  written?: CombatValuesV1;
}

export interface CombatStateV1 {
  schemaVersion: 1;
  truncated: boolean;
  combats: CombatStateEntryV1[];
  /** The states a Pathfinder world lowers itself at the end of a turn. */
  automation?: { frightened: boolean; stunned: boolean };
}

/** Whether the paired backend said, on its last verified hello / hello.ack,
 * that it reads `written` (`CAP_COMBAT_STATE_WRITTEN`). */
let readsWritten = false;

/** Recorded by the channel from each verified backend hello / hello.ack. */
export function setAgentReadsWritten(on: boolean): void {
  readsWritten = on;
}

export function agentReadsWritten(): boolean {
  return readsWritten;
}

const idOrNull = (value: unknown, pattern: RegExp): string | null =>
  typeof value === "string" && pattern.test(value) ? value : null;

function combatantState(c: CombatantLike): CombatantStateV1 | null {
  const id = idOrNull(docId(c), documentId);
  if (!id) return null;
  const init = c.initiative;
  return {
    id,
    actorId: idOrNull(c.actorId, documentId),
    name: appName(c.name),
    initiative:
      typeof init === "number" && Number.isFinite(init)
        ? Math.max(-MAX_INITIATIVE, Math.min(MAX_INITIATIVE, init))
        : null,
    hidden: readsHidden(c),
    appKey: idOrNull(flagValue(c, FLAG_KEYS.combatantKey), bindingId),
    ...(agentReadsLife() && fighterState(c)),
  };
}

/** `written` as this backend reads it. */
function readableWritten(combat: CombatLike): CombatValuesV1 | null {
  const written = readsWritten ? writtenValues(combat) : null;
  if (!written || (agentReadsLife() && agentReadsStates())) return written;
  return {
    ...written,
    combatants: written.combatants.map((c) => {
      const { key, name, initiative, hidden, life, defeated } = c;
      return {
        key,
        name,
        initiative,
        hidden,
        ...(agentReadsLife() && {
          ...(life && { life }),
          ...(defeated !== undefined && { defeated }),
        }),
      };
    }),
  };
}

function combatState(
  combat: CombatLike,
  cut: () => void,
): CombatStateEntryV1 | null {
  const id = idOrNull(docId(combat), documentId);
  if (!id) return null;
  const flag = flagValue(combat, FLAG_KEYS.combatSync);
  const sync = typeof flag === "object" && flag !== null ? (flag as Dict) : {};
  const round = Number.isInteger(combat.round)
    ? Math.max(0, Math.min(MAX_ROUND, combat.round as number))
    : 0;
  // Foundry's turn order; a Combat whose turns were never set up yet falls
  // back to its collection order.
  const ordered = combat.turns?.length
    ? combat.turns
    : contentsOf(combat.combatants);
  const combatants = appFighters(ordered)
    .map((c) => c && combatantState(c))
    .filter((c): c is CombatantStateV1 => !!c);
  if (combatants.length > MAX_COMBATANTS) {
    combatants.length = MAX_COMBATANTS;
    cut();
  }
  const playing =
    combat.combatant ??
    (combat.turn != null ? combat.turns?.[combat.turn] : undefined);
  const place = ordered.findIndex((c) => docId(c) === docId(playing ?? {}));
  const current = place < 0 ? playing : appTurnAt(ordered, place);
  const sequence = sync.appliedRevision;
  const written = readableWritten(combat);
  return {
    id,
    active: combat.active === true,
    round,
    activeCombatantId:
      round >= 1 ? idOrNull(docId(current ?? undefined), documentId) : null,
    appCombatId: idOrNull(sync.combatId, bindingId),
    appliedSequence:
      Number.isSafeInteger(sequence) && (sequence as number) >= 1
        ? (sequence as number)
        : null,
    combatants,
    ...(written && { written }),
  };
}

/** Flagged first, then started, then active, then by id: the caps never cut
 * the combat the app shares. */
function rank(a: CombatStateEntryV1, b: CombatStateEntryV1): number {
  return (
    Number(b.appCombatId !== null) - Number(a.appCombatId !== null) ||
    Number(b.round >= 1) - Number(a.round >= 1) ||
    Number(b.active) - Number(a.active) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** The snapshot of every Combat of the world. */
export function combatStateV1Snapshot(): CombatStateV1 {
  let truncated = false;
  const cut = () => (truncated = true);
  const combats = contentsOf(gameCombats())
    .map((c) => combatState(c, cut))
    .filter((c): c is CombatStateEntryV1 => c !== null)
    .sort(rank);
  if (combats.length > MAX_COMBATS) {
    combats.length = MAX_COMBATS;
    truncated = true;
  }
  const automation = agentReadsStates() ? combatAutomation() : null;
  const state: CombatStateV1 = {
    schemaVersion: 1,
    truncated,
    combats,
    ...(automation && { automation }),
  };
  // A crowd with many states each: the first combat (the app's) keeps them
  // longest. Left out, a creature's states are unknown, never none.
  for (const kept of [1, 0]) {
    if (utf8Length(JSON.stringify(state)) <= MAX_STATE_BYTES) break;
    for (const { combatants, written } of combats.slice(kept))
      for (const c of [...combatants, ...(written?.combatants ?? [])])
        delete c.states;
  }
  return state;
}

/** Under the envelope cap, with room for the reply around it. */
const MAX_STATE_BYTES = MAX_ENVELOPE_BYTES - 8 * 1024;

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/** `combat.state.v1`: the snapshot, on demand (a read; no argument), never of
 * a request half applied. */
export const combatStateV1: Procedure = async () => {
  await combatSyncSettled();
  return combatStateV1Snapshot();
};

const COMBAT_HOOKS = [
  "createCombat",
  "updateCombat",
  "deleteCombat",
  "createCombatant",
  "updateCombatant",
  "deleteCombatant",
];

/**
 * Nudge the backend on every Combat or Combatant change, from the elected
 * responder only and once paired: an empty `combat.state` event, answered by
 * a signed `combat.state.v1` read. The hooks fire on every client for every
 * change of the world, whatever scene this tab views, so one responder sees
 * them all. Debounced: a mirror write or a combat start is several document
 * writes. Also sent shortly after start and when a user (dis)connects (a new
 * responder speaks).
 */
export function startCombatStateWatcher(channel: Channel): void {
  if (!supportsCombatSyncV1Runtime()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const publish = () => {
    timer = undefined;
    if (!isResponder() || !pairedAgentUserId() || !combatSyncTaken()) return;
    channel.emitEvent(COMBAT_STATE_EVENT, {});
  };
  const schedule = (delay = DEBOUNCE_MS) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(publish, delay);
  };
  const hooks = foundryHooks();
  for (const hook of COMBAT_HOOKS) hooks?.on(hook, () => schedule());
  // pf2e: a token that shows its name to the players, or no longer.
  hooks?.on("updateToken", (_token: unknown, changes: unknown) => {
    const { displayName, actorLink } = (changes ?? {}) as Dict;
    if (displayName !== undefined || actorLink !== undefined) schedule();
  });
  for (const hook of ["createSetting", "updateSetting"])
    hooks?.on(hook, (setting: unknown) => {
      const key = (setting as Dict | undefined)?.key;
      if (
        key === PF2E_NAMES_SETTING ||
        (agentReadsStates() && isAutomationSetting(key))
      )
        schedule();
    });
  // A creature of a combat is hurt, healed, falls or rises. A token's own Actor
  // fires the same hooks as the world's, on every client.
  const creature = (actor: unknown) => {
    if (
      agentReadsLife() &&
      isFighter(actor as ActorLike, contentsOf(gameCombats()))
    )
      schedule();
  };
  hooks?.on("updateActor", (actor: unknown, changes: unknown) => {
    if ((changes as Dict | undefined)?.system !== undefined) creature(actor);
  });
  const parentOf = (doc: unknown) =>
    (doc as { parent?: unknown } | undefined)?.parent;
  for (const hook of [
    "createActiveEffect",
    "updateActiveEffect",
    "deleteActiveEffect",
  ])
    hooks?.on(hook, (effect: unknown) => creature(parentOf(effect)));
  // pf2e keeps its conditions as Items; everywhere an armor is one.
  for (const hook of ["createItem", "updateItem", "deleteItem"])
    hooks?.on(hook, (item: unknown) => {
      if (agentReadsScores() || (agentReadsStates() && isStateItem(item)))
        creature(parentOf(item));
    });
  // An automation switched on or off changes who counts a state down.
  hooks?.on("clientSettingChanged", (key: unknown) => {
    if (agentReadsStates() && isAutomationSetting(key)) schedule();
  });
  // A tab that becomes the responder (a GM joined or left) says it too.
  hooks?.on("userConnected", () => schedule(1000));
  schedule(1000);
}
