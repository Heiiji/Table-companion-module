import { MODULE_ID } from "../constants.js";
import {
  actorImplementation,
  deletionEntry,
  forcedReplacement,
  foundryGame,
  foundryGeneration,
  gameActors,
  gamePacks,
  systemId,
  systemVersion,
  type ActorLike,
  type ActorsLike,
  type Dict,
  type PackDocumentLike,
} from "../foundry/runtime.js";
import { RpcError } from "../rpc/errors.js";
import { pairedAgentUserId } from "../setup/identity.js";
import { canonicalize } from "../util/canonicalJson.js";
import { log } from "../util/log.js";

/**
 * Shared plumbing for the durable actor-provisioning procedures
 * (`actor.upsert.v1` for the Knight PC type, `npc.upsert.v1` for the Knight
 * pnj type). Everything here is deliberately actor-type-agnostic: the strict
 * validation primitives, the Foundry collection accessors, the GM + exact
 * runtime gate, the create/lookup/convergence steps both lanes run in the same
 * order, and the `flags["table-companion"].binding` identity that both lanes
 * share so one characterId can never bind two Actors. Type-specific mapping
 * stays in each procedure's own file.
 */

export type {
  ActorItemLike,
  ActorLike,
  ActorsLike,
  Dict,
} from "../foundry/runtime.js";

/** The request/result/flag schema version both provisioning lanes speak. */
export const SCHEMA_VERSION = 1;

/** How an upsert reached its Actor: made it, took over an explicitly assigned
 * unbound one, or found the one already bound to this character. */
export type Outcome = "created" | "adopted" | "updated";

const OUTCOMES: readonly string[] = ["created", "adopted", "updated"];

export interface BindingV1 {
  schemaVersion: 1;
  worldId: string;
  tableId: string;
  characterId: string;
  /** The tables this Actor was taken from, oldest first (Knight lanes). */
  previous?: PreviousHolderV1[];
}

/** A table + character that held the Actor before, and when it lost it. */
export interface PreviousHolderV1 {
  tableId: string;
  characterId: string;
  at: string;
}

/** How many previous holders a binding keeps. */
const MAX_PREVIOUS = 16;

/** The history of a stored binding; a malformed one reads as empty. */
function previousOf(value: unknown): PreviousHolderV1[] {
  if (
    !Array.isArray(value) ||
    !value.every(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        typeof e.tableId === "string" &&
        typeof e.characterId === "string" &&
        typeof e.at === "string",
    )
  )
    return [];
  return value.map(({ tableId, characterId, at }) => ({
    tableId,
    characterId,
    at,
  }));
}

/** Foundry document ownership levels used by the provisioning lanes. */
export const OWNERSHIP_NONE = 0;
export const OWNERSHIP_LIMITED = 1;
export const OWNERSHIP_OBSERVER = 2;
export const OWNERSHIP_OWNER = 3;

const utf8 = new TextEncoder();

export function invalid(message: string): never {
  throw new RpcError("invalid_args", message);
}

export function record(
  value: unknown,
  path: string,
  allowed: readonly string[],
): Dict {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid(`${path} must be an object`);
  }
  const out = value as Dict;
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(out)) {
    if (!allowedSet.has(key)) invalid(`${path}.${key} is not allowed`);
  }
  return out;
}

export function text(
  value: unknown,
  path: string,
  max: number,
  required = false,
): string {
  if (typeof value !== "string") return invalid(`${path} must be a string`);
  if (
    value.includes("\0") ||
    [...value].length > max ||
    (required && value.trim() === "")
  ) {
    return invalid(`${path} is empty, too long, or contains NUL`);
  }
  return value;
}

export function integer(
  value: unknown,
  path: string,
  min: number,
  max: number,
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < min ||
    (value as number) > max
  ) {
    return invalid(`${path} must be an integer in ${min}-${max}`);
  }
  return value as number;
}

export function identifier(
  value: unknown,
  path: string,
  pattern: RegExp,
): string {
  const id = text(value, path, 128, true);
  if (!pattern.test(id))
    return invalid(`${path} has an invalid identifier shape`);
  return id;
}

export const bindingId = /^[A-Za-z0-9._-]{1,128}$/;
export const foundryId = /^[A-Za-z0-9_-]{1,64}$/;
/** Foundry's randomID(16) shape. */
export const documentId = /^[A-Za-z0-9]{16}$/;
/** A lowercase RFC 4122 UUID, as the app writes one. */
export const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function oneOf<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
): T {
  if (!allowed.includes(value as T))
    invalid(`${path} must be one of ${allowed.join(", ")}`);
  return value as T;
}

export function list(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max)
    invalid(`${path} must be an array of at most ${max} entries`);
  return value;
}

/** The value at a dotted path, or undefined. */
export function valueAt(root: unknown, path: string): unknown {
  let current = root;
  for (const key of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Dict)[key];
  }
  return current;
}

export function hasPath(root: unknown, path: string): boolean {
  let current = root;
  for (const key of path.split(".")) {
    if (typeof current !== "object" || current === null || !(key in current))
      return false;
    current = (current as Dict)[key];
  }
  return true;
}

