import { test } from "node:test";
import assert from "node:assert/strict";
import { shortcutFromEvent, NEEDS_MODIFIER, UNSUPPORTED_KEY } from "../src/lib/key-combo.js";
import { shortcutSentence, recordedSentence } from "../src/lib/shortcut.js";

const press = (key, code, mods = {}, options) =>
  shortcutFromEvent(
    { key, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods },
    options,
  );

test("a letter with Alt and Shift gives the shortcut in Firefox's order", () => {
  assert.deepEqual(press("w", "KeyW", { shiftKey: true, altKey: true }), { status: "ok", shortcut: "Alt+Shift+W" });
  assert.deepEqual(press("W", "KeyW", { ctrlKey: true, altKey: true, shiftKey: true }), {
    status: "ok",
    shortcut: "Ctrl+Alt+Shift+W",
  });
});

test("a letter with Ctrl, and a digit with Alt", () => {
  assert.equal(press("k", "KeyK", { ctrlKey: true }).shortcut, "Ctrl+K");
  assert.equal(press("5", "Digit5", { altKey: true }).shortcut, "Alt+5");
});

test("the letter comes from the key's code, so Alt's changed characters don't matter", () => {
  assert.equal(press("å", "KeyA", { altKey: true }).shortcut, "Alt+A");
});

test("a function key works alone and with modifiers", () => {
  assert.deepEqual(press("F5", "F5"), { status: "ok", shortcut: "F5" });
  assert.equal(press("F12", "F12", { shiftKey: true }).shortcut, "Shift+F12");
  assert.equal(press("F2", "F2", { ctrlKey: true }).shortcut, "Ctrl+F2");
});

test("a bare letter, a bare digit and Shift with a letter are rejected", () => {
  for (const found of [
    press("a", "KeyA"),
    press("7", "Digit7"),
    press("A", "KeyA", { shiftKey: true }),
    press("ArrowUp", "ArrowUp"),
  ]) {
    assert.deepEqual(found, { status: "invalid", message: NEEDS_MODIFIER });
  }
});

test("a press of only a modifier keeps waiting", () => {
  for (const key of ["Control", "Alt", "Shift", "Meta", "AltGraph"]) {
    assert.deepEqual(press(key, `${key}Left`, { ctrlKey: key === "Control" }), { status: "wait" });
  }
});

test("Escape cancels", () => {
  assert.deepEqual(press("Escape", "Escape"), { status: "cancel" });
  assert.deepEqual(press("Escape", "Escape", { ctrlKey: true }), { status: "cancel" });
});

test("arrow keys, comma, period and the other named keys", () => {
  assert.equal(press("ArrowUp", "ArrowUp", { ctrlKey: true }).shortcut, "Ctrl+Up");
  assert.equal(press("ArrowDown", "ArrowDown", { altKey: true }).shortcut, "Alt+Down");
  assert.equal(press("ArrowLeft", "ArrowLeft", { altKey: true }).shortcut, "Alt+Left");
  assert.equal(press("ArrowRight", "ArrowRight", { altKey: true }).shortcut, "Alt+Right");
  assert.equal(press(",", "Comma", { ctrlKey: true }).shortcut, "Ctrl+Comma");
  assert.equal(press(".", "Period", { ctrlKey: true, shiftKey: true }).shortcut, "Ctrl+Shift+Period");
  for (const [key, code, name] of [
    ["Home", "Home", "Home"],
    ["End", "End", "End"],
    ["PageUp", "PageUp", "PageUp"],
    ["PageDown", "PageDown", "PageDown"],
    [" ", "Space", "Space"],
    ["Insert", "Insert", "Insert"],
    ["Delete", "Delete", "Delete"],
  ]) {
    assert.equal(press(key, code, { altKey: true }).shortcut, `Alt+${name}`);
  }
});

test("a key that can't be a shortcut is rejected", () => {
  assert.deepEqual(press("Enter", "Enter", { ctrlKey: true }), { status: "invalid", message: UNSUPPORTED_KEY });
  assert.deepEqual(press("Tab", "Tab", { altKey: true }), { status: "invalid", message: UNSUPPORTED_KEY });
});

test("without a code, the key's own text is used", () => {
  assert.equal(shortcutFromEvent({ key: "w", altKey: true }).shortcut, "Alt+W");
  assert.equal(shortcutFromEvent({ key: ",", ctrlKey: true }).shortcut, "Ctrl+Comma");
});

test("on a Mac, Command is Ctrl and the Control key is MacCtrl", () => {
  assert.equal(press("k", "KeyK", { metaKey: true }, { mac: true }).shortcut, "Ctrl+K");
  assert.equal(press("k", "KeyK", { ctrlKey: true }, { mac: true }).shortcut, "MacCtrl+K");
  assert.equal(press("k", "KeyK", { metaKey: true, shiftKey: true }, { mac: true }).shortcut, "Ctrl+Shift+K");
});

test("the Windows key alone doesn't make a shortcut elsewhere", () => {
  assert.equal(press("k", "KeyK", { metaKey: true }).status, "invalid");
});

test("shortcutSentence: every case", () => {
  assert.equal(shortcutSentence({ code: "recorded", count: 4 }), "Recorded episode 4.");
  assert.equal(shortcutSentence({ code: "recorded", count: 12, completed: true }), "Recorded episode 12. Completed.");
  assert.equal(shortcutSentence({ code: "signed-out" }), "You're not signed in.");
  assert.equal(shortcutSentence({ code: "untracked" }), "This page isn't one NextEp tracks.");
  assert.equal(shortcutSentence({ code: "no-episode" }), "No episode number was found on this page.");
  assert.equal(shortcutSentence({ code: "needs-confirm" }), "Pick the right anime first.");
  assert.equal(shortcutSentence({ code: "not-ahead", episode: 5 }), "Your list is already at episode 5 or further.");
  assert.equal(
    shortcutSentence({ code: "on-hold" }),
    "This anime is on hold or dropped. Pick it back up in the popup first.",
  );
  assert.equal(
    shortcutSentence({ code: "exceeds-total", episode: 14, total: 12 }),
    "Episode 14 is higher than this anime's 12 episodes.",
  );
  assert.equal(
    shortcutSentence({ code: "exceeds-total", episode: 14, total: 0 }),
    "Episode 14 is higher than this anime's total.",
  );
  assert.equal(shortcutSentence({ code: "failed", message: "boom" }), "Something went wrong: boom");
  assert.equal(shortcutSentence({ code: "failed" }), "Something went wrong.");
  assert.equal(shortcutSentence(undefined), "Something went wrong.");
});

test("recordedSentence", () => {
  assert.equal(recordedSentence(3, false), "Recorded episode 3.");
  assert.equal(recordedSentence(3, true), "Recorded episode 3. Completed.");
});
