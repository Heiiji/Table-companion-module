/** The Foundry module id. Also the namespace used in document flags
 * (`flags["table-companion"]`) by the agent and the apps — keep in sync. */
export const MODULE_ID = "table-companion";

/** The Foundry socket event name the module and the agent rendez-vous on.
 * Foundry relays `module.<id>` socket emissions to every other connected
 * session, so the agent (logged in as the Companion user) and the browser
 * clients exchange envelopes here without the module ever knowing the agent's
 * address or credentials. Requires `"socket": true` in module.json. */
export const CHANNEL = `module.${MODULE_ID}`;

/** Discriminator key of a player-facing projector frame on `CHANNEL`
 * (`{ tcaDisplay: "show" | "clear", … }`). Distinct from the agent's signed
 * shape (`{ sig, body }`): the channel ignores these frames, the display
 * listener applies them. */
export const DISPLAY_TAG = "tcaDisplay";

/** Discriminator key of a Gamemaster's « show the invite to the players » frame
 * on `CHANNEL` (`{ tcaInvite: "show" | "update" | "hide", … }`), ignored by the
 * agent channel like the projector's. */
export const INVITE_TAG = "tcaInvite";

/** Envelope schema version this build speaks. Bump only on a breaking change to
 * the envelope shape; additive fields/procedures must NOT bump it. */
export const ENVELOPE_VERSION = 1;

/** How recent the last verified word of the agent must be for the link to read
 * "live". */
export const LINK_STALE_MS = 180_000;

/** The agent announces itself only when it connects: once it has been quiet this
 * long, the responder says hello and its answer proves the link. */
export const LINK_CHECK_MS = 75_000;

/** Anti-replay: reject any signed envelope whose `ts` is outside ±this window
 * from now. Foundry relays every `module.*` emission to all sessions, so a
 * malicious player could otherwise capture a signed agent envelope and replay it
 * verbatim (the signature still verifies). Requires the agent to stamp a
 * fresh `ts`. */
export const REPLAY_WINDOW_MS = 90_000;

/** Half the freshness window: past this clock offset between the backend and
 * this browser, setup says so (beyond REPLAY_WINDOW_MS every envelope is
 * dropped). */
export const CLOCK_SKEW_WARN_MS = 45_000;

/** Anti-replay: memory bound on the recently-accepted envelope `id`s the channel
 * keeps to drop duplicate (replayed) requests. Ids expire by age (twice the
 * freshness window); this cap only stops the map growing without limit. */
export const SEEN_ID_CACHE_MAX = 4096;

/** Upper bound on a single inbound message's serialized size. This is a control
 * channel carrying small JSON messages; anything larger is malformed or hostile
 * (a flood/DoS attempt). We check the raw signed `body` string length BEFORE
 * `JSON.parse`, so an oversized message is dropped without allocating/parsing it
 * (see parseSignedMessage in rpc/signing.ts). Generous on purpose. */
export const MAX_ENVELOPE_BYTES = 64 * 1024;

/** World-setting key holding the pinned agent Ed25519 public key (base64). Empty
 * until the module pairs with an agent on first contact. config:false — it is
 * managed by the module/setup UI, not shown in Foundry's settings form. */
export const SETTING_AGENT_KEY = "agentPublicKey";

/** World-setting key holding the Foundry user id the agent sends as, pinned with
 * its key when the GM pairs. Afterwards the channel accepts agent traffic only
 * from this user. Written by the GM client; see src/setup/identity.ts. */
export const SETTING_AGENT_USER = "agentUserId";

/** World-setting key holding the id of the service user this module created
 * ("Create Companion user"). A pairing request from exactly this user needs no
 * extra confirmation; any other user needs the GM's explicit "Link". */
export const SETTING_COMPANION_ANCHOR = "companionUserId";

/** CLIENT-scoped setting key holding THIS browser's module response-signing
 * Ed25519 keypair (exported JWK, contains the private `d`). scope:"client" is
 * deliberate and load-bearing: Foundry world settings are broadcast to every
 * connected client, so a world-scoped private key would be readable by any
 * player and could forge module responses — defeating the whole boundary. A
 * client-scoped setting lives only in the responder GM's browser localStorage
 * (per Foundry origin), never on the wire. Only the elected responder ever
 * generates/uses one. See src/rpc/responseSigning.ts. */
export const SETTING_MODULE_KEYPAIR = "moduleResponseKeypair";