/** The finite number at a dotted path, or undefined. */
export function finiteAt(root: unknown, path: string): number | undefined {
  const v = valueAt(root, path);
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** The fields every live lane opens with: the binding and the Actor the app
 * expects to write. */
export interface LiveHeaderV1<T extends string> {
  schemaVersion: 1;
  actorType: T;
  worldId: string;
  tableId: string;
  characterId: string;
  expectedActorId: string;
}

export const LIVE_HEADER_KEYS = [
  "schemaVersion",
  "actorType",
  "worldId",
  "tableId",
  "characterId",
  "expectedActorId",
] as const;

export function liveHeader<T extends string>(
  p: Dict,
  actorType: T,
): LiveHeaderV1<T> {
  if (p.schemaVersion !== SCHEMA_VERSION) invalid("schemaVersion must be 1");
  if (p.actorType !== actorType) invalid(`actorType must be ${actorType}`);
  return {
    schemaVersion: 1,
    actorType,
    worldId: identifier(p.worldId, "worldId", bindingId),
    tableId: identifier(p.tableId, "tableId", bindingId),
    characterId: identifier(p.characterId, "characterId", bindingId),
    expectedActorId: identifier(
      p.expectedActorId,
      "expectedActorId",
      documentId,
    ),
  };
}

/** A live lane's ordering counter. */
export const liveSequence = (p: Dict): number =>
  integer(p.sequence, "sequence", 1, Number.MAX_SAFE_INTEGER);

/** The five Knight aspects, in the order both actor types store them. */
export const ASPECT_KEYS = [
  "chair",
  "bete",
  "machine",
  "dame",
  "masque",
] as const;
type AspectKey = (typeof ASPECT_KEYS)[number];
export type AspectScoresV1 = Record<AspectKey, number>;

/** Parse the exact five-aspect object. Both the PC base scores and the pnj
 * direct values are whole numbers in 0-20 (the upstream schema default max). */
export function parseAspectScores(value: unknown): AspectScoresV1 {
  const p = record(value, "aspects", ASPECT_KEYS);
  const aspect = (key: AspectKey): number =>
    integer(p[key], `aspects.${key}`, 0, 20);
  return {
    chair: aspect("chair"),
    bete: aspect("bete"),
    machine: aspect("machine"),
    dame: aspect("dame"),
    masque: aspect("masque"),
  };
}

/**
 * The system releases each system-specific write lane was verified on: the
 * release its write paths were derived from (`floor`) and the newest major
 * checked (`major`). A later minor or patch of a verified major is accepted:
 * the releases inspected so far change data preparation, not the stored paths
 * these lanes write. A release below the floor, or of a later major (which may
 * move those paths), is refused as `unsupported_runtime` rather than written
 * in a shape it may not understand. Read lanes do not consult this table.
 *
 * - `knight`: every Knight lane (PC and pnj provisioning, live resources,
 *   items, attacks), from the PC and pnj fixtures captured on 3.58.33.
 * - `dnd5e`: the Fifth Edition live-resources lane, derived from 6.0.6.
 * - `pf2e`: Pathfinder 2e character draft and completion, derived from 8.6.1
 *   (source-derived, never confirmed against a live world).
 * - `pf2eResources`: Pathfinder 2e live resources, whose APIs and paths also
 *   match 8.5.1.
 */
export const VERIFIED_SYSTEM_VERSIONS = {
  knight: { floor: "3.58.33", major: 3 },
  dnd5e: { floor: "6.0.0", major: 6 },
  pf2e: { floor: "8.6.1", major: 8 },
  pf2eResources: { floor: "8.5.1", major: 8 },
} as const;

type VerifiedLane = keyof typeof VERIFIED_SYSTEM_VERSIONS;

/** True only for a plain `major.minor.patch` string inside `lane`'s verified
 * range: at or above its floor, and no later major. */
export function isVerifiedSystemVersion(
  version: unknown,
  lane: VerifiedLane,
): version is string {
  const { floor, major } = VERIFIED_SYSTEM_VERSIONS[lane];
  return (
    isAtLeastVersion(version, floor) && Number(version.split(".")[0]) <= major
  );
}

/** A lane's verified range as the « requires … » messages name it. */
function verifiedRange(lane: VerifiedLane): string {
  const { floor, major } = VERIFIED_SYSTEM_VERSIONS[lane];
  return `${floor} or a later ${major}.x`;
}

/** Oldest Foundry core generation the Knight actor mapping runs on. There is
 * no upper bound: a newer Foundry generation is accepted (the mapping writes
 * system data, which the system defines), and a release that proves breaking
 * is handled when it happens. */
export const MINIMUM_KNIGHT_UPSERT_FOUNDRY_GENERATION = 13;

/** Oldest Knight system version the actor mappings run on. */
export const MINIMUM_KNIGHT_UPSERT_SYSTEM_VERSION =
  VERIFIED_SYSTEM_VERSIONS.knight.floor;

/** The admitted versions as the « requires Knight … » messages name them. */
export const KNIGHT_UPSERT_SYSTEM_VERSION_LABEL = verifiedRange("knight");

const STRICT_VERSION = /^\d+\.\d+\.\d+$/;

/** True only for a plain `major.minor.patch` Knight version in the verified
 * range ("v3.58.33", "3.58.33-beta", "3.58.32", "4.0.0" and non-strings are
 * all refused). */
export function isAdmittedKnightSystemVersion(
  version: unknown,
): version is string {
  return isVerifiedSystemVersion(version, "knight");
}

/** True only for a plain `major.minor.patch` string at or above `floor`,
 * compared numerically (no prefix, no pre-release suffix). */
export function isAtLeastVersion(
  version: unknown,
  floor: string,
): version is string {
  if (typeof version !== "string" || !STRICT_VERSION.test(version))
    return false;
  const have = version.split(".").map(Number);
  const min = floor.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (have[i] !== min[i]) return have[i] > min[i];
  return true;
}

/** Runtime gate for the Knight lanes admitted by this release: a Knight
 * version in the verified range, on Foundry 13 or any later generation. It
 * decides whether the lanes are registered at all, and each procedure repeats
 * it before touching the world. Every Knight lane reads the same range, so
 * moving it moves them together. */
export function supportsKnightActorUpsertV1Runtime(): boolean {
  return (
    systemId() === "knight" &&
    isAdmittedKnightSystemVersion(systemVersion()) &&
    foundryGeneration() >= MINIMUM_KNIGHT_UPSERT_FOUNDRY_GENERATION
  );
}

/** dnd5e 6.x itself requires Foundry 14. */
export const MINIMUM_DND5E_RESOURCES_FOUNDRY_GENERATION = 14;

/** The « requires … » wording of the Fifth Edition lane's refusals. */
export const DND5E_RESOURCES_REQUIREMENT = `dnd5e ${verifiedRange("dnd5e")} on Foundry ${MINIMUM_DND5E_RESOURCES_FOUNDRY_GENERATION} or later`;

/** Runtime gate for `dnd5e.resources.v1`: dnd5e in its verified range, on
 * Foundry 14 or later. It decides registration, and the handler repeats it
 * before touching the world. */
export function supportsDnd5eResourcesV1Runtime(): boolean {
  return (
    systemId() === "dnd5e" &&
    isVerifiedSystemVersion(systemVersion(), "dnd5e") &&
    foundryGeneration() >= MINIMUM_DND5E_RESOURCES_FOUNDRY_GENERATION
  );
}

/** pf2e 8.x itself runs on Foundry 14 only. */
export const MINIMUM_PF2E_FOUNDRY_GENERATION = 14;

/** The « requires … » wording of the Pathfinder 2e draft lanes' refusals. */
export const PF2E_REQUIREMENT = `pf2e ${verifiedRange("pf2e")} on Foundry ${MINIMUM_PF2E_FOUNDRY_GENERATION}`;

/** Runtime gate for `pf2e.actor.upsert.v1` and `pf2e.actor.complete.v1`: the
 * pf2e system (not a sibling built from the same tree, such as sf2e) in its
 * verified range, on Foundry 14 or later. It decides registration, and the
 * handler repeats it before touching the world. */
export function supportsPf2eActorUpsertV1Runtime(): boolean {
  return (
    systemId() === "pf2e" &&
    isVerifiedSystemVersion(systemVersion(), "pf2e") &&
    foundryGeneration() >= MINIMUM_PF2E_FOUNDRY_GENERATION
  );
}

export const PF2E_RESOURCES_REQUIREMENT = `pf2e ${verifiedRange("pf2eResources")} on Foundry ${MINIMUM_PF2E_FOUNDRY_GENERATION}`;

/** The handler repeats this gate and probes the condition and item APIs
 * before writing; missing APIs still fail closed. */
export function supportsPf2eResourcesV1Runtime(): boolean {
  return (
    systemId() === "pf2e" &&
    isVerifiedSystemVersion(systemVersion(), "pf2eResources") &&
    foundryGeneration() >= MINIMUM_PF2E_FOUNDRY_GENERATION
  );
}

/** pf2e's currency APIs on an Actor's prepared inventory (source-derived,
 * pf2e 8.5.1 and 8.6.1 `actor/inventory/index.ts:94-133` addCurrency,
 * `:135-250` removeCurrency; the inventory is built in `actor/base.ts`
 * prepareBaseData). */
export function hasPf2eCurrencyApis(actor: ActorLike): boolean {
  return (
    typeof actor.inventory?.addCurrency === "function" &&
    typeof actor.inventory?.removeCurrency === "function"
  );
}

/** Gate of the `pf2eSheetWritesV1` token: the resources lane's runtime, with
 * pf2e's currency APIs. They live on each Actor's prepared inventory, so a
 * character of the world answers; a world without one answers by the lane's
 * verified range, and the handler probes the written Actor again before
 * touching it. */
export function supportsPf2eSheetWritesV1Runtime(): boolean {
  if (!supportsPf2eResourcesV1Runtime()) return false;
  const pc = contentsOf(gameActors()).find((a) => a.type === "character");
  return pc === undefined || hasPf2eCurrencyApis(pc);
}

/** Every world-writing procedure runs only in a GM responder's browser. */
export function assertGMResponder(procedure: string): void {
  if (!foundryGame()?.user?.isGM)
    throw new RpcError(
      "permission_denied",
      `${procedure} requires a GM responder`,
    );
}

/**
 * The gate both Knight lanes repeat before touching the world: the responder
 * must be a GM, and the runtime must be a Knight/Foundry pair the mapping was
 * verified against (the same check that decides registration).
 * `procedure` names the lane in the error message.
 */
export function assertKnightUpsertAuthority(procedure: string): void {
  assertLaneAuthority(
    procedure,
    supportsKnightActorUpsertV1Runtime,
    `Knight ${KNIGHT_UPSERT_SYSTEM_VERSION_LABEL} on Foundry ${MINIMUM_KNIGHT_UPSERT_FOUNDRY_GENERATION} or later`,
  );
}

/** A GM responder on a runtime the lane was verified against, else the
 * refusal: `unsupported_runtime` naming the `requirement`. */
export function assertLaneAuthority(
  procedure: string,
  supported: () => boolean,
  requirement: string,
): void {
  assertGMResponder(procedure);
  if (!supported())
    throw new RpcError(
      "unsupported_runtime",
      `${procedure} requires ${requirement}`,
    );
}
export function actorCollection(): ActorsLike {
  const actors = gameActors();
  if (!actors)
    throw new RpcError(
      "unsupported_runtime",
      "Foundry game.actors is unavailable",
    );
  return actors;
}

/** The documents of a Foundry collection, whichever shape the runtime exposes
 * (`contents`, an iterable, or both, depending on the generation). */
export function contentsOf<T>(
  collection: { contents?: T[] } | Iterable<T> | null | undefined,
): T[] {
  if (!collection) return [];
  if ("contents" in collection && Array.isArray(collection.contents))
    return collection.contents;
  if (Symbol.iterator in collection) return [...(collection as Iterable<T>)];
  return [];
}

/** A Foundry document's id, or "" when it has none. */
export function docId(
  doc: { id?: string; _id?: string } | null | undefined,
): string {
  return doc?.id ?? doc?._id ?? "";
}

/** The documents of `ids` in the pack `packId`, by id, fetched in ONE server
 * request; an id the pack does not hold (or a missing pack) is absent. */
export async function packDocuments(
  packId: string,
  ids: Iterable<string>,
): Promise<Map<string, PackDocumentLike>> {
  const wanted = [...new Set(ids)];
  const pack = gamePacks()?.get(packId);
  if (!pack || wanted.length === 0) return new Map();
  const docs = await pack.getDocuments({ _id__in: wanted });
  return new Map(docs.map((doc) => [docId(doc), doc]));
}

/** The keys this module stores under `flags["table-companion"]`. */
export const FLAG_KEYS = {
  binding: "binding",
  actorUpsert: "actorUpsertV1",
  actorResources: "actorResourcesV1",
  actorOwner: "actorOwnerV1",
  dnd5eResources: "dnd5eResourcesV1",
  pf2eUpsert: "pf2eUpsertV1",
  pf2eCreated: "pf2eUpsertCreatedV1",
  pf2eComplete: "pf2eCompleteV1",
  pf2eResources: "pf2eResourcesV1",
  npcUpsert: "npcUpsertV1",
  characterCreation: "characterCreationV1",
  minorMotivation: "actorUpsertMinorMotivationV1",
  equipmentCatalogId: "equipmentCatalogId",
  equipmentCatalogVariant: "equipmentCatalogVariantV1",
  equipmentCatalogSource: "equipmentCatalogSourceV1",
  entryId: "entryId",
  armourCatalogId: "armourCatalogId",
  writeStamp: "writeStamp",
  combatSync: "combatSync",
  combatantKey: "key",
} as const;

type FlagDoc = {
  getFlag?(namespace: string, key: string): unknown;
  flags?: Dict;
};

export function flagValue(doc: FlagDoc, key: string): unknown {
  if (typeof doc.getFlag === "function") return doc.getFlag(MODULE_ID, key);
  const namespace = doc.flags?.[MODULE_ID];
  return typeof namespace === "object" && namespace !== null
    ? (namespace as Dict)[key]
    : undefined;
}

/** A schema-1 object flag that `isValid` accepts, or null: a missing or
 * malformed record reads as absent. */
export function flagRecord(
  doc: FlagDoc,
  key: string,
  isValid: (p: Dict) => boolean,
): Dict | null {
  const value = flagValue(doc, key);
  if (typeof value !== "object" || value === null) return null;
  const p = value as Dict;
  return p.schemaVersion === 1 && isValid(p) ? p : null;
}

export function bindingOf(actor: ActorLike): BindingV1 | null {
  const p = flagRecord(
    actor,
    FLAG_KEYS.binding,
    (p) =>
      typeof p.worldId === "string" &&
      typeof p.tableId === "string" &&
      typeof p.characterId === "string",
  );
  if (!p) return null;
  return {
    schemaVersion: 1,
    worldId: p.worldId as string,
    tableId: p.tableId as string,
    characterId: p.characterId as string,
    ...(p.previous === undefined ? {} : { previous: previousOf(p.previous) }),
  };
}

/** True when `binding` names the same character as `expected`: the table and
 * character ids, which the app keeps for good. The world id is the backend's
 * id of the world link and changes when the world is unlinked and linked
 * again, so it is not part of the identity. */
export function sameCharacter(
  binding: BindingV1 | null,
  expected: { tableId: string; characterId: string },
): boolean {
  return (
    binding?.schemaVersion === 1 &&
    binding.tableId === expected.tableId &&
    binding.characterId === expected.characterId
  );
}

/** The binding a request asks for: its world, table and character ids. */
export function bindingFor(req: {
  worldId: string;
  tableId: string;
  characterId: string;
}): BindingV1 {
  return {
    schemaVersion: 1,
    worldId: req.worldId,
    tableId: req.tableId,
    characterId: req.characterId,
  };
}

/** The one Actor bound to this character, or undefined when none is. The one
 * carrying the binding's world id too wins: an older Actor bound under a
 * previous link of the world is ignored. Two candidates at the same rank
 * (typically a copy made by Foundry's « Duplicate », which keeps the flags)
 * are resolved without guessing: to the Actor the request names, when it is
 * one of them; without one, to the only candidate that is not a recorded
 * duplicate of another (Foundry stores the source's uuid in
 * `_stats.duplicateSource`). Otherwise the upsert refuses. */
export function uniqueBoundActor(
  collection: ActorsLike,
  binding: BindingV1,
  expectedActorId?: string,
): ActorLike | undefined {
  const same = contentsOf(collection).filter((actor) =>
    sameCharacter(bindingOf(actor), binding),
  );
  const exact = same.filter(
    (actor) => bindingOf(actor)?.worldId === binding.worldId,
  );
  if (exact.length === 1) return exact[0];
  const candidates = exact.length > 1 ? exact : same;
  if (candidates.length <= 1) return candidates[0];
  const served =
    expectedActorId === undefined
      ? onlyOriginal(candidates)
      : candidates.find((actor) => docId(actor) === expectedActorId);
  if (served) return served;
  throw new RpcError(
    "binding_collision",
    "multiple Actors carry this Table Companion binding",
  );
}

/** The one candidate no other candidate is a recorded copy of: an Actor whose
 * `_stats.duplicateSource` names another candidate is a copy. Undefined when
 * that leaves more than one (a source not recorded, as before Foundry kept
 * it, after a compendium round trip, or for a clone made without it). */
function onlyOriginal(candidates: ActorLike[]): ActorLike | undefined {
  const uuids = new Set(candidates.map((actor) => `Actor.${docId(actor)}`));
  const originals = candidates.filter(
    (actor) => !uuids.has(String(actor._stats?.duplicateSource)),
  );
  return originals.length === 1 ? originals[0] : undefined;
}

/** The creation option the module's own Actor creation carries, so the
 * `preCreateActor` hook never strips a binding the module stamps on purpose. */
export const PROVISIONING_OPTION = "tableCompanionProvisioning";

/**
 * `preCreateActor` hook (it runs on the client that creates the Actor): a new
 * Actor that arrives carrying this module's binding while another Actor of the
 * world already carries the same table and character — a copy made by
 * Foundry's « Duplicate », or a re-import — loses this module's flags before
 * it is saved, so it becomes an ordinary unbound Actor and the original keeps
 * its link. The module's own creation (`PROVISIONING_OPTION`) is left alone.
 */
export function stripDuplicatedBinding(
  doc: ActorLike & { updateSource?(changes: Dict): unknown },
  _data: unknown,
  options: Dict | undefined,
): void {
  if (options?.[PROVISIONING_OPTION]) return;
  const binding = bindingOf(doc);
  if (!binding) return;
  const held = contentsOf(gameActors()).some(
    (actor) => actor !== doc && sameCharacter(bindingOf(actor), binding),
  );
  if (!held || typeof doc.updateSource !== "function") return;
  const [key, value] = deletionEntry(MODULE_ID);
  doc.updateSource({ flags: { [key]: value } });
  log.warn(
    `removed the Table Companion link from the new Actor "${doc.name ?? ""}": another Actor already carries it (table ${binding.tableId}, character ${binding.characterId})`,
  );
}

/** The digests a stored result of `actor` may carry for `req` at the same
 * revision: the request's own, and, when the Actor is still bound under a
 * previous world id, the digest of the same request under that id (a re-send
 * after the world was linked again carries the same content). */
export async function replayDigests(
  req: { worldId: string },
  actor: ActorLike,
  digest: string,
): Promise<string[]> {
  const bound = bindingOf(actor)?.worldId;
  if (bound === undefined || bound === req.worldId) return [digest];
  return [digest, await canonicalDigest({ ...req, worldId: bound })];
}

/** The lane records another table leaves on an Actor (stored results with
 * their revision, digest and `written` values), dropped when the Actor is
 * taken over. */
const LANE_RECORDS = [
  FLAG_KEYS.actorResources,
  FLAG_KEYS.actorUpsert,
  FLAG_KEYS.npcUpsert,
] as const;

/** When the backend gates writes by table every lane takes over, so every
 * lane's record is another table's to drop. */
const GATED_LANE_RECORDS = [
  ...LANE_RECORDS,
  FLAG_KEYS.dnd5eResources,
  FLAG_KEYS.pf2eUpsert,
  FLAG_KEYS.pf2eComplete,
  FLAG_KEYS.pf2eResources,
] as const;

/** Whether the paired backend said, on its last verified hello / hello.ack,
 * that it gates writes by table (`CAP_TABLE_GATE`). */
let tableGate = false;

/** Recorded by the channel from each verified backend hello / hello.ack. */
export function setAgentTableGate(on: boolean): void {
  tableGate = on;
}

/** True when the backend follows one table per world: only that table's
 * writes reach this module, so taking an Actor or Combat over from another
 * table can no longer flip back and forth. */
export function agentGatesByTable(): boolean {
  return tableGate;
}

/** The take-over options a lane resolves with: its own (`undefined` on the
 * lanes that never take over), or, when the backend gates by table, a
 * take-over that also takes back an Actor this character lost. */
function gatedOptions(options?: TakeoverOptions): TakeoverOptions | undefined {
  return tableGate ? { takeover: true, reclaim: true } : options;
}

/** Options of the Knight lanes, which take over an Actor another table holds
 * (the other systems' lanes never do). `reclaim`: a table that lost the Actor
 * takes it back. */
export interface TakeoverOptions {
  takeover: true;
  reclaim?: boolean;
}

/** May the request take over `bound`, an Actor bound to another character?
 * Never within one table (two characters on one Actor is a defect); never
 * automatically for a table that lost it (`binding_lost`) unless it reclaims
 * it. Without the option the binding is a conflict, as on every other lane. */
export function assertTakeover(
  bound: BindingV1,
  req: { tableId: string; characterId: string },
  conflict: string,
  laneOptions?: TakeoverOptions,
): void {
  const options = gatedOptions(laneOptions);
  if (!options?.takeover || bound.tableId === req.tableId)
    throw new RpcError("binding_conflict", conflict);
  if (!options.reclaim && lostBy(bound, req))
    throw new RpcError("binding_lost", "another table took this Actor over");
}

function lostBy(
  bound: BindingV1 | null,
  req: { tableId: string; characterId: string },
): boolean {
  return (bound?.previous ?? []).some(
    (e) => e.tableId === req.tableId && e.characterId === req.characterId,
  );
}

/** Refuse `binding_lost` when another table took over this character's Actor:
 * a lane about to create one (or to answer `deleted_link`) would otherwise
 * make a second Actor of the same character. */
export function assertNotLost(
  collection: ActorsLike,
  req: { tableId: string; characterId: string },
): void {
  if (contentsOf(collection).some((actor) => lostBy(bindingOf(actor), req)))
    throw new RpcError("binding_lost", "another table took this Actor over");
}

/** When the backend gates writes by table: the Actor another table took from
 * this character (its history names it), for the lane to take back instead
 * of creating a second one; undefined otherwise. Without the gate this is
 * `assertNotLost`. */
export function lostActor(
  collection: ActorsLike,
  req: { tableId: string; characterId: string },
): ActorLike | undefined {
  if (!tableGate) {
    assertNotLost(collection, req);
    return undefined;
  }
  return contentsOf(collection).find((actor) => lostBy(bindingOf(actor), req));
}

/** Hand `actor` to the request's character now, in its own update read back
 * (Foundry drops a refused update without an error), when the backend gates by
 * table and another table holds it. The lanes that never took over before
 * call it once the Actor is resolved, so they read no other table's record.
 * True when it took the Actor. */
export async function takeOverGated(
  actor: ActorLike,
  req: { worldId: string; tableId: string; characterId: string },
): Promise<boolean> {
  const patch = tableGate ? takeoverPatch(actor, req) : undefined;
  if (!patch) return false;
  await actor.update(patch);
  if (!sameCharacter(bindingOf(actor), req))
    throw new RpcError("procedure_failed", "Foundry did not apply the update");
  return true;
}

/**
 * The update entries that hand `actor` to the request's table and character
 * when another table holds it, or undefined when it is unbound or already
 * the request's. The binding is replaced (the request's ids, and the holder
 * it is taken from appended to `previous` at the current time: unique per
 * table and character, the 16 latest kept, the request's own entry removed on
 * a reclaim), and the other table's lane records are deleted.
 */
export function takeoverPatch(
  actor: ActorLike,
  req: { worldId: string; tableId: string; characterId: string },
): Dict | undefined {
  const old = bindingOf(actor);
  if (!old || sameCharacter(old, req)) return undefined;
  const same = (
    a: PreviousHolderV1,
    b: { tableId: string; characterId: string },
  ) => a.tableId === b.tableId && a.characterId === b.characterId;
  const previous = [
    ...(old.previous ?? []).filter((e) => !same(e, req) && !same(e, old)),
    {
      tableId: old.tableId,
      characterId: old.characterId,
      at: new Date().toISOString(),
    },
  ].slice(-MAX_PREVIOUS);
  const binding: BindingV1 = { ...bindingFor(req), previous };
  return {
    ...Object.fromEntries(
      (tableGate ? GATED_LANE_RECORDS : LANE_RECORDS).map((key) => {
        const [k, v] = deletionEntry(key);
        return [`flags.${MODULE_ID}.${k}`, v];
      }),
    ),
    [`flags.${MODULE_ID}.${FLAG_KEYS.binding}`]:
      forcedReplacement(binding) ?? binding,
  };
}

/** The PC a live lane writes: the Actor bound to the character (which must be
 * the one the app expects) or, for a character imported from Foundry, the
 * unbound Actor of `actorType` the app names. Never created, bound or matched
 * by name. With `options` (the Knight lanes), the Actor the app names may be
 * bound to another table: `assertTakeover` decides, and the lane writes
 * `takeoverPatch` with its update. */
export async function linkedActor(
  req: {
    worldId: string;
    tableId: string;
    characterId: string;
    expectedActorId: string;
  },
  actorType: string,
  options?: TakeoverOptions,
): Promise<ActorLike> {
  const collection = actorCollection();
  let actor = uniqueBoundActor(
    collection,
    bindingFor(req),
    req.expectedActorId,
  );
  if (!actor) {
    // A character imported from Foundry carries no binding: the app names the
    // Actor it was imported from. Only an unbound Actor qualifies, so a binding
    // owned by another character is never written through this path.
    actor = collection.get(req.expectedActorId);
    if (!actor)
      throw new RpcError("deleted_link", "the linked Actor no longer exists");
    let bound = bindingOf(actor);
    if (
      bound &&
      actor.type === actorType &&
      staleCopy(collection, actor, req)
    ) {
      await stripModuleFlags(actor, bound);
      bound = null;
    }
    if (bound)
      assertTakeover(
        bound,
        req,
        "the Actor is bound to another character",
        options,
      );
  }
  if (actor.type !== actorType || docId(actor) !== req.expectedActorId)
    throw new RpcError(
      "binding_conflict",
      "the binding points at a different Actor",
    );
  // A lane that takes over itself folds `takeoverPatch` into its own update.
  if (!options) await takeOverGated(actor, req);
  return actor;
}

/** True when `actor` — named by a request of `req`'s table for a character
 * it is not bound to — is a recorded copy left with its source's link:
 * bound to another character of the SAME table, its `_stats.duplicateSource`
 * names another Actor of the world, and that Actor carries the same binding.
 * Only the recorded source counts (a chain is never walked). Another table's
 * binding stays the take-over path. */
function staleCopy(
  collection: ActorsLike,
  actor: ActorLike,
  req: { tableId: string; characterId: string },
): boolean {
  const bound = bindingOf(actor);
  if (!bound || bound.tableId !== req.tableId || sameCharacter(bound, req))
    return false;
  const source = actor._stats?.duplicateSource;
  if (typeof source !== "string" || !source.startsWith("Actor.")) return false;
  const original = collection.get(source.slice("Actor.".length));
  return (
    original !== undefined &&
    original !== actor &&
    docId(original) !== docId(actor) &&
    sameCharacter(bindingOf(original), bound)
  );
}

/** Delete this module's whole flag namespace from `actor` (its binding and
 * the lane records it copied), checked by reading the binding back: Foundry
 * drops a refused update without an error. */
async function stripModuleFlags(
  actor: ActorLike,
  bound: BindingV1,
): Promise<void> {
  const [key, value] = deletionEntry(MODULE_ID);
  await actor.update({ [`flags.${key}`]: value });
  if (bindingOf(actor))
    throw new RpcError("procedure_failed", "Foundry did not apply the update");
  log.warn(
    `removed the Table Companion link that the Actor "${actor.name ?? ""}" (${docId(actor)}) kept from the Actor it was duplicated from (table ${bound.tableId}, character ${bound.characterId})`,
  );
}

/** Foundry drops a refused update whole and resolves without throwing, so a
 * write is answered as applied only once its result flag reads back. */
export function assertRecorded(
  actor: ActorLike,
  flagKey: string,
  revision: number,
  digest: string,
): void {
  const stored = parseStoredResult(actor, flagKey)?.result;
  if (stored?.appliedRevision !== revision || stored.appliedDigest !== digest)
    throw new RpcError("procedure_failed", "Foundry did not apply the update");
}

/** The result fields both lanes store on the Actor after an apply. */
export interface StoredResultV1 {
  schemaVersion: 1;
  resultDocId: string;
  outcome: Outcome;
  appliedRevision: number;
  appliedDigest: string;
  warnings: string[];
}

/** The fields every stored result flag carries, with its outcome among
 * `outcomes` (shared by the provisioning lanes and the combat mirror). */
export function storedResultShape(
  p: Dict,
  outcomes: readonly string[],
): boolean {
  return (
    Number.isSafeInteger(p.appliedRevision) &&
    typeof p.appliedDigest === "string" &&
    outcomes.includes(String(p.outcome)) &&
    Array.isArray(p.warnings) &&
    p.warnings.every((w) => typeof w === "string")
  );
}

/**
 * Read the result a previous apply stored under `flags["table-companion"][flagKey]`.
 * Returns the common fields plus the raw flag (so a lane can check and read its
 * own extra fields), or null when the flag is absent or malformed — a malformed
 * record is treated as never applied.
 */
export function parseStoredResult(
  actor: ActorLike,
  flagKey: string,
): { result: StoredResultV1; flag: Dict } | null {
  const p = flagRecord(actor, flagKey, (p) => storedResultShape(p, OUTCOMES));
  if (!p) return null;
  return {
    result: {
      schemaVersion: 1,
      resultDocId: docId(actor),
      outcome: p.outcome as Outcome,
      appliedRevision: p.appliedRevision as number,
      appliedDigest: p.appliedDigest as string,
      warnings: p.warnings as string[],
    },
    flag: p,
  };
}

/**
 * Convergence for re-sends. A newer stored revision refuses the request; the
 * same revision with different content is a conflict; the same revision with
 * the same content returns true, and the caller replays the stored result
 * without writing anything. False means the request must be applied.
 * `digest` may list several digests that all carry the request's content
 * (`replayDigests`). `revisionKind` names the lane's revision in the error
 * messages.
 */
export function alreadyApplied(
  previous: { appliedRevision: number; appliedDigest: string } | null,
  revision: number,
  digest: string | readonly string[],
  revisionKind: "approved" | "content" | "sequence" | "draft",
): boolean {
  if (!previous) return false;
  if (previous.appliedRevision > revision) {
    throw new RpcError(
      "stale_revision",
      `Actor has a newer ${revisionKind} revision`,
    );
  }
  if (previous.appliedRevision !== revision) return false;
  if (![digest].flat().includes(previous.appliedDigest)) {
    throw new RpcError(
      "revision_conflict",
      `the same ${revisionKind} revision carries different content`,
    );
  }
  return true;
}

/** A request-shaped object as `field → value`: nested objects flatten to
 * dotted keys (`slots.spell1`), an array is one value compared as a set. */
export function fieldsOf(value: object, prefix = ""): Dict {
  const out: Dict = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      Object.assign(out, fieldsOf(v as object, `${prefix}${key}.`));
    else out[prefix + key] = Array.isArray(v) ? [...v].sort() : v;
  }
  return out;
}

