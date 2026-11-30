import { REPO_URL } from "../lib/config.js";
import { shortcutFromEvent } from "../lib/key-combo.js";

const $ = (id) => document.getElementById(id);
const send = (message) => browser.runtime.sendMessage(message);

let signedIn = false;
let userName = null;

const CHANGED_ELSEWHERE = "Settings were changed somewhere else. Reload this page before saving.";

// Edits in the form that are not saved yet.
let dirty = false;
// Why Save is off, or "" when it is on. Saving then could overwrite settings with a stale or empty form.
let blockReason = "";
// The settings as last loaded or saved, to tell this page's own saves from changes made elsewhere.
let baseline = "";
let saving = false;

function markDirty() {
  dirty = true;
}

function block(reason) {
  blockReason = reason;
  $("save").disabled = true;
  showError(reason);
}

function showError(text) {
  $("error").textContent = text;
  $("error").hidden = !text;
}

function input(placeholder, value) {
  return Object.assign(document.createElement("input"), {
    type: "text",
    placeholder,
    value: value ?? "",
    spellcheck: false,
  });
}

function field(text, control) {
  const label = document.createElement("label");
  label.append(text, control);
  return label;
}

const SOURCES = [
  ["url", "address"],
  ["title", "tab title"],
  ["none", "nowhere (manual)"],
];

function templateRow(rule) {
  const host = input("website, e.g. example.tv", rule.host);
  const url = input("/watch/{show}/ep-{episode}", rule.url);
  const title = input("{show} Episode {episode}{anything}", rule.title);
  const from = document.createElement("select");
  for (const [value, text] of SOURCES) from.append(new Option(text, value));
  from.value = rule.episodeFrom ?? "url";
  const row = document.createElement("div");
  row.className = "fields";
  row.append(
    field("Website", host),
    field("Address template", url),
    field("Tab title template (optional)", title),
    field("Episode number from", from),
  );
  row.host = host;
  row.collect = () => ({
    host: host.value,
    url: url.value,
    title: title.value,
    episodeFrom: from.value,
  });
  return row;
}

// One collapsible entry. The summary shows the website and follows the field as you type.
function siteRow(rule, { open = false } = {}) {
  const fields = templateRow(rule);
  const entry = document.createElement("details");
  entry.className = "site";
  entry.open = open;
  const summary = document.createElement("summary");
  const showName = () => {
    summary.textContent = fields.host.value.trim() || "New website";
  };
  showName();
  fields.host.addEventListener("input", showName);
  fields.append(
    Object.assign(document.createElement("button"), {
      type: "button",
      textContent: "Remove",
      onclick: () => {
        entry.remove();
        markDirty();
      },
    }),
  );
  entry.append(summary, fields);
  entry.collect = fields.collect;
  return entry;
}

// Opens only the entry that failed validation, scrolls to it and focuses the wrong field.
// The index is the entry's position in the list that was sent. Other entries are left as they are.
function openForError(index, field) {
  const entry = Number.isInteger(index) ? $("sites").children[index] : null;
  if (!entry) return;
  entry.open = true;
  entry.scrollIntoView({ block: "center" });
  const target = field === "host" ? entry.querySelector("input") : entry.querySelector("input, select");
  target?.focus();
}

function collect() {
  return {
    openOnRecord: $("openOnRecord").checked,
    sites: [...$("sites").children].map((row) => row.collect()),
  };
}

function paintAuth() {
  $("auth").textContent = signedIn ? "Sign out" : "Sign in";
  $("status").textContent = !signedIn
    ? "Not signed in."
    : userName
      ? `Signed in as ${userName}.`
      : "Signed in to MyAnimeList.";
}

async function run(button, fn) {
  button.disabled = true;
  showError("");
  $("message").textContent = "";
  try {
    const res = await fn();
    if (!res.ok) {
      showError(res.error);
      openForError(res.index, res.field);
    }
    return res;
  } catch (e) {
    showError(e.message ?? String(e));
    return { ok: false };
  } finally {
    button.disabled = button === $("save") && Boolean(blockReason);
  }
}

async function refreshStatus() {
  let state;
  try {
    state = await send({ type: "getAccount" });
  } catch {
    state = { ok: false };
  }
  signedIn = Boolean(state.ok && state.signedIn);
  userName = signedIn ? (state.name ?? null) : null;
  paintAuth();
}

