import { applicationV2Class } from "../foundry/runtime.js";
import { localize } from "../util/log.js";

/** One of the module's windows: an ApplicationV2 around our own HTML, in the
 * module's dark palette whatever Foundry's theme (styles/module.css). */
export type ModuleWindow = InstanceType<
  NonNullable<ReturnType<typeof applicationV2Class>>
>;

interface WindowOptions {
  /** Class of the window, beside `tca-window`. */
  cls: string;
  width: number;
  /** Pre-built, already-escaped content. */
  html: string;
  /** A click on an element carrying `data-tca`. */
  onClick?: (action: string) => void;
  /** After the window closed, whoever closed it. */
  onClose: () => void;
}

// The markup last written into each window. A repaint drops the keyboard focus
// and any text selection, so a window is rewritten only when its markup changed.
const painted = new WeakMap<ModuleWindow, string>();

/** A window ready to `render`. Throws when Foundry's ApplicationV2 is missing;
 * every caller catches. The class is built here because the `foundry` global
 * does not exist when this module loads. */
export function createWindow(options: WindowOptions): ModuleWindow {
  const AppV2 = applicationV2Class();
  if (!AppV2) throw new Error("Foundry's ApplicationV2 is unavailable");
  class TableCompanionWindow extends AppV2 {
    protected _renderHTML(): Promise<string> {
      painted.set(this, options.html);
      return Promise.resolve(options.html);
    }
    protected _replaceHTML(html: string, content: HTMLElement): void {
      content.innerHTML =
        `<div class="tca-body">${html}</div>` +
        `<p class="tca-sr" role="status"></p>`;
    }
    protected _getHeaderControls(): unknown[] {
      return []; // only the close button
    }
    protected _onFirstRender(): void {
      const { element } = this;
      if (!element) return;
      element.setAttribute("role", "dialog");
      element.setAttribute("aria-label", "Table Companion");
      element.tabIndex = -1;
      element.addEventListener("click", (event) => {
        const target = (event.target as HTMLElement).closest<HTMLElement>(
          "button[data-tca]",
        );
        if (target) options.onClick?.(target.dataset.tca ?? "");
      });
      // `toggle` (the folded settings) does not bubble: caught on the way down.
      element.addEventListener(
        "toggle",
        (event) => {
          refit(this);
          // On a short screen the unfolded block is below the fold.
          const details = event.target as HTMLDetailsElement;
          if (details.open) details.scrollIntoView({ block: "nearest" });
        },
        true,
      );
    }
    protected _onClose(): void {
      options.onClose();
    }
  }
  return new TableCompanionWindow({
    // Foundry's own dark variables, so what we do not restyle stays readable.
    classes: ["tca-window", options.cls, "themed", "theme-dark"],
    window: { title: "Table Companion", icon: "tca-logo" },
    position: { width: options.width },
  });
}

/** The place a window has when it fits there, and the one refit() gave it. */
type Place = { left: number; top: number };
const places = new WeakMap<ModuleWindow, { home: Place; given: Place }>();

/** Foundry moves a window that grew so that it stays on screen: put it back once
 * it fits again, unless the user moved it since. */
function refit(win: ModuleWindow): void {
  if (win.minimized || !win.position) return;
  const { left, top } = win.position;
  const last = places.get(win);
  const kept = last?.given.left === left && last.given.top === top;
  const home = kept ? last.home : { left, top };
  win.setPosition?.({ ...home });
  places.set(win, {
    home,
    given: { left: win.position.left, top: win.position.top },
  });
}

/** Replace a window's content when it changed, keeping the open « settings »
 * block and the keyboard focus. A new state (its heading and first sentence) and
 * a new banner are announced; the content itself is no live region, or it would
 * be read whole at each change. */
export function paint(win: ModuleWindow, html: string): void {
  const body = win.element?.querySelector<HTMLElement>(".tca-body");
  if (!body || painted.get(win) === html) return;
  painted.set(win, html);
  const heading = () => body.querySelector<HTMLElement>("h2");
  const active = body.ownerDocument.activeElement;
  const focused = active !== null && body.contains(active);
  const key = active?.getAttribute("data-tca");
  const open = body.querySelector("details")?.open ?? false;
  const text = (selector: string) =>
    body.querySelector(selector)?.textContent?.trim() ?? "";
  const title = text("h2");
  const banner = text(".tca-banner p");

  body.innerHTML = html;
  const details = body.querySelector("details");
  if (details) details.open = open;
  refit(win);
  if (focused) {
    const same = key && body.querySelector<HTMLElement>(`[data-tca="${key}"]`);
    (same || heading())?.focus({ preventScroll: true });
  }
  const news = [
    text(".tca-banner p") === banner ? "" : text(".tca-banner p"),
    ...(text("h2") === title ? [] : [text("h2"), text("h2 ~ p, h2 ~ ol > li")]),
  ].filter(Boolean);
  // A full stop between them, for the voice.
  if (news.length)
    announce(win, news.map((s) => s.replace(/[^.?!…]$/, "$&.")).join(" "));
}

/** Say `text` to a screen reader. */
export function announce(win: ModuleWindow, text: string): void {
  const live = win.element?.querySelector(".tca-sr");
  if (live) live.textContent = text;
}

/** The copy result, said and shown. Tries the async Clipboard API, then the
 * legacy selection copy (Firefox over plain http has no Clipboard API). False
 * when neither worked: the text stays on screen, selectable. */
export async function copyText(
  text: string,
  source: HTMLElement | null | undefined,
): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const selection = window.getSelection();
    if (source && selection) {
      selection.selectAllChildren(source);
      if (document.execCommand("copy")) return true;
    }
  } catch {
    // Reported below.
  }
  ui.notifications?.warn(localize("setup.error.copy"));
  return false;
}