/** A lane's stored record as `path → value`. Foundry expands the dotted keys
 * of update data at every depth, so a record written as `{"system.age": …}`
 * is stored nested (`{system: {age: …}}`): nested objects flatten back to
 * dotted keys, arrays and primitives are values (left unsorted), and a key
 * still dotted (an older fake or a hand-written flag) reads the same. */
export function recordedFields(value: unknown, prefix = ""): Dict {
  const out: Dict = {};
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return out;
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      Object.assign(out, recordedFields(v, `${prefix}${key}.`));
    else out[prefix + key] = v;
  }
  return out;
}

/** Compare-and-set on the optional `base`: the request-shaped values the app
 * last saw in Foundry. Every field the request writes AND the base names must
 * still hold its base value in Foundry, already hold the requested one, or
 * still hold what the lane's last applied write left there (`written`, from
 * the lane's flag: a request based on a read taken before the app's own
 * previous write landed is not a conflict); otherwise the whole request is
 * refused with `base_conflict` before anything is written, so Foundry's edit
 * is the one the app imports next. A base for a field the request does not
 * write is ignored, and so is a field `current` cannot read (`undefined`: the
 * lane skips its write as well). Without a base nothing is compared.
 * ponytail: a Foundry edit back to exactly the value the lane last wrote reads
 * as the app's own write; a per-field write counter would tell them apart. */
