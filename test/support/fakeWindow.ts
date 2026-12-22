import { vi } from "vitest";

/** What the module's windows touch of the DOM, without a DOM: the HTML of the
 * body, the announced text, the focus, and clicks on `data-tca` buttons. */
class FakeBody {
  writes = 0;
  /** `data-tca` of the focused element, "" for one without, null for none. */
  focusKey: string | null = null;
  focused: string[] = [];
  details = { open: false };
  private html = "";
  readonly ownerDocument = {
    get activeElement(): unknown {
      return body.focusKey === null
        ? null
        : { getAttribute: () => body.focusKey || null };
    },
  };
  constructor() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    body = this;
  }
  get innerHTML(): string {
    return this.html;
  }
  set innerHTML(html: string) {
    this.writes += 1;
    this.html = html;
    this.details = { open: false };
  }
  contains(node: unknown): boolean {
    return node !== null;
  }
  querySelector(selector: string): unknown {
    if (selector === "details")
      return this.html.includes("<details") ? this.details : null;
    if (selector === "h2")
      return {
        textContent: /<h2[^>]*>(.*?)<\/h2>/.exec(this.html)?.[1],
        focus: () => this.focused.push("h2"),
      };
    const text = (pattern: RegExp) => {
      const textContent = pattern.exec(this.html)?.[1].replace(/<[^>]*>/g, "");
      return textContent === undefined ? null : { textContent };
    };
    if (selector === ".tca-banner p")
      return text(/<div class="tca-banner"><p>(.*?)<\/p>/);
    if (selector === "h2 ~ p, h2 ~ ol > li")
      return text(/<\/h2>.*?<(?:p|li)>(.*?)<\/(?:p|li)>/);
    const key = /^\[data-tca="(\w+)"\]$/.exec(selector)?.[1];
    return key && this.html.includes(`data-tca="${key}"`)
      ? { focus: () => this.focused.push(key) }
      : null;
  }
}
let body: FakeBody;

/** Foundry's ApplicationV2, as far as the module's windows use it. */
export class FakeAppV2 {
  static instances: FakeAppV2[] = [];
  element: unknown;
  body = new FakeBody();
  live = { textContent: "" };
  closed = false;
  position = { left: 100, top: 100 };
  /** The lowest place its height leaves on screen. */
  maxTop = 500;
  setPosition(place: { left: number; top: number }): void {
    this.position = { ...place, top: Math.min(place.top, this.maxTop) };
  }
  bringToFront = vi.fn();
  focus = vi.fn();
  private onClick?: (event: unknown) => void;
  constructor(readonly options: { classes: string[] }) {
    FakeAppV2.instances.push(this);
  }
  async render(): Promise<void> {
    const self = this as unknown as {
      _renderHTML(): Promise<string>;
      _replaceHTML(html: string, content: object): void;
      _onFirstRender(): void;
    };
    const content = { innerHTML: "" };
    self._replaceHTML(await self._renderHTML(), content);
    const inner = /^<div class="tca-body">(.*)<\/div><p class="tca-sr"/s.exec(
      content.innerHTML,
    );
    this.body.innerHTML = inner?.[1] ?? "";
    this.body.writes = 0;
    this.element = {
      setAttribute: () => {},
      focus: this.focus,
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "click") this.onClick = fn;
      },
      querySelector: (selector: string) =>
        selector === ".tca-body"
          ? this.body
          : selector === ".tca-sr"
            ? this.live
            : {},
    };
    self._onFirstRender();
  }
  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.element = null;
      (this as unknown as { _onClose(): void })._onClose();
    }
    return Promise.resolve();
  }
  get html(): string {
    return this.body.innerHTML;
  }
  /** Click a button of the content; throws when it is not there. */
  click(action: string): void {
    if (!new RegExp(`<button[^>]*data-tca="${action}"`).test(this.html))
      throw new Error(`no button "${action}"`);
    this.onClick?.({
      target: { closest: () => ({ dataset: { tca: action } }) },
    });
  }
}