/** Capability token the module advertises when this build can sign its
 * rpc.response / rpc.error envelopes (transport authentication of its replies).
 * When a world advertises it, the agent REQUIRES a valid signature on every module reply and
 * drops unverified ones; without it, read-only relays stay best-effort
 * unauthenticated (today's behaviour). Parity-locked with the agent's
 * capModuleResponseSignatureV1. NOT a procedure name — it has no handler. */
export const CAP_RESPONSE_SIG = "moduleResponseSignatureV1";

/** Module → backend event a Gamemaster browser sends while its setup window is
 * open: enroll this browser's reply key for this Foundry user (payload
 * `{mode: "add" | "replace"}`, the key in `peer.pubKey`), so several GM
 * browsers each sign replies the backend accepts. "replace", sent after « Reset
 * pairing », first revokes this user's other keys. Parity-locked with the
 * backend's enrollment event name. */
export const KEY_ENROLL_EVENT = "responseKey.enroll";

/** Capability token advertised alongside `actor.resources.v1`: this build
 * accepts the optional `name` / `previousName` fields on that procedure. Apps
 * send a name only when the world advertises it. NOT a procedure name — it has
 * no handler. */
export const CAP_ACTOR_RESOURCES_NAME = "actorResourcesNameV1";

/** Capability token advertised alongside `actor.resources.v1`: this build
 * accepts the optional `wear` / `previousWear` fields on that procedure (deploy
 * or fold a player character's armour). Apps send a wear only when the world
 * advertises it. NOT a procedure name — it has no handler. */
export const CAP_ACTOR_RESOURCES_WEAR = "actorResourcesWearV1";

/** Capability token advertised alongside `actor.items.v1`: this build accepts
 * the `armour` kind on that procedure's `add` (replace the player character's
 * armour, with `expectedName` and `force`). Apps send one only when the world
 * advertises it. NOT a procedure name — it has no handler. */
export const CAP_ACTOR_ITEMS_ARMOUR = "actorItemsArmourV1";

/** Capability token advertised alongside `actor.items.v1`: this build accepts
 * a weapon's `rarity`, `cost` and `description` and each attack's `effects`,
 * and copies every crosswalked compendium weapon. Apps send those keys only
 * when the world advertises it. NOT a procedure name — it has no handler. */
export const CAP_ACTOR_ITEMS_WEAPON_DETAILS = "actorItemsWeaponDetailsV1";

/** Capability token advertised alongside `actor.resources.v1`: this build
 * accepts `actorType` "pnj", "creature", "bande" or "vehicule" on that
 * procedure (health, armour and energy currents on the Actor's own pools) and
 * pools without `current` on `npc.upsert.v1`. Apps send either only when the
 * world advertises it, since an older build refuses them. NOT a procedure
 * name — it has no handler. */
export const CAP_KNIGHT_NPC_RESOURCES = "knightNpcResourcesV1";

/** Capability token advertised alongside `actor.resources.v1`: on the Knight
 * lanes (`actor.resources.v1`, `actor.items.v1`, `actor.upsert.v1`,
 * `npc.upsert.v1`) this build takes over an Actor another table holds (the
 * binding keeps a `previous` history), answers `binding_lost` to a table that
 * lost one, and accepts `reclaim` on `actor.resources.v1`. Apps send `reclaim`
 * only when the world advertises it. NOT a procedure name — it has no
 * handler. */
export const CAP_BINDING_TAKEOVER = "bindingTakeoverV1";

/** Capability token the BACKEND advertises on its own hello / hello.ack when
 * it gates writes by table: it follows one table per world and never relays
 * another table's write. With it, every lane takes over an Actor (or Combat)
 * another table holds and takes back one whose history names the request's
 * character — no `binding_conflict` / `binding_lost` between tables. Read from
 * the backend, never advertised by this module. */
export const CAP_TABLE_GATE = "tableGateV1";

/** Capability token the BACKEND advertises on its own hello / hello.ack when it
 * reads `written` in `combat.state.v1`: an older one refuses a snapshot with a
 * key it does not know. Read from the backend, never advertised by this
 * module. */
export const CAP_COMBAT_STATE_WRITTEN = "combatStateWrittenV1";

/** Capability token the BACKEND advertises on its own hello / hello.ack when it
 * takes the combat of a Pathfinder 2e world. An older one refuses every write
 * there: without it nothing of the combat mirror is advertised on pf2e. Read
 * from the backend, never advertised by this module. */
export const CAP_COMBAT_SYNC_PF2E = "combatSyncPf2eV1";

/** Capability token advertised with `combat.sync.v1`: this build accepts the
 * optional `base`, the combat as the app last read it in Foundry, and keeps
 * what changed there since. An older build refuses the key. NOT a procedure
 * name — it has no handler. */