export function assertBase(
  req: object,
  base: object | undefined,
  current: (field: string) => unknown,
  written?: unknown,
): void {
  if (!base) return;
  const wanted = fieldsOf(req);
  const last = recordedFields(written);
  const same = (a: unknown, b: unknown) => canonicalize(a) === canonicalize(b);
  const moved = Object.entries(fieldsOf(base))
    .filter(([field, was]) => {
      if (!(field in wanted)) return false;
      const now = current(field);
      return (
        now !== undefined &&
        !same(now, was) &&
        !same(now, wanted[field]) &&
        !(field in last && same(now, last[field]))
      );
    })
    .map(([field]) => field);
  if (moved.length > 0)
    throw new RpcError(
      "base_conflict",
      `Foundry changed ${moved.join(", ")} first; nothing was written`,
    );
}

/** What Foundry holds, after a write, for each field the request names: the
 * `written` a lane records in its flag for `assertBase`. */
export function writtenFields(
  req: object,
  current: (field: string) => unknown,
): Dict {
  const out: Dict = {};
  for (const field of Object.keys(fieldsOf(req))) {
    if (field.startsWith("base.")) continue;
    const now = current(field);
    if (now !== undefined) out[field] = now;
  }
  return out;
}

/** Create an Actor through Foundry's document class, without opening its
 * sheet, and check that Foundry handed back something updatable. */
