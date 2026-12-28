import type { ProcedureRegistry } from "../rpc/registry.js";
import { ping } from "./ping.js";
import { presence } from "./presence.js";
import { rollExecute } from "./rollExecute.js";
import { compendiumIndex, compendiumGet } from "./compendium.js";
import { displayShow, displayClear } from "./display.js";
import { actorUpsertV1 } from "./actorUpsert.js";
import { npcUpsertV1 } from "./npcUpsert.js";
import { actorResourcesV1 } from "./actorResources.js";
import { actorItemsV1 } from "./actorItems.js";
import { knightAttackV1, rollKnightClass } from "./knightAttack.js";
import { knightStatisticsV1 } from "./knightStatistics.js";
import { knightTestV1, rollKnightTestClass } from "./knightTest.js";
import {
  knightFollowupV1,
  supportsKnightFollowupV1Runtime,
} from "./knightFollowup.js";
import {
  dnd5eAttackV1,
  midiRollsAttacks,
  supportsDnd5eAttackV1Runtime,
} from "./dnd5eAttack.js";
import { dnd5eHeroV1 } from "./dnd5eHero.js";
import { dnd5eResourcesV1 } from "./dnd5eResources.js";
import { pf2eActorUpsertV1 } from "./pf2eActorUpsert.js";
import { pf2eActorCompleteV1 } from "./pf2eActorComplete.js";
import { pf2eResourcesV1 } from "./pf2eResources.js";
import { journalAssetV1 } from "./journalAsset.js";
import { journalDeleteV1, journalUpsertV1 } from "./journalUpsert.js";
import { actorImageV1 } from "./actorImage.js";
import { actorOwnerV1 } from "./actorOwner.js";
import { pf2eCheckV1, supportsPf2eCheckV1Runtime } from "./pf2eCheck.js";
import { pf2eCardV1, supportsPf2eCardV1Runtime } from "./pf2eCard.js";
import { pf2eRerollV1, supportsPf2eRerollV1Runtime } from "./pf2eReroll.js";
import { pf2eFollowupV1 } from "./pf2eFollowup.js";
import {
  pf2eStatisticsV1,
  supportsPf2eStatisticsV1Runtime,
} from "./pf2eStatistics.js";
import {
  MINIMUM_COMBAT_SYNC_FOUNDRY_GENERATION,
  combatSyncV1,
  supportsCombatSyncV1Runtime,
  combatSyncRefusedSystem,
} from "./combatSync.js";
import { combatStateV1 } from "./combatSyncState.js";
import {
  DND5E_RESOURCES_REQUIREMENT,
  KNIGHT_UPSERT_SYSTEM_VERSION_LABEL,
  MINIMUM_KNIGHT_UPSERT_FOUNDRY_GENERATION,
  PF2E_REQUIREMENT,
  PF2E_RESOURCES_REQUIREMENT,
  supportsDnd5eResourcesV1Runtime,
  supportsPf2eActorUpsertV1Runtime,
  supportsPf2eResourcesV1Runtime,
  supportsKnightActorUpsertV1Runtime,
} from "./upsertShared.js";
import {
  foundryGeneration,
  systemId,
  systemVersion,
} from "../foundry/runtime.js";

/** Register every built-in procedure. Each registration adds one capability to
 * the module's advertised set — a promise the apps feature-detect on, so
 * nothing is registered here that cannot succeed on THIS world. */
