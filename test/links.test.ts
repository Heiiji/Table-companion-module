import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { joinLink, pairingLink, qrImg } from "../src/ui/links.js";

const at = (origin: string, lang = "en") => {
  vi.stubGlobal("window", { location: { origin } });
  vi.stubGlobal("game", { i18n: { lang } });
};
beforeEach(() => at("https://foundry.example.com:30000"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("links the phone with the user and the server, never a password", () => {
  expect(pairingLink("Table Bot&p=x")).toBe(
    "tablecompanion://pair?u=Table%20Bot%26p%3Dx" +
      "&h=https%3A%2F%2Ffoundry.example.com%3A30000",
  );
});

it.each([
  "http://localhost:30000",
  "http://foundry.localhost",
  "http://127.0.0.1:30000",
  "http://[::1]:30000",
  "null",
])("leaves out a server the phone cannot reach (%s)", (origin) => {
  at(origin);
  expect(pairingLink("Companion")).toBe("tablecompanion://pair?u=Companion");
});

it("keeps a LAN address", () => {
  at("http://192.168.1.20:30000");
  expect(pairingLink("C")).toContain("&h=http%3A%2F%2F192.168.1.20%3A30000");
});

it("puts the code and the key after the # of the site's page", () => {
  const invite = { code: "K7M4QR", tableKey: "KEY" };
  const link = "join/#tablecompanion://join/K7M4QR?tk=KEY";
  expect(joinLink(invite)).toBe(`https://tablecompanion.app/${link}`);
  at("https://f.example", "fr");
  expect(joinLink(invite)).toBe(`https://tablecompanion.app/fr/${link}`);
});

it("draws a QR code, or nothing when the text does not fit one", () => {
  expect(qrImg("abc", 'a "b"')).toMatch(
    /^<img class="tca-qr" src="data:image\/gif;base64,[^"]+" alt="a &quot;b&quot;">$/,
  );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(qrImg("secret".repeat(1000), "alt")).toBe("");
  expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
});
