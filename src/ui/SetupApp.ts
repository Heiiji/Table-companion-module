import {
  CAP_RESPONSE_SIG,
  CLOCK_SKEW_WARN_MS,
  LINK_STALE_MS,
  MODULE_ID,
} from "../constants.js";
import {
  dialogV2Class,
  foundryHooks,
  gameActors,
  gameModules,
  type UserLike,
} from "../foundry/runtime.js";
import type { Channel, LinkStatus, Pairing } from "../rpc/channel.js";
import { signatureSupport } from "../rpc/signatureSupport.js";
import { APP_PRESENCE_STALE_MS, appPresence } from "../setup/appPresence.js";
import {
  COMPANION_USER_NAME,
  ensureCompanionUser,
  findCompanionUser,
  resetCompanionPassword,
} from "../setup/companion-user.js";
import {
  companionVisibility,
  shareUnseenWithCompanion,
} from "../setup/companionVisibility.js";
import { responderGM } from "../setup/election.js";
import { tableInvite } from "../setup/invite.js";
import { escapeHtml } from "../util/html.js";
import { localize, log } from "../util/log.js";
import {
  hideInvite,
  sharedWith,
  showInvite,
  syncInvite,
} from "./inviteShare.js";
import { setupHtml, type SetupView } from "./setupHtml.js";
import { setupState, type SetupState } from "./setupState.js";
import {
  announce,
  copyText,
  createWindow,
  paint,
  type ModuleWindow,
} from "./window.js";

/**
 * The Gamemaster's window and its button in Foundry's players panel. The window
 * shows one state (setupState.ts) drawn by setupHtml.ts; this file reads the
 * world, repaints both and runs the actions.
 */

/** Covers what no event announces: an aging link, a backend that stops. */
const REFRESH_MS = 4000;
/** How long after loading a silent link is not called a problem yet. */
const STARTUP_MS = 20_000;
const COPIED_MS = 1800;
const SENT_MS = 5000;

// The single window. While it is open a first contact of the app may pair.
let win: ModuleWindow | undefined;
// The password just generated: shown until the phone logs in with it or the
// window closes, and kept nowhere else.
let password: string | null = null;
let flashTimer: ReturnType<typeof setTimeout> | undefined;
let flash: SetupView["flash"] = null;
// One action at a time: a second click on « Create » must not make two users.
let busy = false;
// The user exists before its password is known here: no state is right then.
let creating = false;
let state: SetupState | undefined;
// The characters the banner names: « make visible » changes these and no other.
let visibility: ReturnType<typeof companionVisibility> = null;

function companionName(): string {
  // The GM may have renamed the user, and the app logs in under that name.
  return findCompanionUser()?.name || COMPANION_USER_NAME;
}

function readState(channel: Channel, pairing: Pairing): SetupState {
  const status = channel.getStatus();
  const companion = findCompanionUser();
  return setupState({
    now: Date.now(),
    support: signatureSupport(),
    hasUser: companion !== undefined,
    online: companion?.active ?? false,
    password,
    pending: pairing.pending && {
      userName: pairing.pending.userName,
      fingerprint: pairing.pending.fingerprint,
    },
    ignored: pairing.ignored,
    paired: pairing.paired,
    otherGm: status.isResponder ? null : (responderGM()?.name ?? ""),
    signs: channel.advertisedCapabilities().includes(CAP_RESPONSE_SIG),
    pairingIssue: status.pairingIssue,
    listsKeys: status.enrolledKeys !== null,
    keyEnrolled: channel.replyKeyEnrolled(),
    skewMs: status.lastSkewMs,
    lastHeardAt: status.lastAgentHelloAt ?? startedAt,
    invite: tableInvite.get(),
  });
}

/** One line per seat the backend reports, named after its Foundry Actor, else
 * the app's label, else its position. Ordered by member id, so the same seats
 * always give the same HTML. */
