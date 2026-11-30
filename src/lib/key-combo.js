export const NEEDS_MODIFIER = "Use Ctrl or Alt together with a key, or a function key.";
export const UNSUPPORTED_KEY = "That key can't be used. Try a letter, a digit or a function key.";

// Keys that are named by their code, so the layout of the keyboard doesn't matter.
const NAMED = {
  Comma: "Comma",
  Period: "Period",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Space: "Space",
  Insert: "Insert",
  Delete: "Delete",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

const MODIFIER_KEYS = new Set(["Control", "Alt", "AltGraph", "Shift", "Meta", "OS"]);

// The name Firefox uses for the key, or null when it can't be used in a shortcut.
function keyName({ key, code }) {
  const c = String(code ?? "");
  if (/^Key[A-Z]$/.test(c)) return c.slice(3);
  if (/^Digit[0-9]$/.test(c)) return c.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(c)) return c;
  if (NAMED[c]) return NAMED[c];
  // No usable code, so go by what the key says.
  const k = String(key ?? "");
  if (/^[a-z]$/i.test(k)) return k.toUpperCase();
  if (/^[0-9]$/.test(k)) return k;
  if (/^F([1-9]|1[0-2])$/.test(k)) return k;
  if (k === " ") return "Space";
  if (k === ",") return "Comma";
  if (k === ".") return "Period";
  return NAMED[`Arrow${k.replace(/^Arrow/, "")}`] ?? NAMED[k] ?? null;
}

// Turns a key press into a shortcut string for browser.commands.
// Returns {status: "ok", shortcut}, {status: "wait"} for a modifier on its own, {status: "cancel"}
// for Escape, or {status: "invalid", message} when this press can't be a shortcut.
// mac says the keyboard is a Mac's, where Control is "MacCtrl" and Command is "Ctrl".
export function shortcutFromEvent(e, { mac = false } = {}) {
  if (e.key === "Escape") return { status: "cancel" };
  if (MODIFIER_KEYS.has(e.key)) return { status: "wait" };
  const name = keyName(e);
  if (!name) return { status: "invalid", message: UNSUPPORTED_KEY };
  const functionKey = /^F\d+$/.test(name);
  const parts = [];
  // Firefox reads "Ctrl" as Command on a Mac, and "MacCtrl" is the Control key there.
  if (mac) {
    if (e.metaKey) parts.push("Ctrl");
    if (e.ctrlKey) parts.push("MacCtrl");
  } else if (e.ctrlKey) {
    parts.push("Ctrl");
  }
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  const hasMain = e.ctrlKey || e.altKey || (mac && e.metaKey);
  if (!hasMain && !functionKey) return { status: "invalid", message: NEEDS_MODIFIER };
  return { status: "ok", shortcut: [...parts, name].join("+") };
}