export async function createActorDocument(data: Dict): Promise<ActorLike> {
  const factory = actorImplementation();
  if (!factory?.create)
    throw new RpcError(
      "unsupported_runtime",
      "Actor.implementation.create is unavailable",
    );
  const created = await factory.create(data, {
    renderSheet: false,
    [PROVISIONING_OPTION]: true,
  });
  const actor = Array.isArray(created) ? created[0] : created;
  if (
    typeof actor !== "object" ||
    actor === null ||
    typeof (actor as ActorLike).update !== "function"
  ) {
    throw new Error("Foundry did not return the created Actor");
  }
  return actor as ActorLike;
}

/**
 * An `ownership` update that REPLACES the Actor's whole ownership map with
 * `ownership`. Foundry 14 refuses any deletion inside the ownership field (and
 * then drops the whole update without throwing), so there the update is a
 * `ForcedReplacement`. Before 14 Foundry merges object updates recursively, so
 * every other explicit key gets a `-=key` deletion entry.
 */
export function ownershipReplacement(
  actor: ActorLike,
  ownership: Dict,
): unknown {
  const replacement = forcedReplacement(ownership);
  if (replacement !== undefined) return replacement;
  const update: Dict = { ...ownership };
  for (const key of Object.keys(actor.ownership ?? {}))
    if (!(key in ownership)) update[`-=${key}`] = null;
  return update;
}