function players(): SetupView["players"] {
  const snapshot = appPresence.get();
  if (!snapshot) return [];
  const stale = Date.now() - snapshot.receivedAt > APP_PRESENCE_STALE_MS;
  return [...snapshot.seats]
    .sort((a, b) => (a.memberId < b.memberId ? -1 : 1))
    .map((seat, i) => ({
      name:
        (seat.actorId && gameActors()?.get(seat.actorId)?.name) ||
        seat.label ||
        localize("setup.players.seat", { n: String(i + 1) }),
      state: stale ? "unknown" : seat.state,
    }));
}

function browserKey(channel: Channel, status: LinkStatus): string {
  const signs = channel.advertisedCapabilities().includes(CAP_RESPONSE_SIG);
  if (status.isResponder && !signs) return "unable";
  if (status.isResponder && status.pairingIssue === "response_key_mismatch")
    return "unknown";
  const enrolled = channel.replyKeyEnrolled();
  if (enrolled === null && !status.isResponder) return "standby";
  return enrolled === false ? "unknown" : "known";
}

/** The lines of the folded settings: what to read out when asking for help. */
function details(channel: Channel, pairing: Pairing): SetupView["details"] {
  const status = channel.getStatus();
  const companion = findCompanionUser();
  const live =
    status.lastAgentHelloAt !== null &&
    Date.now() - status.lastAgentHelloAt < LINK_STALE_MS;
  const line = (key: string, value: string): [string, string] => [
    localize(`setup.settings.${key}`),
    value,
  ];
  const skew = Math.abs(status.lastSkewMs ?? 0);
  return [
    line(
      "user",
      companion
        ? localize(
            `setup.settings.${companion.active ? "userOnline" : "userOffline"}`,
            { name: companionName() },
          )
        : localize("setup.settings.userMissing"),
    ),
    line(
      "link",
      localize(`setup.settings.${live ? "linkLive" : "linkIdle"}`) +
        (live && status.agentPeer?.version
          ? ` (${status.agentPeer.version})`
          : ""),
    ),
    ...(pairing.paired ? [line("fingerprint", pairing.fingerprint)] : []),
    line(
      "browser",
      localize(`setup.settings.browserKey.${browserKey(channel, status)}`),
    ),
    ...(status.pairingIssue === "world_mismatch"
      ? [line("world", localize("setup.settings.worldOther"))]
      : []),
    ...(skew > CLOCK_SKEW_WARN_MS
      ? [
          line(
            "clock",
            localize("setup.settings.seconds", {
              seconds: String(Math.round(skew / 1000)),
            }),
          ),
        ]
      : []),
    ...(visibility?.total
      ? [
          line(
            "sheets",
            localize("setup.settings.sheetsValue", {
              n: String(visibility.total - visibility.unseen.length),
              m: String(visibility.total),
            }),
          ),
        ]
      : []),
    // A procedure this runtime withholds (an unsupported system version), with
    // its reason, so a silent lane explains itself.
    ...Object.entries(channel.withheldProcedures() ?? {}),
    line("version", `module ${gameModules()?.get(MODULE_ID)?.version ?? "?"}`),
  ];
}

/** Read the world again and repaint the button, the players' screens and the
 * window. Cheap when nothing changed. */
async function refresh(channel: Channel): Promise<void> {
  // The only await comes first: everything below reads one moment, so two
  // overlapping refreshes cannot paint an older one last.
  const pairing = await channel.getPairing();
  if (creating) return; // refreshed at the end of the action
  state = readState(channel, pairing);
  paintButton(state, channel);
  syncInvite(tableInvite.get()?.join ?? null);
  if (win) paint(win, contentHtml(channel, state, pairing));
}

function contentHtml(
  channel: Channel,
  current: SetupState,
  pairing: Pairing,
): string {
  visibility = companionVisibility();
  return setupHtml(current, {
    userName: companionName(),
    unseen: (visibility?.unseen ?? []).map((a) => a.name || a.id || ""),
    players: players(),
    sharedWith: sharedWith(),
    flash,
    details: details(channel, pairing),
    canReset: pairing.paired,
  });
}

// --- Actions ---------------------------------------------------------------

