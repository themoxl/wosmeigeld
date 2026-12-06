// Sidebar panel of the wosmeigeld integration: the whole Finanzplaner web app in a frame, logged in
// through a one-time link. The access token stays in Home Assistant; the browser only ever sees a
// single-use login address. Plain custom element without a build step (Home Assistant loads it as a
// module).
//
// Every one-time link starts a new session in Supabase Auth, while the web app keeps its session in
// its own storage anyway. So a fresh link is only requested when this browser has not fetched one
// for a while (or on "Log in again"); otherwise the frame simply opens the app.

const RELOGIN_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const STORAGE_PREFIX = "wosmeigeld-panel:last-login:";

const TEXT = {
  de: {
    title: "Finanzplaner",
    failed: "Automatische Anmeldung nicht möglich – bitte normal anmelden.",
    retry: "Erneut versuchen",
    relogin: "Neu anmelden",
    reloginHint: "Mit einem neuen Einmal-Link anmelden",
  },
  en: {
    title: "Finanzplaner",
    failed: "Automatic login failed – please log in normally.",
    retry: "Try again",
    relogin: "Log in again",
    reloginHint: "Log in with a new one-time link",
  },
};

const STYLE = `
  /* A fixed viewport height: the panel's parents don't give it a definite height, and without one the
     frame falls back to the browser default of 150 px. */
  :host {
    display: flex;
    flex-direction: column;
    height: 100vh;
    height: 100dvh;
    overflow: hidden;
    background: var(--primary-background-color);
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    height: calc(var(--header-height, 56px) + var(--safe-area-inset-top, 0px));
    padding: var(--safe-area-inset-top, 0px) 12px 0;
    background: var(--app-header-background-color);
    color: var(--app-header-text-color, white);
    border-bottom: var(--app-header-border-bottom, none);
    font-size: 20px;
    flex: none;
  }
  .title {
    flex: 1;
    margin-inline-start: 12px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .notice {
    padding: 8px 16px;
    background: var(--warning-color, #ffa600);
    color: var(--text-primary-color, white);
    font-size: 14px;
    display: flex;
    gap: 12px;
    align-items: center;
    flex-wrap: wrap;
  }
  .notice[hidden] { display: none; }
  button {
    font: inherit;
    font-size: 14px;
    color: inherit;
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 4px;
    padding: 2px 10px;
    cursor: pointer;
    white-space: nowrap;
  }
  button:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .toolbar button {
    padding: 4px 12px;
    flex: none;
  }
  iframe {
    flex: 1 1 auto;
    min-height: 0;
    width: 100%;
    border: 0;
    display: block;
    background: var(--primary-background-color);
  }
`;

function readTimestamp(key) {
  try {
    const value = Number(window.localStorage.getItem(key));
    return Number.isFinite(value) ? value : 0;
  } catch (_err) {
    return 0;
  }
}

function writeTimestamp(key, value) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch (_err) {
    // Storage blocked or full: then every opening simply uses a fresh link.
  }
}

class WosmeigeldPanel extends HTMLElement {
  constructor() {
    super();
    this._started = false;
    this._busy = false;
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>${STYLE}</style>
      <div class="toolbar">
        <span class="menu"></span><div class="title"></div>
        <button type="button" class="relogin"></button>
      </div>
      <div class="notice" hidden><span class="message"></span><button type="button" class="retry"></button></div>
      <iframe allow="fullscreen; clipboard-write" referrerpolicy="no-referrer"></iframe>`;
    this._frame = root.querySelector("iframe");
    this._notice = root.querySelector(".notice");
    this._relogin = root.querySelector(".relogin");
    this._relogin.addEventListener("click", () => this._open(true));
    this._notice.querySelector(".retry").addEventListener("click", () => this._open(true));
    // Home Assistant's own menu button (opens the sidebar on phones); simply absent if unavailable.
    this._menu = document.createElement("ha-menu-button");
    root.querySelector(".menu").append(this._menu);
  }

  set hass(hass) {
    this._hass = hass;
    this._menu.hass = hass;
    this._texts();
    this._start();
  }

  set narrow(narrow) {
    this._menu.narrow = narrow;
  }

  set panel(panel) {
    this._panel = panel;
    this._start();
  }

  _t() {
    const language = (this._hass && this._hass.language) || "en";
    return TEXT[language.startsWith("de") ? "de" : "en"];
  }

  _texts() {
    const t = this._t();
    this.shadowRoot.querySelector(".title").textContent =
      (this._panel && this._panel.title) || t.title;
    this._notice.querySelector(".message").textContent = t.failed;
    this._notice.querySelector(".retry").textContent = t.retry;
    this._relogin.textContent = t.relogin;
    this._relogin.title = t.reloginHint;
  }

  _start() {
    if (this._started || !this._hass || !this._panel) return;
    this._started = true;
    this._texts();
    this._open(false);
  }

  async _open(force) {
    if (this._busy) return;
    const config = (this._panel && this._panel.config) || {};
    const appUrl = config.url ? `${config.url}/` : "";
    const key = `${STORAGE_PREFIX}${config.entry_id}`;
    this._notice.hidden = true;
    // Logged in from this browser recently: the web app still has its own session.
    if (!force && appUrl && Date.now() - readTimestamp(key) < RELOGIN_AFTER_MS) {
      this._frame.src = appUrl;
      return;
    }
    this._busy = true;
    this._relogin.disabled = true;
    try {
      const result = await this._hass.callWS({
        type: "wosmeigeld/login_url",
        entry_id: config.entry_id,
      });
      writeTimestamp(key, Date.now());
      this._frame.src = result.url;
    } catch (_err) {
      // Fall back to the normal login page of the app.
      this._notice.hidden = false;
      if (appUrl) this._frame.src = appUrl;
    } finally {
      this._busy = false;
      this._relogin.disabled = false;
    }
  }
}

if (!customElements.get("wosmeigeld-panel")) {
  customElements.define("wosmeigeld-panel", WosmeigeldPanel);
}