export const CAP_COMBAT_SYNC_BASE = "combatSyncBaseV1";

/** Capability token advertised with `combat.sync.v1`: this build takes `life`
 * and `defeated` of a combatant, and writes them on that combatant's own Actor.
 * The BACKEND says the same word on its own hello / hello.ack when it reads
 * them in `combat.state.v1`; an older one refuses a snapshot that has them. NOT
 * a procedure name — it has no handler. */
export const CAP_COMBAT_LIFE = "combatLifeV1";

/** The same, on both sides, for each creature's states: `states`, the custom
 * ones of a Pathfinder creature (`effects`), and `automation` in
 * `combat.state.v1`. NOT a procedure name — it has no handler. */
export const CAP_COMBAT_STATES = "combatStatesV1";

/** Said by a backend that reads each creature's defense in `combat.state.v1`
 * (`scores`); an older one refuses the key. Nothing is written with it, so this
 * build has nothing to advertise. */
export const CAP_COMBAT_SCORES = "combatScoresV1";

/** Capability token advertised with `CAP_BINDING_TAKEOVER`: a `reclaim` on
 * `actor.resources.v1` takes the binding back and writes no value — the
 * reclaiming table then reads Foundry's current values. This build accepts a
 * reclaim row with no values, and ignores (warning `reclaim_values_ignored`)
 * any an older app still sends with it. Apps send the value-less row only
 * when the world advertises it, since an older build refuses it. NOT a
 * procedure name — it has no handler. */
export const CAP_BINDING_RECLAIM = "bindingReclaimV2";

/** Capability token advertised when both `actor.resources.v1` and
 * `knight.statistics.v1` are: this build accepts the optional `sheet` group
 * (with `base.sheet`) on `actor.resources.v1` for a Knight player character —
 * aspects and characteristics in Foundry's prepared values, unspent
 * experience, Glory total, age, nickname and major motivation. Apps send it
 * only when the world advertises it, since an older build refuses the key.
 * NOT a procedure name — it has no handler. */
export const CAP_KNIGHT_SHEET_WRITES = "knightSheetWritesV1";

/** Capability token advertised exactly with `CAP_KNIGHT_SHEET_WRITES`:
 * `actor.resources.v1` accepts `conditions`, the statuses of the sheet. */
export const CAP_KNIGHT_STATES = "knightStatesV1";

/** Capability token advertised exactly with `CAP_KNIGHT_SHEET_WRITES`: this
 * build accepts `sheet.gloryCurrent` (the unspent Glory, written as one
 * « other expense » line the lane owns) on `actor.resources.v1`. Apps send it
 * only when the world advertises it, since an older build refuses the key.
 * NOT a procedure name — it has no handler. */
export const CAP_KNIGHT_SHEET_GLORY = "knightSheetGloryV1";

/** Capability token advertised alongside `knight.attack.v1`: this build
 * accepts the optional `itemId` on that procedure (a weapon created in Foundry,
 * found by its Item id when no Item carries the `entryId` flag). Apps send it
 * only when the world advertises it, since an older build refuses the key.
 * NOT a procedure name — it has no handler. */
export const CAP_KNIGHT_ATTACK_ITEM_ID = "knightAttackItemIdV1";

/** Accepts a second bound weapon for an Akimbo attack; not a procedure. */
export const CAP_KNIGHT_ATTACK_STYLES = "knightAttackStylesV1";

/** Capability token advertised alongside `knight.attack.v1` and
 * `combat.sync.v1`: this build accepts the optional `combatant`, `target` and
 * `weaponName` on that procedure (a creature's attack, from its own token, for
 * the Gamemasters alone) and rolls its damage and violence from it. NOT a
 * procedure name — it has no handler. */
export const CAP_KNIGHT_NPC_ATTACK = "knightNpcAttackV1";

/** Capability token advertised with any lane that takes the optional `base`
 * compare-and-set values (`actor.resources.v1`, `actor.upsert.v1`,
 * `npc.upsert.v1`, `dnd5e.resources.v1`, `pf2e.resources.v1`): apps send a
 * `base` only when the world advertises it, since an older build refuses the
 * key. NOT a procedure name — it has no handler. */
export const CAP_WRITE_BASE = "writeBaseV1";

/** Capability token advertised alongside `pf2e.resources.v1` when pf2e's
 * currency APIs are present: this build accepts the optional `coins`,
 * `customAdds` and `spellcasting` groups (and `base.coins` /
 * `base.spellcasting`) on that procedure. Apps send them only when the world
 * advertises it, since an older build refuses the keys. NOT a procedure name —
 * it has no handler. */