/** Ask before a reset the app has to recover from; true only on Yes. */
async function confirmReset(kind: "password" | "link"): Promise<boolean> {
  const answer = await dialogV2Class()?.confirm?.({
    window: { title: localize(`setup.confirm.${kind}.title`) },
    content: `<p>${escapeHtml(
      localize(`setup.confirm.${kind}.text`, { name: companionName() }),
    )}</p>`,
    yes: { label: localize(`setup.confirm.${kind}.yes`), default: false },
    rejectClose: false,
    modal: true,
  });
  return answer === true;
}

async function newPassword(channel: Channel): Promise<void> {
  try {
    password = await resetCompanionPassword();
    channel.forgetIgnoredPairings();
  } catch (err) {
    log.error("reset password failed", err);
    ui.notifications?.error(localize("setup.error.resetFailed"));
  }
}

async function create(): Promise<void> {
  creating = true;
  try {
    password = (await ensureCompanionUser()).password ?? null;
  } catch (err) {
    log.error("companion setup failed", err);
    ui.notifications?.error(localize("setup.error.createFailed"));
  } finally {
    creating = false;
  }
}

async function reveal(): Promise<void> {
  if (!visibility) return;
  try {
    await shareUnseenWithCompanion(visibility);
  } catch (err) {
    log.error("could not share the characters", err);
    ui.notifications?.error(localize("setup.error.shareFailed"));
  }
}

/** Say what an action did, on its button, for a moment. */
function show(
  channel: Channel,
  what: NonNullable<SetupView["flash"]>,
  key: string,
  ms: number,
): void {
  flash = what;
  if (win) announce(win, localize(key));
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flash = null;
    void refresh(channel);
  }, ms);
}

async function copy(channel: Channel, text: string, selector: string) {
  if (!(await copyText(text, win?.element?.querySelector(selector)))) return;
  show(channel, "copied", "setup.copied", COPIED_MS);
}

async function act(channel: Channel, action: string): Promise<void> {
  switch (action) {
    case "create":
      return create();
    case "linkPhone":
      return newPassword(channel);
    case "newPassword":
    case "replacePassword":
      if (await confirmReset("password")) await newPassword(channel);
      return;
    case "resetLink":
      if (await confirmReset("link")) await channel.resetPairing();
      return;
    case "retry":
      if (flash) return;
      channel.sendHello();
      return show(channel, "sent", "setup.problem.silent.sent", SENT_MS);
    case "trust":
      return channel.trustPendingPairing();
    case "ignore":
      return channel.ignorePendingPairing();
    case "reveal":
      return reveal();
    case "share":
      if (sharedWith() !== null) hideInvite();
      else if (state?.kind === "open" && !showInvite(state.invite))
        ui.notifications?.info(localize("setup.error.noPlayers"));
      return;
    case "copyCode":
      if (state?.kind === "open")
        await copy(channel, state.invite.code, ".tca-code");
      return;
    case "copyPassword":
      if (password !== null) await copy(channel, password, "code");
  }
}

async function onClick(channel: Channel, action: string): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await act(channel, action);
  } catch (err) {
    log.error(`setup action "${action}" failed`, err);
  } finally {
    busy = false;
  }
  await refresh(channel);
}

// --- The window ------------------------------------------------------------

/** Open the Gamemaster's window, or bring it forward. `focus` false when nobody
 * asked for it: the keyboard stays where it is. */
