import { escapeHtml } from "../util/html.js";
import { localize } from "../util/log.js";
import { joinLink, pairingLink, qrImg, siteUrl } from "./links.js";
import type { Problem, SetupState } from "./setupState.js";

/** What surrounds the state: the parts that never decide which one is shown. */
export interface SetupView {
  /** The Companion user's current name (the app logs in under it). */
  userName: string;
  /** Characters the app cannot see. */
  unseen: string[];
  /** Players in the app; `state` is a `setup.players` key. */
  players: { name: string; state: string }[];
  /** How many players are shown the invite, or null. */
  sharedWith: number | null;
  /** What the last action did, for a moment after it. */
  flash: "copied" | "sent" | null;
  /** The folded « link settings »: label and value of each line. */
  details: [string, string][];
  /** There is a link to reset. */
  canReset: boolean;
}

const t = (key: string, data?: Record<string, string>) =>
  escapeHtml(localize(`setup.${key}`, data));

const icon = (name: string) =>
  `<i class="fa-regular ${name}" aria-hidden="true"></i>`;

function button(
  action: string,
  label: string,
  {
    cls = "",
    ico = "",
    off = false,
  }: { cls?: string; ico?: string; off?: boolean } = {},
): string {
  return (
    `<button type="button" class="${cls}" data-tca="${action}"` +
    // Not `disabled`, which would drop the keyboard focus.
    `${off ? ' aria-disabled="true"' : ""}>` +
    `${ico && icon(ico)}<span>${label}</span></button>`
  );
}

// The heading takes the focus when a repaint removes the focused control.
const heading = (text: string) => `<h2 tabindex="-1">${text}</h2>`;

/** Icon, title, sentence, and at most one action. */
function message(
  ico: string,
  title: string,
  text: string,
  action = "",
): string {
  return (
    `<div class="tca-main"><span class="tca-icon">${icon(ico)}</span>` +
    `${heading(title)}<p>${text}</p>${action}</div>`
  );
}

/** These settle by themselves while the window is open. */
const BUSY: Problem[] = ["linking", "enrolling"];

/** The one action of a problem, when this window has one. */
function problemAction(problem: Problem, view: SetupView): string {
  const main = { cls: "tca-primary tca-wide" };
  if (problem === "unlinked")
    return button("linkPhone", t("problem.unlinked.action"), main);
  if (problem === "silent")
    return view.flash === "sent"
      ? button("retry", t("problem.silent.sent"), {
          cls: "tca-wide",
          off: true,
        })
      : button("retry", t("problem.silent.action"), main);
  // Not the settings' « newPassword »: the focus is kept by this name.
  if (problem === "offline" || problem === "world")
    return button("replacePassword", t("settings.newPassword"), {
      cls: "tca-wide",
    });
  return "";
}

/** The link works. */
const READY = ["open", "closed", "unknown"];

/** The line at the bottom left: is anything left to do? */
function status(state: SetupState, view: SetupView): string {
  const [key, ok] =
    state.kind === "noUser"
      ? ["todo", false]
      : state.kind === "phone"
        ? ["phone", false]
        : state.kind === "request"
          ? ["request", false]
          : state.kind === "problem" && BUSY.includes(state.problem)
            ? ["busy", false]
            : READY.includes(state.kind) && view.unseen.length === 0
              ? ["linked", true]
              : ["check", false];
  return `<span class="tca-state${ok ? " tca-ok" : ""}">${t(`status.${key}`)}</span>`;
}

function unseenHtml(names: string[]): string {
  if (names.length === 0) return "";
  const many = names.length > 1;
  return (
    `<div class="tca-banner"><p>${t(many ? "unseen.many" : "unseen.one", {
      count: String(names.length),
      names: names.join(", "),
    })}</p>` +
    button("reveal", t(many ? "unseen.showMany" : "unseen.showOne"), {
      cls: "tca-outline",
      ico: "fa-eye",
    }) +
    `</div>`
  );
}

function playersHtml(players: SetupView["players"]): string {
  if (players.length === 0) return "";
  const rows = players
    .map(
      ({ name, state }) =>
        `<li data-state="${state}"><span>${escapeHtml(name)}</span>` +
        `<span>${t(`players.${state}`)}</span></li>`,
    )
    .join("");
  return `<ul class="tca-players" aria-label="${t("players.title")}">${rows}</ul>`;
}

/** « Show to players », or « Hide » while they are shown the invite. */
const shareButton = (n: number | null) =>
  button(
    "share",
    n === null
      ? t("invite.show")
      : t(`invite.${["hideAll", "hideOne"][n] ?? "hide"}`, { n: String(n) }),
    { cls: n === null ? "tca-primary" : "tca-outline", ico: "fa-display" },
  );

