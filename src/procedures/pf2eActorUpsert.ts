import { MODULE_ID } from "../constants.js";
import { RpcError } from "../rpc/errors.js";
import {
  foundryHooks,
  gameItems,
  gamePacks,
  gameSettings,
  gameUsers,
} from "../foundry/runtime.js";
import type { Procedure } from "../rpc/registry.js";
import {
  actorCollection,
  agentGatesByTable,
  alreadyApplied,
  assertTakeover,
  lostActor,
  takeOverGated,
  replayDigests,
  assertLaneAuthority,
  bindingFor,
  bindingId,
  bindingOf,
  canonicalDigest,
  contentsOf,
  createActorDocument,
  assertOwnershipApplied,
  docId,
  FLAG_KEYS,
  flagValue,
  foundryId,
  identifier,
  integer,
  invalid,
  normalizedOwnership,
  normalizedOwnershipUpdate,
  parseStoredResult,
  assertRecorded,
  PF2E_REQUIREMENT,
  record,
  supportsPf2eActorUpsertV1Runtime,
  text,
  uniqueBoundActor,
  type ActorLike,
  type Dict,
  type Outcome,
} from "./upsertShared.js";
import { indexSlug } from "./pf2ePacks.js";
import type {
  ActorUpsertResultV1,
  EquipmentCompleteness,
} from "./actorUpsert.types.js";

/**
 * `pf2e.actor.upsert.v1`: a Pathfinder 2e character DRAFT made from the apps.
 *
 * The pf2e paths below are source-derived (pf2e 8.6.1); the ABC embed and its
 * choice prompts were checked against a live pf2e 8.7.0 world on Foundry 14.
 * The procedure creates (or adopts, or finds by its
 * binding) a `character` Actor carrying the name, the ownership and the level,
 * and — only when it creates the Actor — embeds the ancestry, heritage,
 * background and class Items the request names by slug, cloned from the
 * system's own compendium packs. The Foundry GM completes the build in
 * Foundry: no attribute, skill, feat or equipment path is ever written, and
 * `system.abilities` in particular never (it would switch the character to
 * manual mode).
 */

const PROCEDURE = "pf2e.actor.upsert.v1";
const ACTOR_TYPE = "character";
const MAX_REVISION = 2_147_483_647;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The ABC items, in the order pf2e expects them embedded, with the system
 * compendium pack each is looked up in (source-derived (pf2e 8.6.1):
 * `system.pf2e.json` packs). */
const ABC_KINDS = ["ancestry", "heritage", "background", "class"] as const;
type AbcKind = (typeof ABC_KINDS)[number];
const ABC_PACKS: Record<AbcKind, string> = {
  ancestry: "pf2e.ancestries",
  heritage: "pf2e.heritages",
  background: "pf2e.backgrounds",
  class: "pf2e.classes",
};

export interface Pf2eActorUpsertV1 {
  schemaVersion: 1;
  actorType: "character";
  state: "draft";
  worldId: string;
  tableId: string;
  characterId: string;
  approvedRevision: number;
  name: string;
  foundryUserId?: string;
  assignedActorId?: string;
  expectedActorId?: string;
  pf2e: { level: number } & Partial<Record<AbcKind, string>>;
}

function optionalFoundryId(value: unknown, path: string): string | undefined {
  return value === undefined ? undefined : identifier(value, path, foundryId);
}

function slug(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  const s = text(value, path, 64, true);
  if (!SLUG.test(s)) invalid(`${path} must be a lowercase hyphenated slug`);
  return s;
}