export function registerBuiltinProcedures(registry: ProcedureRegistry): void {
  registry.register("ping", ping, { kind: "read" });
  registry.register("presence", presence, { kind: "read" });
  // Foundry core formula evaluation only: returns dice and total, not a
  // system-specific check result. Genuinely system-agnostic (core Roll API).
  // Additive; the app falls back to its local formula engine when absent.
  registry.register("roll.execute", rollExecute, { kind: "read" });

  // Live library passthrough: surface content from the GM's own Foundry
  // compendiums as a transient section in the app. This access is not content
  // admission or redistribution rights; responses must never seed a bundled or
  // backend catalog.
  registry.register("compendium.index", compendiumIndex, { kind: "read" });
  registry.register("compendium.get", compendiumGet, { kind: "read" });
  // Shared-screen / projector display. Additive; when absent the app keeps its
  // "Now Showing" spotlight on the local network only. The "display.show"
  // capability is the app's feature-detect key. `clientState`, not `mutation`:
  // it opens a popout on connected browsers and writes no document.
  registry.register("display.show", displayShow, { kind: "clientState" });
  registry.register("display.clear", displayClear, { kind: "clientState" });
  registry.register("journal.upsert.v1", journalUpsertV1, {
    kind: "mutation",
    signedOnly: true,
  });
  registry.register("journal.delete.v1", journalDeleteV1, {
    kind: "mutation",
    signedOnly: true,
  });
  registry.register("journal.asset.v1", journalAssetV1, {
    kind: "mutation",
    signedOnly: true,
  });
  // A character image sent from the app becomes the Actor's image: core
  // `Actor.img`, so every system. Signed-only like the other writes; it saves
  // a file in this world's folder.
  registry.register("actor.image.v1", actorImageV1, {
    kind: "mutation",
    signedOnly: true,
  });
  // Who plays an Actor, as the app's Gamemaster decided: core ownership and
  // `User.character`, so every system. Signed-only like the other writes.
  registry.register("actor.owner.v1", actorOwnerV1, {
    kind: "mutation",
    signedOnly: true,
  });
  // Mirror of the app's combat into a Foundry Combat. Combat and Combatant are
  // core documents, so every system gets it, from the Foundry generation the
  // mapping was checked on (13, the module's own minimum). Signed-only and a
  // mutation like the provisioning lanes.
  if (supportsCombatSyncV1Runtime()) {
    registry.register("combat.sync.v1", combatSyncV1, {
      kind: "mutation",
      signedOnly: true,
    });
    // The way back: every Combat of the world as the apps read it. Signed-only:
    // the backend trusts only this signed read (the change event is a bare
    // nudge), and its snapshot steers the GM's table. Its presence also says
    // combat.sync.v1 adopts an existing Combat.
    registry.register("combat.state.v1", combatStateV1, {
      kind: "read",
      signedOnly: true,
    });
  } else if (combatSyncRefusedSystem()) {
    // The backend never writes to these worlds: say so rather than promise it.
    for (const name of ["combat.sync.v1", "combat.state.v1"])
      registry.markUnsupported(
        name,
        `combat mirroring is not available on ${systemId()}`,
      );
  } else if (foundryGeneration() > 0) {
    for (const name of ["combat.sync.v1", "combat.state.v1"])
      registry.markUnsupported(
        name,
        `Foundry ${foundryGeneration()}; requires Foundry ${MINIMUM_COMBAT_SYNC_FOUNDRY_GENERATION} or later`,
      );
  }
  // Consequential, signed-response-only actor provisioning: `signedOnly` keeps
  // them unadvertised and refused on a responder that cannot sign its replies,
  // and the agent refuses to invoke them without moduleResponseSignatureV1.
  // Only Knight registers the system-specific mappings. The two lanes target different Knight actor
  // types (PC "knight" vs NPC "pnj") and share ONE runtime gate over one Knight
  // version floor, so moving it moves both together.
  if (supportsKnightActorUpsertV1Runtime()) {
    registry.register("actor.upsert.v1", actorUpsertV1, {
      kind: "mutation",
      signedOnly: true,
    });
    registry.register("npc.upsert.v1", npcUpsertV1, {
      kind: "mutation",
      signedOnly: true,
    });
    // Live current resources of an already-provisioned PC: same gate, same
    // signed-only posture, bound Actor only.
    registry.register("actor.resources.v1", actorResourcesV1, {
      kind: "mutation",
      signedOnly: true,
    });
    // Modules and weapons of that PC, one op per request: same gate, same
    // signed-only posture, same targeting.
    registry.register("actor.items.v1", actorItemsV1, {
      kind: "mutation",
      signedOnly: true,
    });
    // A weapon attack the app started, run by the Knight system's own roller:
    // same gate, plus the roller's members this lane calls.
    if (rollKnightClass()) {
      registry.register("knight.attack.v1", knightAttackV1, {
        kind: "mutation",
        signedOnly: true,
      });
    } else {
      registry.markUnsupported(
        "knight.attack.v1",
        "the Knight roller (game.knight.RollKnight) lacks prepareWpnContact, prepareWpnDistance or doRoll",
      );
    }
    if (supportsKnightFollowupV1Runtime()) {
      registry.register("knight.followup.v1", knightFollowupV1, {
        kind: "mutation",
        signedOnly: true,
      });
    } else {
      registry.markUnsupported(
        "knight.followup.v1",
        "the Knight roller lacks damage or violence support",
      );
    }
    // A Knight test the app started (no weapon), run by the same roller:
    // same gate, plus the one member this lane calls.
    if (rollKnightTestClass()) {
      registry.register("knight.test.v1", knightTestV1, {
        kind: "mutation",
        signedOnly: true,
      });
    } else {
      registry.markUnsupported(
        "knight.test.v1",
        "the Knight roller (game.knight.RollKnight) lacks doRoll",
      );
    }
    // Foundry's prepared numbers of linked Actors: a signed-only read on the
    // same gate (the reply becomes sheet numbers).
    registry.register("knight.statistics.v1", knightStatisticsV1, {
      kind: "read",
      signedOnly: true,
    });
  } else if (systemId() === "knight") {
    // A Knight release below the floor, an unparsable version, or an older
    // Foundry generation: the lanes stay unregistered, and the
    // handshake says why, so the backend parks the GM's characters as « not
    // supported on this version » rather than « no module ».
    const reason =
      `Knight ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; ` +
      `requires Knight ${KNIGHT_UPSERT_SYSTEM_VERSION_LABEL} on Foundry ${MINIMUM_KNIGHT_UPSERT_FOUNDRY_GENERATION} or later`;
    registry.markUnsupported("actor.upsert.v1", reason);
    registry.markUnsupported("npc.upsert.v1", reason);
    registry.markUnsupported("actor.resources.v1", reason);
    registry.markUnsupported("actor.items.v1", reason);
    registry.markUnsupported("knight.attack.v1", reason);
    registry.markUnsupported("knight.test.v1", reason);
    registry.markUnsupported("knight.followup.v1", reason);
    registry.markUnsupported("knight.statistics.v1", reason);
  }
  // Live counters of a Fifth Edition character (hit points, temporary hit
  // points, spell slots, exhaustion, conditions): bound or named Actor only,
  // signed-only, on the dnd5e release the write paths were derived from.
  if (supportsDnd5eResourcesV1Runtime()) {
    registry.register("dnd5e.resources.v1", dnd5eResourcesV1, {
      kind: "mutation",
      signedOnly: true,
    });
  } else if (systemId() === "dnd5e") {
    registry.markUnsupported(
      "dnd5e.resources.v1",
      `dnd5e ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; requires ${DND5E_RESOURCES_REQUIREMENT}`,
    );
  }
  // A creature's attack and its damage, rolled by dnd5e from its token; and a
  // character's own attacks, damage and spells. Same gate for both.
  if (supportsDnd5eAttackV1Runtime()) {
    registry.register("dnd5e.attack.v1", dnd5eAttackV1, {
      kind: "mutation",
      signedOnly: true,
    });
    registry.register("dnd5e.hero.v1", dnd5eHeroV1, {
      kind: "mutation",
      signedOnly: true,
    });
  } else if (systemId() === "dnd5e") {
    const why = midiRollsAttacks()
      ? "Midi-QOL rolls attacks its own way: the app keeps its own dice"
      : `dnd5e ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; requires ${DND5E_RESOURCES_REQUIREMENT}`;
    registry.markUnsupported("dnd5e.attack.v1", why);
    registry.markUnsupported("dnd5e.hero.v1", why);
  }
  // A Pathfinder 2e character draft made from the apps: name, ownership,
  // level and the ancestry/heritage/background/class Items named by slug.
  // Signed-only, on the pf2e release the create path was derived from.
  if (supportsPf2eActorUpsertV1Runtime()) {
    registry.register("pf2e.actor.upsert.v1", pf2eActorUpsertV1, {
      kind: "mutation",
      signedOnly: true,
    });
    // The player's completion of that draft (boosts, skills, feats, spells,
    // equipment, lores, additive only): same gate, same signed-only posture.
    registry.register("pf2e.actor.complete.v1", pf2eActorCompleteV1, {
      kind: "mutation",
      signedOnly: true,
    });
  } else if (systemId() === "pf2e") {
    const reason = `pf2e ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; requires ${PF2E_REQUIREMENT}`;
    registry.markUnsupported("pf2e.actor.upsert.v1", reason);
    registry.markUnsupported("pf2e.actor.complete.v1", reason);
  }
  // Live counters of a Pathfinder 2e character (hit points, temporary hit
  // points, hero points, conditions, inventory quantities and catalog adds):
  // bound or named Actor only, signed-only, its own gate on the pf2e floor.
  if (supportsPf2eResourcesV1Runtime()) {
    registry.register("pf2e.resources.v1", pf2eResourcesV1, {
      kind: "mutation",
      signedOnly: true,
    });
  } else if (systemId() === "pf2e") {
    registry.markUnsupported(
      "pf2e.resources.v1",
      `pf2e ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; requires ${PF2E_RESOURCES_REQUIREMENT}`,
    );
  }
  // Foundry's prepared numbers of a Pathfinder 2e Actor (armor class,
  // perception, saves, skills, class DC, spellcasting, strikes) for the app
  // to roll with. A read, signed like the other pf2e procedures, on the
  // resources lane's floor with pf2e's prepared statistics present.
  if (supportsPf2eStatisticsV1Runtime()) {
    registry.register("pf2e.statistics.v1", pf2eStatisticsV1, {
      kind: "read",
      signedOnly: true,
    });
  } else if (systemId() === "pf2e") {
    registry.markUnsupported(
      "pf2e.statistics.v1",
      `pf2e ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; requires ${PF2E_RESOURCES_REQUIREMENT} with prepared statistics`,
    );
  }
  // A check the app started (statistic, strike, spell attack), rolled by pf2e
  // itself so Foundry posts its own card, and the spell or item card of a
  // play: mutations (each creates a chat message, once per event id), signed
  // like the other pf2e lanes, on the live-counters floor. The check also
  // needs pf2e's `Check`.
  if (supportsPf2eCheckV1Runtime()) {
    registry.register("pf2e.check.v1", pf2eCheckV1, {
      kind: "mutation",
      signedOnly: true,
    });
  } else if (systemId() === "pf2e") {
    registry.markUnsupported(
      "pf2e.check.v1",
      `pf2e ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; requires ${PF2E_RESOURCES_REQUIREMENT} with game.pf2e.Check`,
    );
  }
  // A Hero Point reroll of a check card Foundry rolled, rerolled by pf2e's
  // own `Check.rerollFromMessage` (the app spends the Hero Point).
  if (supportsPf2eRerollV1Runtime()) {
    registry.register("pf2e.reroll.v1", pf2eRerollV1, {
      kind: "mutation",
      signedOnly: true,
    });
  } else if (systemId() === "pf2e") {
    registry.markUnsupported(
      "pf2e.reroll.v1",
      `pf2e ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; requires ${PF2E_RESOURCES_REQUIREMENT} with game.pf2e.Check.rerollFromMessage`,
    );
  }
  // The damage, critical damage or consumable effect that follows a card the
  // check or card lane stamped, rolled by pf2e (nothing is spent).
  if (supportsPf2eCheckV1Runtime()) {
    registry.register("pf2e.followup.v1", pf2eFollowupV1, {
      kind: "mutation",
      signedOnly: true,
    });
  } else if (systemId() === "pf2e") {
    registry.markUnsupported(
      "pf2e.followup.v1",
      `pf2e ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; requires ${PF2E_RESOURCES_REQUIREMENT} with game.pf2e.Check`,
    );
  }
  if (supportsPf2eCardV1Runtime()) {
    registry.register("pf2e.card.v1", pf2eCardV1, {
      kind: "mutation",
      signedOnly: true,
    });
  } else if (systemId() === "pf2e") {
    registry.markUnsupported(
      "pf2e.card.v1",
      `pf2e ${systemVersion() || "unknown"} on Foundry ${foundryGeneration() || "unknown"}; requires ${PF2E_RESOURCES_REQUIREMENT}`,
    );
  }
}