export async function openSetupApp(
  channel: Channel,
  focus = true,
): Promise<void> {
  if (!game.user?.isGM) {
    ui.notifications?.warn(localize("setup.error.gmOnly"));
    return;
  }
  try {
    const pairing = await channel.getPairing();
    if (win) {
      await refresh(channel);
      // No element yet: another call is opening it right now.
      if (win?.element) win.bringToFront?.();
      return;
    }
    state = readState(channel, pairing);
    const opener = focus ? (document.activeElement as HTMLElement) : null;
    const opened = createWindow({
      cls: "tca-setup",
      width: 420,
      html: contentHtml(channel, state, pairing),
      onClick: (action) => void onClick(channel, action),
      onClose: () => {
        win = undefined;
        password = null;
        channel.closePairingWindow();
        if (opener?.isConnected) opener.focus();
        void refresh(channel);
      },
    });
    win = opened;
    await opened.render({ force: true });
    if (focus) opened.element?.focus({ preventScroll: true });
    // The window is the explicit « I am linking now » moment: a first contact
    // may pair only while it is open. Announce this browser, so a connected
    // backend answers now rather than at its next hello.
    channel.openPairingWindow();
    if (!pairing.paired) channel.sendHello();
  } catch (err) {
    win = undefined;
    log.error("could not open the setup window", err);
  }
}

// --- The button in Foundry's players panel ---------------------------------

let panelButton: HTMLButtonElement | undefined;
let startedAt = 0;

/** What the button says, and whether it calls for attention. While the page is
 * still connecting, a link that is not up yet is no problem. */
export function buttonLabel(
  current: SetupState,
  starting: boolean,
): { key: string; alert: boolean } {
  switch (current.kind) {
    case "open":
    case "closed":
    case "unknown":
      return { key: "invite", alert: false };
    case "problem":
      return starting && ["offline", "browser"].includes(current.problem)
        ? { key: "invite", alert: false }
        : { key: "problem", alert: true };
    default:
      return { key: current.kind, alert: true };
  }
}

/** Put the button back in the panel, which Foundry redraws at will. Without the
 * panel (another layout, a module that replaces it) there is no button; the
 * settings entry stays. */
function placeButton(): void {
  const panel =
    document.querySelector("#players #players-active") ??
    document.querySelector("#players");
  if (!panel || !panelButton || panel.contains(panelButton)) return;
  const stats = panel.querySelector(":scope > #performance-stats");
  if (stats) stats.before(panelButton);
  else panel.append(panelButton);
}

function paintButton(current: SetupState, channel: Channel): void {
  try {
    if (!panelButton) {
      panelButton = document.createElement("button");
      panelButton.type = "button";
      panelButton.addEventListener("click", () => void openSetupApp(channel));
    }
    const { key, alert } = buttonLabel(
      current,
      Date.now() - startedAt < STARTUP_MS,
    );
    const html =
      `<i class="fa-regular ${alert ? "fa-triangle-exclamation" : "fa-mobile"}" aria-hidden="true"></i>` +
      `<span>${escapeHtml(localize(`setup.panel.${key}`))}</span>`;
    if (panelButton.dataset.label !== key) {
      panelButton.dataset.label = key;
      panelButton.className = `tca-panel-button${alert ? " tca-alerting" : ""}`;
      panelButton.innerHTML = html;
    }
    placeButton();
  } catch (err) {
    log.warn("could not place the button in the players panel", err);
  }
}

/** Gamemaster clients, at `ready`: keep the button and the open window current,
 * and open the window once per session while the Companion user is missing. */
export function startSetup(channel: Channel): void {
  startedAt = Date.now();
  const update = () => void refresh(channel);
  const hooks = foundryHooks();
  // Foundry redraws the panel when users change: put the button back at once,
  // before the asynchronous refresh, so it does not blink.
  hooks?.on("renderPlayers", () => {
    placeButton();
    update();
  });
  hooks?.on("userConnected", (user: UserLike, connected: boolean) => {
    // Logged in: the password was typed, it has nothing left to do on screen.
    // ponytail: a backend that reconnects on its old session after a password
    // reset hides it too early; the GM asks for another one.
    if (connected && user.id === findCompanionUser()?.id) password = null;
    update();
  });
  for (const hook of ["createUser", "updateUser", "deleteUser"])
    hooks?.on(hook, update);
  // After the stores took the event (registered before this).
  channel.onEvent(update);
  setInterval(update, REFRESH_MS);
  update();
  // Only without a Companion user: there is then nothing that could pair
  // without the Gamemaster's word.
  if (!findCompanionUser()) void openSetupApp(channel, false);
}