export function validatePf2eActorUpsertV1(payload: unknown): Pf2eActorUpsertV1 {
  const p = record(payload, "pf2eActorUpsert", [
    "schemaVersion",
    "actorType",
    "state",
    "worldId",
    "tableId",
    "characterId",
    "approvedRevision",
    "name",
    "foundryUserId",
    "assignedActorId",
    "expectedActorId",
    "pf2e",
  ]);
  if (p.schemaVersion !== 1) invalid("schemaVersion must be 1");
  if (p.actorType !== ACTOR_TYPE) invalid("actorType must be character");
  if (p.state !== "draft") invalid("state must be draft");
  const assignedActorId = optionalFoundryId(
    p.assignedActorId,
    "assignedActorId",
  );
  const expectedActorId = optionalFoundryId(
    p.expectedActorId,
    "expectedActorId",
  );
  const foundryUserId = optionalFoundryId(p.foundryUserId, "foundryUserId");
  if (foundryUserId === "default")
    invalid("foundryUserId cannot be the reserved ownership key default");
  if (assignedActorId && expectedActorId && assignedActorId !== expectedActorId)
    invalid("assignedActorId cannot replace a different expectedActorId");
  const b = record(p.pf2e, "pf2e", ["level", ...ABC_KINDS]);
  const pf2e: Pf2eActorUpsertV1["pf2e"] = {
    level: integer(b.level, "pf2e.level", 1, 20),
  };
  for (const kind of ABC_KINDS) {
    const value = slug(b[kind], `pf2e.${kind}`);
    if (value !== undefined) pf2e[kind] = value;
  }
  return {
    schemaVersion: 1,
    actorType: ACTOR_TYPE,
    state: "draft",
    worldId: identifier(p.worldId, "worldId", bindingId),
    tableId: identifier(p.tableId, "tableId", bindingId),
    characterId: identifier(p.characterId, "characterId", bindingId),
    approvedRevision: integer(
      p.approvedRevision,
      "approvedRevision",
      1,
      MAX_REVISION,
    ),
    name: text(p.name, "name", 200, true),
    ...(foundryUserId === undefined ? {} : { foundryUserId }),
    ...(assignedActorId === undefined ? {} : { assignedActorId }),
    ...(expectedActorId === undefined ? {} : { expectedActorId }),
    pf2e,
  };
}

const COMPLETENESS: readonly string[] = [
  "not_requested",
  "complete",
  "partial",
];

function storedResult(actor: ActorLike): ActorUpsertResultV1 | null {
  const stored = parseStoredResult(actor, FLAG_KEYS.pf2eUpsert);
  if (
    !stored ||
    !COMPLETENESS.includes(String(stored.flag.equipmentCompleteness))
  )
    return null;
  return {
    ...stored.result,
    equipmentCompleteness: stored.flag
      .equipmentCompleteness as EquipmentCompleteness,
  };
}

/** The world's migration schema version, stamped on the created Actor:
 * source-derived (pf2e 8.6.1), an Actor created without
 * `system._migration.version` stays unstamped and a later world migration
 * replays every migration on it. A runtime without the setting is refused
 * before anything is created. */
function worldSchemaVersion(): number {
  const value = gameSettings()?.get("pf2e", "worldSchemaVersion");
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new RpcError(
      "unsupported_runtime",
      "the pf2e world schema version is unavailable",
    );
  return value;
}

/** Resolve each requested ABC slug to a compendium Item source. Returns the
 * kept sources (in ABC order) and one warning per slug not kept. A kind whose
 * Item is already embedded with that slug (a re-send after the embed went
 * through but the result flag did not) is not embedded again. An Item with an
 * open ChoiceSet is kept: its prompt is closed during the embed (below). */
async function abcSources(
  req: Pf2eActorUpsertV1,
  actor: ActorLike,
): Promise<{ sources: Dict[]; kinds: AbcKind[]; warnings: string[] }> {
  const sources: Dict[] = [];
  const kinds: AbcKind[] = [];
  const warnings: string[] = [];
  const embedded = contentsOf(actor.items);
  const requested = ABC_KINDS.filter(
    (kind) =>
      req.pf2e[kind] !== undefined &&
      !embedded.some(
        (item) =>
          item.type === kind &&
          (item.system as Dict | undefined)?.slug === req.pf2e[kind],
      ),
  );
  if (requested.length === 0) return { sources, kinds, warnings };
  const items = gameItems();
  if (typeof items?.fromCompendium !== "function")
    throw new RpcError(
      "unsupported_runtime",
      "game.items.fromCompendium is unavailable",
    );
  for (const kind of requested) {
    const wanted = req.pf2e[kind]!;
    const pack = gamePacks()?.get(ABC_PACKS[kind]);
    if (!pack) {
      warnings.push(`abc_pack_missing:${kind}`);
      continue;
    }
    const index = [...(await pack.getIndex({ fields: ["system.slug"] }))];
    const entry = index.find((e) => indexSlug(e) === wanted);
    const doc = entry ? await pack.getDocument(String(entry._id)) : null;
    if (!doc) {
      warnings.push(`abc_item_not_found:${wanted}`);
      continue;
    }
    // fromCompendium stamps `_stats.compendiumSource` (the Item's identity);
    // a plain toObject() would not.
    sources.push(items.fromCompendium(doc));
    kinds.push(kind);
  }
  return { sources, kinds, warnings };
}