/** The paired Companion user, which the backend reads the world as, unless it
 * is the character's own player (who keeps OWNER). "" before pairing. */
function companionUserId(foundryUserId: string | undefined): string {
  const id = pairedAgentUserId();
  return id && id !== foundryUserId ? id : "";
}

/** The ownership map a provisioning lane creates an Actor with: default NONE
 * (or `defaultLevel`), the player OWNER when given, the Companion user OBSERVER
 * (without it the backend never sees the Actor). */
export function normalizedOwnership(
  foundryUserId: string | undefined,
  defaultLevel = OWNERSHIP_NONE,
): Dict {
  const ownership: Dict = { default: defaultLevel };
  if (foundryUserId) ownership[foundryUserId] = OWNERSHIP_OWNER;
  const companion = companionUserId(foundryUserId);
  if (companion) ownership[companion] = OWNERSHIP_OBSERVER;
  return ownership;
}

// Actor.create receives the plain normalized map; Actor.update receives the
// replacement, which ends with exactly the default, one OWNER when supplied,
// and the Companion user at its existing level but at least OBSERVER —
// whatever other grants an adopted or bound Actor carried. The Companion
// grant is never deleted or lowered, so setup's « Share » survives a revision.
export function normalizedOwnershipUpdate(
  actor: ActorLike,
  foundryUserId: string | undefined,
  defaultLevel = OWNERSHIP_NONE,
): unknown {
  const ownership = normalizedOwnership(foundryUserId, defaultLevel);
  const companion = companionUserId(foundryUserId);
  if (companion) {
    const current = Number(actor.ownership?.[companion]);
    ownership[companion] = Math.max(
      OWNERSHIP_OBSERVER,
      Number.isFinite(current) ? current : OWNERSHIP_NONE,
    );
  }
  return ownershipReplacement(actor, ownership);
}

/** Foundry resolves a refused update without throwing and writes nothing, so a
 * lane checks its ownership replacement landed: any explicit grant beyond the
 * default, the player and the Companion user means the update was dropped. */
export function assertOwnershipApplied(
  actor: ActorLike,
  foundryUserId: string | undefined,
  lane: string,
): void {
  const kept = ["default", foundryUserId, companionUserId(foundryUserId)];
  if (Object.keys(actor.ownership ?? {}).some((key) => !kept.includes(key)))
    throw new RpcError(
      "procedure_failed",
      `${lane}: Foundry did not apply the update`,
    );
}

export async function canonicalDigest(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    utf8.encode(canonicalize(value)),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