function mainHtml(state: SetupState, view: SetupView): string {
  switch (state.kind) {
    case "insecure":
      return message("fa-lock-open", t("insecure.title"), t("insecure.text"));
    case "noUser":
      return (
        `<div class="tca-alert"><span class="tca-icon">${icon("fa-triangle-exclamation")}</span>` +
        `${heading(t("noUser.title"))}<p>${t("noUser.text")}</p>` +
        button("create", t("noUser.create"), {
          cls: "tca-primary tca-big",
          ico: "fa-user-plus",
        }) +
        `</div><div class="tca-get"><a href="${siteUrl("beta/")}" target="_blank" ` +
        `rel="noopener noreferrer">${t("noUser.getApp")}</a></div>`
      );
    case "phone":
      return (
        `<div class="tca-main tca-phone">${heading(t("phone.title"))}<ol>` +
        `<li><p>${t("phone.scan")}</p>${qrImg(pairingLink(view.userName), localize("setup.phone.qr"))}</li>` +
        `<li><p>${t("phone.open")}</p></li>` +
        `<li><p>${t("phone.type")}</p><div class="tca-row">` +
        `<code tabindex="0" data-tca="secret">${escapeHtml(state.password)}</code>` +
        copyButton("copyPassword", "phone.copy", view.flash) +
        `</div><p class="tca-hint">${t("phone.once")}</p></li></ol></div>`
      );
    case "request":
      return (
        `<div class="tca-main">${heading(t("request.title"))}` +
        `<p>${t("request.from", { name: state.userName })}</p>` +
        `<div class="tca-fingerprint">${escapeHtml(state.fingerprint)}</div>` +
        `<p>${t("request.compare")}</p><div class="tca-row">` +
        button("ignore", t("request.ignore")) +
        button("trust", t("request.trust"), { cls: "tca-primary" }) +
        `</div></div>`
      );
    case "problem": {
      const { problem } = state;
      return message(
        BUSY.includes(problem) ? "fa-mobile" : "fa-triangle-exclamation",
        t(`problem.${problem}.title`, { name: state.gm ?? "" }),
        t(`problem.${problem}.text`),
        problemAction(problem, view),
      );
    }
    case "open": {
      const { invite } = state;
      return (
        unseenHtml(view.unseen) +
        `<div class="tca-main">` +
        heading(
          invite.tableName ? escapeHtml(invite.tableName) : t("invite.title"),
        ) +
        qrImg(joinLink(invite), localize("setup.invite.qr")) +
        `<div class="tca-code">${escapeHtml(invite.code)}</div>` +
        `<div class="tca-row">` +
        shareButton(view.sharedWith) +
        copyButton("copyCode", "invite.copy", view.flash) +
        `</div>${playersHtml(view.players)}</div>`
      );
    }
    case "closed":
      return (
        unseenHtml(view.unseen) +
        message(
          "fa-mobile",
          state.tableName
            ? t("closed.title", { table: state.tableName })
            : t("closed.titleUnnamed"),
          t("closed.text"),
        )
      );
    case "unknown":
      return (
        unseenHtml(view.unseen) +
        message("fa-mobile", t("unknown.title"), t("unknown.text"))
      );
  }
}

const copyButton = (action: string, label: string, flash: SetupView["flash"]) =>
  button(action, t(flash === "copied" ? "copied" : label), {
    cls: "tca-copy",
    ico: flash === "copied" ? "fa-check" : "fa-copy",
  });

function detailsHtml(state: SetupState, view: SetupView): string {
  const rows = view.details
    .map(
      ([label, value]) =>
        `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`,
    )
    .join("");
  const actions =
    (state.kind === "noUser"
      ? ""
      : button("newPassword", t("settings.newPassword"))) +
    (view.canReset ? button("resetLink", t("settings.resetLink")) : "");
  return (
    `<details class="tca-settings"><summary data-tca="settings">` +
    `${status(state, view)}<span>${t("settings.title")}</span>` +
    `${icon("fa-chevron-right")}</summary><div><dl>${rows}</dl>` +
    (actions && `<div class="tca-row">${actions}</div>`) +
    `<p class="tca-hint">${t("settings.warning", { name: view.userName })}</p>` +
    `</div></details>`
  );
}

/** The whole content of the window. PURE; every string from the world or the
 * app is escaped here. */
export function setupHtml(state: SetupState, view: SetupView): string {
  // The players still have the invite on screen when the link drops.
  const hide =
    state.kind !== "open" && view.sharedWith !== null
      ? `<div class="tca-hide">${shareButton(view.sharedWith)}</div>`
      : "";
  return mainHtml(state, view) + hide + detailsHtml(state, view);
}