/** How long the ABC embed may run before the draft is answered without it:
 * well inside the channel's request deadline, so the handler always settles
 * and the next request is served. */
export const EMBED_BUDGET_MS = 7_000;

/** The pf2e choice prompt (`PickAThingPrompt`, an ApplicationV2): Foundry
 * calls `render<ClassName>` hooks when it renders. Checked against pf2e 8.7.0:
 * a ChoiceSet with no selection opens it from inside the embed and waits for
 * it; closed, the Item is still created with that choice left open. */
const CHOICE_PROMPT_HOOK = "renderPickAThingPrompt";

interface ChoicePromptLike {
  item?: { slug?: unknown; actor?: { id?: unknown } | null } | null;
  close?(): unknown;
}

/**
 * Run `embed` with every pf2e choice prompt it opens for the Actor `actorId`
 * closed at once, so no prompt waits on a Gamemaster who never sees it. Only
 * prompts for that Actor are touched (a prompt a Gamemaster opens on another
 * Actor stays), the hook is removed when the embed settles or the budget runs
 * out, and without Foundry's Hooks the embed runs as it is. Never rejects on
 * the budget: `finished` false means the embed was still running.
 */
export async function embedClosingPrompts(
  actorId: string,
  embed: () => unknown,
): Promise<{ finished: boolean; openChoices: string[] }> {
  const openChoices: string[] = [];
  const hooks = foundryHooks();
  const hookId = hooks?.on(CHOICE_PROMPT_HOOK, ((app: ChoicePromptLike) => {
    if (app?.item?.actor?.id !== actorId) return;
    const slug = app.item.slug;
    const name = typeof slug === "string" && SLUG.test(slug) ? slug : "unknown";
    if (!openChoices.includes(name) && openChoices.length < 16)
      openChoices.push(name);
    void Promise.resolve(app.close?.()).catch(() => undefined);
  }) as (...args: never[]) => void);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const finished = await Promise.race([
      Promise.resolve(embed()).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), EMBED_BUDGET_MS);
      }),
    ]);
    return { finished, openChoices };
  } finally {
    if (timer) clearTimeout(timer);
    if (hookId !== undefined) hooks?.off?.(CHOICE_PROMPT_HOOK, hookId);
  }
}

/**
 * Resolution follows the Knight upsert: the binding first, then an explicit
 * unbound `assignedActorId`, else a new Actor. The binding flag rides the
 * create, and a creation marker with it, so a re-send after a failure part
 * way through finds the same Actor and finishes its creation (ABC items
 * included). The result flag is written LAST: until then the revision is
 * unrecorded and a re-send redoes the apply.
 */