export const CAP_PF2E_SHEET_WRITES = "pf2eSheetWritesV1";

/** Capability token advertised alongside `pf2e.resources.v1`: this build
 * accepts `actorType: "npc"` on that procedure, writing a pf2e `npc` Actor's
 * hit points, temporary hit points, conditions, item quantities and
 * spellcasting (never hero points, the purse or item adds). Apps send an npc
 * request only when the world advertises it, since an older build refuses the
 * actor type. NOT a procedure name — it has no handler. */
export const CAP_PF2E_NPC_WRITES = "pf2eNpcWritesV1";

/** Capability token advertised alongside `pf2e.actor.upsert.v1`: this build
 * closes the pf2e choice prompts the draft's ancestry, heritage, background
 * and class open while they are embedded (the Items are created with those
 * choices left open for the Gamemaster), so the procedure never waits on a
 * prompt nobody answers. Apps send a draft only when the world advertises it.
 * NOT a procedure name — it has no handler. */
export const CAP_PF2E_DRAFT_PROMPT_SAFE = "pf2eDraftPromptSafeV1";

/** Capability token advertised when both `pf2e.resources.v1` and
 * `pf2e.statistics.v1` are: this build accepts the optional `effects` group
 * (the character's custom states, mirrored as pf2e effects) on
 * `pf2e.resources.v1`, answers `hp` when that request's condition writes moved
 * the hit points, and answers `states` to `pf2e.statistics.v1` asked with
 * `states: true`. Apps send either only when the world advertises it, since
 * an older build refuses the keys. NOT a procedure name — it has no handler. */
export const CAP_PF2E_STATES = "pf2eStatesV1";

/** Capability token advertised alongside `pf2e.check.v1` and `combat.sync.v1`:
 * this build accepts the optional `combatant` and `target` on a Strike (the
 * app's keys of the combatants) and rolls a creature's, on a card the
 * Gamemasters alone read. Apps send them only when the world advertises it,
 * since an older build refuses the keys. NOT a procedure name — it has no
 * handler. */
export const CAP_PF2E_NPC_STRIKE = "pf2eNpcStrikeV1";

/** The lanes that take `base` (the `CAP_WRITE_BASE` token rides them). */
export const WRITE_BASE_PROCEDURES = [
  "actor.resources.v1",
  "actor.upsert.v1",
  "npc.upsert.v1",
  "dnd5e.resources.v1",
  "pf2e.resources.v1",
] as const;

/** Capability token advertised alongside `dnd5e.resources.v1` when the world
 * plays dnd5e's 2024 rules (`rulesVersion` "modern"). On a 2014-rules world
 * the lane leaves exhaustion to Foundry. NOT a procedure name — it has no
 * handler. */
export const CAP_DND5E_RULES_MODERN = "dnd5eRulesModern";

/** Capability token advertised alongside `dnd5e.resources.v1`: the lane takes
 * the hit dice left (`hitDice`), which an older build refuses. NOT a procedure
 * name. */
export const CAP_DND5E_HIT_DICE = "dnd5eHitDice";

/** Version tag prefixed to the canonical response-signing string (independent of
 * ENVELOPE_VERSION — it versions the signing scheme, not the envelope shape).
 *
 * **v2** binds the envelope TYPE into the signed bytes. Under v1 the type lived
 * outside the signature: a signed `rpc.error` could be replayed as an
 * `rpc.response` whose payload was exactly `{code, message}`, because both
 * canonicalize identically and every other signed field was unchanged. The
 * agent would then resolve a call with a garbage success instead of the
 * authored failure. Binding the type makes the two shapes unforgeable for each
 * other.
 *
 * The scheme tag is the FIRST field of the signed string, so a v1 signature can
 * never accidentally verify as v2 — the bytes differ before anything else is
 * read. Agent and module must move together; a mismatched pair fails closed
 * (reply dropped, 409, app falls back to its local engine). */
export const RESPONSE_SIG_SCHEME = "v2";

/** Per-request deadline for an rpc.request handler. A procedure that hangs (a
 * wedged system API, an await that never settles) would otherwise silently stall
 * the channel; on expiry we answer a structured `procedure_timeout` rpc.error and
 * move on. Generous: the heaviest procedures (a Knight actor upsert) are still
 * sub-second in practice. */
export const REQUEST_TIMEOUT_MS = 10_000;

/** Rate limit on the "dropped agent envelope" diagnostics: at most one log line
 * per distinct cause per this interval, so a flood of malformed/stale traffic
 * names its cause once without spamming the GM's console. */
export const DROP_WARN_INTERVAL_MS = 5_000;
