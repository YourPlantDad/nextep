import { REPO_URL, DEMO_URL } from "../lib/config.js";

const $ = (id) => document.getElementById(id);
const send = (message) => browser.runtime.sendMessage(message);

let signedIn = false;
let userName = null;

function showError(text) {
  $("error").textContent = text;
  $("error").hidden = !text;
}

function paintAuth() {
  $("auth").textContent = signedIn ? "Sign out" : "Sign in";
  $("status").textContent = !signedIn
    ? "Not signed in."
    : userName
      ? `Signed in as ${userName}.`
      : "Signed in to MyAnimeList.";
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

$("auth").addEventListener("click", async (e) => {
  const button = e.target;
  button.disabled = true;
  showError("");
  try {
    const res = signedIn ? await send({ type: "signOut" }) : await send({ type: "signIn" });
    if (!res.ok) showError(res.error);
    await refreshStatus();
  } catch (err) {
    showError(err.message ?? String(err));
  } finally {
    button.disabled = false;
  }
});

$("privacy").href = `${REPO_URL}/blob/main/PRIVACY.md`;
$("demo").href = DEMO_URL;
$("demo").textContent = DEMO_URL;

await refreshStatus();