// Fills the form from storage. Returns false, with Save off, when that fails.
async function loadForm() {
  let res;
  try {
    res = await send({ type: "getSettings" });
  } catch (e) {
    res = { ok: false, error: e?.message ?? String(e) };
  }
  if (!res?.ok) {
    block(res?.error || "The settings couldn't be loaded. Reload this page.");
    return false;
  }
  const { settings } = res;
  $("openOnRecord").checked = settings.openOnRecord !== false;
  $("sites").replaceChildren(...settings.sites.map((rule) => siteRow(rule)));
  baseline = JSON.stringify(settings);
  dirty = false;
  blockReason = "";
  $("save").disabled = false;
  showError("");
  return true;
}

async function save() {
  if (blockReason) return { ok: false, error: blockReason };
  saving = true;
  try {
    const res = await send({ type: "saveSettings", settings: collect() });
    if (res.ok) {
      // Shows the saved values, and makes them the baseline for changes made elsewhere.
      await loadForm();
      $("message").textContent = "Saved.";
    }
    return res;
  } finally {
    saving = false;
  }
}

// Another page (the popup, say) changed the settings while this one is open.
async function onSettingsChanged() {
  const res = await send({ type: "getSettings" });
  if (!res.ok || JSON.stringify(res.settings) === baseline) return;
  if (dirty) block(CHANGED_ELSEWHERE);
  else await loadForm();
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings || saving) return;
  onSettingsChanged().catch(() => {});
});

$("save").addEventListener("click", (e) => run(e.target, save));

document.addEventListener("input", markDirty);
document.addEventListener("change", markDirty);

$("addSite").addEventListener("click", () => {
  const entry = siteRow({ host: "", url: "", title: "", episodeFrom: "url" }, { open: true });
  $("sites").append(entry);
  markDirty();
  entry.querySelector("input").focus();
});

$("auth").addEventListener("click", (e) =>
  run(e.target, async () => {
    if (signedIn) {
      await send({ type: "signOut" });
    } else {
      const res = await send({ type: "signIn" });
      if (!res.ok) return res;
    }
    await refreshStatus();
    return { ok: true };
  }),
);

$("privacy").href = `${REPO_URL}/blob/main/PRIVACY.md`;
$("report").href = `${REPO_URL}/issues/new/choose`;

// The shortcut belongs to Firefox, not to NextEp's settings. Nothing here touches the form,
// its dirty state or the Save button.
const SHORTCUT_NAME = "mark-watched";
const DEFAULT_SHORTCUT = "Alt+Shift+W";
const isMac = /Mac/i.test(navigator.platform);
let capturing = false;

// Shows the key Firefox has for the command now, and an optional message next to the buttons.
async function paintShortcut(message = "") {
  let key = DEFAULT_SHORTCUT;
  try {
    const commands = await browser.commands.getAll();
    const found = commands.find((c) => c.name === SHORTCUT_NAME);
    if (found) key = found.shortcut || "";
  } catch {
    // The default is the best guess.
  }
  $("shortcutKey").textContent = key || "Not set";
  $("shortcutMessage").textContent = message;
}

function stopCapture() {
  capturing = false;
  document.removeEventListener("keydown", onShortcutKey, true);
  $("shortcutChange").disabled = false;
  $("shortcutReset").disabled = false;
}

async function onShortcutKey(e) {
  e.preventDefault();
  e.stopPropagation();
  const found = shortcutFromEvent(e, { mac: isMac });
  if (found.status === "wait") return;
  if (found.status === "invalid") {
    $("shortcutMessage").textContent = found.message;
    return;
  }
  stopCapture();
  if (found.status === "cancel") {
    await paintShortcut();
    return;
  }
  try {
    await browser.commands.update({ name: SHORTCUT_NAME, shortcut: found.shortcut });
    await paintShortcut("Saved.");
  } catch (err) {
    await paintShortcut(`Firefox didn't accept that shortcut. ${err?.message ?? String(err)}`);
  }
}

$("shortcutChange").addEventListener("click", () => {
  if (capturing) return;
  capturing = true;
  $("shortcutChange").disabled = true;
  $("shortcutReset").disabled = true;
  $("shortcutMessage").textContent = "Press the new shortcut. Esc cancels.";
  document.addEventListener("keydown", onShortcutKey, true);
});

$("shortcutReset").addEventListener("click", async () => {
  try {
    await browser.commands.reset(SHORTCUT_NAME);
    await paintShortcut("Saved.");
  } catch (err) {
    await paintShortcut(`Firefox didn't accept that. ${err?.message ?? String(err)}`);
  }
});

await loadForm();
await refreshStatus();
await paintShortcut();
