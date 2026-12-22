import qrcode from "qrcode-generator";
import type { JoinInvite } from "../setup/invite.js";
import { escapeHtml } from "../util/html.js";
import { log } from "../util/log.js";

/** A page of the Table Companion site, in French for a French Foundry. */
export function siteUrl(path: string): string {
  const fr = game.i18n?.lang?.split("-")[0] === "fr" ? "fr/" : "";
  return `https://tablecompanion.app/${fr}${path}`;
}

/** The link a player's phone opens. The code and the key stay after the `#`,
 * which a browser never sends to the site. */
export function joinLink({ code, tableKey }: JoinInvite): string {
  return siteUrl(`join/#tablecompanion://join/${code}?tk=${tableKey}`);
}

/** The link the Gamemaster's phone scans: who to log in as and where. Never the
 * password, which the app ignores in a link. */
export function pairingLink(userName: string): string {
  return `tablecompanion://pair?u=${encodeURIComponent(userName)}${hostParam()}`;
}

/** The Foundry server this browser is on, or "" when it is of no use to a
 * phone: a loopback address would point the app at the phone itself. */
function hostParam(): string {
  try {
    const { origin, hostname } = new URL(window.location.origin);
    // URL keeps IPv6 hosts bracketed, e.g. "[::1]".
    return /^(localhost|.*\.localhost|\[::1\]|127\..*)$/.test(hostname)
      ? ""
      : `&h=${encodeURIComponent(origin)}`;
  } catch {
    return "";
  }
}

/** A QR code as an `<img>`, or "" when it cannot be made: the code or the
 * password beside it is still there to type. */
export function qrImg(data: string, alt: string): string {
  try {
    const qr = qrcode(0, "M");
    qr.addData(data);
    qr.make();
    return `<img class="tca-qr" src="${qr.createDataURL(8, 32)}" alt="${escapeHtml(alt)}">`;
  } catch {
    // Without the error: it could quote the data.
    log.warn("could not draw a QR code");
    return "";
  }
}