export const pf2eActorUpsertV1: Procedure = async (payload) => {
  const req = validatePf2eActorUpsertV1(payload);
  assertLaneAuthority(
    PROCEDURE,
    supportsPf2eActorUpsertV1Runtime,
    PF2E_REQUIREMENT,
  );
  if (req.foundryUserId && !gameUsers()?.get(req.foundryUserId))
    invalid("foundryUserId is not a User in this world");
  const digest = await canonicalDigest(req);
  const binding = bindingFor(req);
  const collection = actorCollection();
  let actor = uniqueBoundActor(collection, binding, req.expectedActorId);
  let outcome: Outcome = "updated";
  // With the backend's table gate: the Actor another table holds is taken
  // over, and the one it took from this character taken back.
  const gated = agentGatesByTable();
  let reclaimed: ActorLike | undefined;
  if (req.expectedActorId) {
    if (!actor && gated) {
      const named = collection.get(req.expectedActorId);
      const bound = named ? bindingOf(named) : null;
      if (named && bound) {
        assertTakeover(bound, req, "the Actor is bound to another character");
        actor = named;
      } else actor = reclaimed = lostActor(collection, req);
    }
    if (!actor)
      throw new RpcError(
        "deleted_link",
        "the previously linked Actor no longer exists",
      );
    if (!reclaimed && docId(actor) !== req.expectedActorId)
      throw new RpcError(
        "binding_conflict",
        "the binding points at a different Actor",
      );
  }
  if (actor && req.assignedActorId && docId(actor) !== req.assignedActorId)
    throw new RpcError(
      "binding_conflict",
      "assignedActorId differs from the bound Actor",
    );
  if (!actor && req.assignedActorId) {
    actor = collection.get(req.assignedActorId);
    if (!actor)
      throw new RpcError("actor_not_found", "assignedActorId does not exist");
    if (actor.type !== ACTOR_TYPE)
      invalid("assignedActorId must identify a character actor");
    const bound = bindingOf(actor);
    if (bound)
      assertTakeover(
        bound,
        req,
        "assignedActorId is already bound to another character",
      );
    outcome = "adopted";
  } else if (!actor && gated && (actor = lostActor(collection, req))) {
    outcome = "adopted";
  } else if (!actor) {
    actor = await createActorDocument({
      name: req.name,
      type: ACTOR_TYPE,
      system: {
        details: { level: { value: req.pf2e.level } },
        _migration: { version: worldSchemaVersion() },
      },
      flags: {
        [MODULE_ID]: {
          [FLAG_KEYS.binding]: binding,
          [FLAG_KEYS.pf2eCreated]: true,
        },
      },
      ownership: normalizedOwnership(req.foundryUserId),
    });
    outcome = "created";
  }
  if (actor.type !== ACTOR_TYPE) invalid("bound Actor is not a character");
  const id = docId(actor);
  if (!foundryId.test(id))
    throw new Error("Foundry returned an invalid Actor id");

  // Taken over: the other table's records are dropped before any is read.
  const tookOver = await takeOverGated(actor, req);
  const previous = storedResult(actor);
  if (
    previous &&
    alreadyApplied(
      previous,
      req.approvedRevision,
      await replayDigests(req, actor, digest),
      "draft",
    )
  )
    return { ...previous, warnings: [...previous.warnings] };
  // A re-send after a failed first apply on an Actor this lane created.
  // Never after a take-over: that creation was the other table's.
  if (
    !tookOver &&
    !previous &&
    flagValue(actor, FLAG_KEYS.pf2eCreated) === true
  )
    outcome = "created";

  // pf2e raises a new character's default ownership to LIMITED on create
  // (source-derived (pf2e 8.6.1)); the replacement restores this lane's map.
  await actor.update({
    name: req.name,
    ownership: normalizedOwnershipUpdate(actor, req.foundryUserId),
    // A take-over already wrote the binding with its history.
    ...(tookOver
      ? {}
      : { [`flags.${MODULE_ID}.${FLAG_KEYS.binding}`]: binding }),
  });
  assertOwnershipApplied(actor, req.foundryUserId, "pf2e.actor.upsert.v1");

  let equipmentCompleteness: EquipmentCompleteness = "not_requested";
  const warnings = req.foundryUserId ? [] : ["assign_foundry_user"];
  if (outcome === "created") {
    // ABC items only ever on the Actor this lane created: an adopted or bound
    // Actor keeps its build, and its level is never rewritten.
    const abc = await abcSources(req, actor);
    warnings.push(...abc.warnings);
    let missing = abc.warnings.length > 0;
    if (abc.sources.length > 0) {
      const embed = actor.createEmbeddedDocuments;
      if (typeof embed !== "function")
        throw new RpcError(
          "unsupported_runtime",
          "Actor.createEmbeddedDocuments is unavailable",
        );
      // ONE call: pf2e expands the ABC grants and raises hit points only
      // through createEmbeddedDocuments, never through Actor.create's items.
      const embedded = await embedClosingPrompts(id, () =>
        embed.call(actor, "Item", abc.sources),
      );
      for (const slug of embedded.openChoices)
        warnings.push(`abc_choice_open:${slug}`);
      if (!embedded.finished) warnings.push("abc_embed_unfinished");
      // Never a silent shell: every Item sent must be on the Actor now.
      const present = contentsOf(actor.items);
      for (const kind of abc.kinds) {
        const wanted = req.pf2e[kind];
        if (
          !present.some(
            (item) =>
              item.type === kind &&
              (item.system as Dict | undefined)?.slug === wanted,
          )
        ) {
          warnings.push(`abc_item_not_embedded:${wanted}`);
          missing = true;
        }
      }
    }
    equipmentCompleteness = missing ? "partial" : "complete";
  }

  const result: ActorUpsertResultV1 = {
    schemaVersion: 1,
    resultDocId: id,
    outcome,
    appliedRevision: req.approvedRevision,
    appliedDigest: digest,
    equipmentCompleteness,
    warnings,
  };
  await actor.update({
    [`flags.${MODULE_ID}.${FLAG_KEYS.pf2eUpsert}`]: { ...result },
  });
  assertRecorded(actor, FLAG_KEYS.pf2eUpsert, req.approvedRevision, digest);
  return result;
};
