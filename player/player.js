"use strict";

// Player de la vitrine.
// Adresse : /?screen=NOM_DE_L_ECRAN  (sans paramètre : l'écran par défaut)
// Récupère la liste des contenus auprès du serveur, les diffuse dans un ordre aléatoire pondéré
// (les biens importants reviennent plus souvent), intercale la vue météo, et réagit aux messages urgents.

const params = new URLSearchParams(location.search);
const SLUG = params.get("screen") || "default";
const PREVIEW = params.get("preview") === "1";
const ONLY = params.get("item");   // aperçu d'un seul bien (réservé aux utilisateurs connectés)
const API = "/api/player/" + encodeURIComponent(SLUG) + "/playlist" +
  (ONLY ? "?only=" + encodeURIComponent(ONLY) : (PREVIEW ? "?preview=1" : ""));
const CACHE_KEY = "vitrine-playlist-" + SLUG;

const POLL_MS = 30 * 1000;            // vérification de la liste auprès du serveur
const WEATHER_MS = 15 * 60 * 1000;    // rafraîchissement de la météo
const WEATHER_MAX_AGE_MS = 3 * 3600 * 1000;
const VIDEO_TIMEOUT_MS = 10 * 60 * 1000;
const LOAD_TIMEOUT_MS = 30 * 1000;
const RELOAD_AFTER_MS = 2 * 3600 * 1000;   // rechargement préventif de la page toutes les 2 heures
const pageStartedAt = Date.now();

const layers = [document.getElementById("layerA"), document.getElementById("layerB")];
const emptyEl = document.getElementById("empty");
const widgetEl = document.getElementById("widget");
const clockEl = document.getElementById("clock");
const dateEl = document.getElementById("date");
const tickerEl = document.getElementById("ticker");
const tickerText = document.getElementById("tickerText");
const overrideEl = document.getElementById("override");
const overrideText = document.getElementById("overrideText");
const closedEl = document.getElementById("closed");

let cfg = { screen: {}, site: {} };   // réglages de l'écran et du site (toujours les plus récents)
let units = null;                     // contenus en cours de diffusion
let unitsSig = "";
let pendingUnits = null;              // nouvelle liste, adoptée à la fin du paquet en cours
let deck = [];
let deckPos = 0;
let lastUnitId = null;
let queue = [];                       // diapositives restantes du contenu en cours
let sinceWeather = 0;
let timer = null;
let override = null;
let paused = false;
let closed = false;                   // hors des heures d'ouverture de l'écran : écran noir
let weather = null;
let clockOffset = 0;                  // décalage entre l'heure du serveur et celle de l'appareil
let front = 0;
let started = false;
let appVersion = null;

// ---------------------------------------------------------------- utilitaires
function mk(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

function serverNow() {
  return new Date(Date.now() + clockOffset);
}

function fmtTime(d) {
  const opts = { hour: "2-digit", minute: "2-digit", timeZone: cfg.site.timezone || undefined };
  try { return d.toLocaleTimeString("fr-FR", opts); } catch (_) { delete opts.timeZone; return d.toLocaleTimeString("fr-FR", opts); }
}

function fmtDate(d) {
  const opts = { weekday: "long", day: "numeric", month: "long", timeZone: cfg.site.timezone || undefined };
  try { return d.toLocaleDateString("fr-FR", opts); } catch (_) { delete opts.timeZone; return d.toLocaleDateString("fr-FR", opts); }
}

function toMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// minutes écoulées depuis minuit, à l'heure du site (le serveur fait foi, pas l'horloge de l'appareil)
function localMinutes() {
  const now = serverNow();
  try {
    const parts = new Intl.DateTimeFormat("fr-FR", {
      hour: "numeric", minute: "numeric", hourCycle: "h23", timeZone: cfg.site.timezone || undefined,
    }).formatToParts(now);
    const get = (t) => Number((parts.find((p) => p.type === t) || {}).value);
    return get("hour") * 60 + get("minute");
  } catch (_) {
    return now.getHours() * 60 + now.getMinutes();
  }
}

function outsideHours() {
  const s = cfg.screen || {};
  if (!s.hours_enabled) return false;
  if (typeof s.is_open === "boolean") return !s.is_open;   // décidé par le serveur, à l'heure du site
  const start = toMinutes(s.open_time);
  const end = toMinutes(s.close_time);
  if (start === null || end === null || start === end) return false;
  const now = localMinutes();
  const open = start < end ? (now >= start && now < end) : (now >= start || now < end);  // plage qui passe minuit
  return !open;
}

function updateClosed() {
  const now = outsideHours();
  if (now === closed) return;
  closed = now;
  closedEl.hidden = !closed;
  if (closed) {
    clearTimeout(timer);
    timer = null;
    document.querySelectorAll("video").forEach((v) => { try { v.pause(); } catch (_) { /* ignoré */ } });
  } else if (started) {
    kick();
  }
}

// Rotation de secours : si l'écran affiche en paysage alors qu'il est réglé en portrait (ou l'inverse),
// la vitrine fait pivoter elle-même tout l'affichage. Certains lecteurs (Magic Player) perdent leur
// propre réglage de rotation quand ils sont relancés.
let turned = 0;
function viewW() { return turned ? window.innerHeight : window.innerWidth; }
function viewH() { return turned ? window.innerWidth : window.innerHeight; }
function applyTurn() {
  const s = cfg.screen || {};
  let t = 0;
  if (!PREVIEW && !ONLY && s.orientation) {
    const wantPortrait = s.orientation !== "landscape";
    const isPortrait = window.innerHeight >= window.innerWidth;
    if (wantPortrait !== isPortrait) t = Number(s.turn) === 270 ? 270 : 90;
  }
  if (t === turned) return;
  turned = t;
  document.documentElement.classList.toggle("turn-90", t === 90);
  document.documentElement.classList.toggle("turn-270", t === 270);
  setUnit();
}
window.addEventListener("resize", applyTurn);

function setUnit() {
  const u = Math.min(viewW() / 100, (viewH() * 0.5625) / 100);
  document.documentElement.style.setProperty("--u", u + "px");
}
window.addEventListener("resize", setUnit);
setUnit();

async function fetchJSON(url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(url + " : " + res.status);
  return res.json();
}

// ---------------------------------------------------------------- liste des contenus
// diagnostic envoyé au serveur : durée de diffusion sans interruption (survit aux rechargements de la page,
// disparaît si l'application est fermée) et mémoire utilisée par la page
function diagnostics() {
  if (PREVIEW || ONLY) return "";
  let start = Date.now();
  try {
    const saved = Number(sessionStorage.getItem("vitrine-run-start"));
    if (saved) start = saved; else sessionStorage.setItem("vitrine-run-start", String(start));
  } catch (_) { /* ignoré */ }
  let out = "run=" + Math.round((Date.now() - start) / 1000);
  if (PAGE_VERSION) out += "&pv=" + encodeURIComponent(PAGE_VERSION);
  try { if (performance.memory) out += "&mem=" + Math.round(performance.memory.usedJSHeapSize / 1048576); } catch (_) { /* ignoré */ }
  return out;
}

// la page signale quand elle est masquée (touche du clavier, autre application) : on distingue ainsi une
// application « poussée au second plan » d'une application fermée sans prévenir
let reloading = false;   // rechargement voulu (mise à jour, préventif) : ce n'est pas un masquage

// version de la page réellement chargée (inscrite par le serveur), envoyée avec le diagnostic
const PAGE_VERSION = (document.querySelector('meta[name="vitrine-version"]') || {}).content || "";

// Rechargement par une adresse nouvelle (paramètre « v ») : certains navigateurs intégrés d'écrans Android
// resservent sinon la page et ses fichiers depuis leur cache, sans jamais prendre la nouvelle version.
function reloadPage(version) {
  reloading = true;
  try {
    const url = new URL(location.href);
    url.searchParams.set("v", version || String(Date.now()));
    location.replace(url.toString());
  } catch (_) {
    location.reload();
  }
}

function reportEvent(ev) {
  if (PREVIEW || ONLY || reloading) return;
  const url = "/api/player/" + encodeURIComponent(SLUG) + "/event?ev=" + ev;
  try { fetch(url, { method: "POST", keepalive: true }).catch(() => {}); } catch (_) { /* ignoré */ }
}
document.addEventListener("visibilitychange", () => reportEvent(document.hidden ? "hidden" : "visible"));
window.addEventListener("pagehide", () => reportEvent("hidden"));

async function pollPlaylist() {
  let data = null;
  try {
    const extra = diagnostics();
    data = await fetchJSON(extra ? API + (API.indexOf("?") === -1 ? "?" : "&") + extra : API);
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch (_) { /* ignoré */ }
  } catch (err) {
    console.warn("serveur injoignable :", err);
    if (!started) {
      try { data = JSON.parse(localStorage.getItem(CACHE_KEY) || "null"); } catch (_) { data = null; }
    }
  }
  if (data) applyPlaylist(data);
}

function applyPlaylist(data) {
  // après une mise à jour du serveur, la page se recharge toute seule pour prendre la nouvelle version
  if (data.app_version) {
    if (appVersion && appVersion !== data.app_version) { reloadPage(data.app_version); return; }
    appVersion = data.app_version;
  }
  if (data.server_time) clockOffset = data.server_time - Date.now();
  cfg = { screen: data.screen || {}, site: data.site || {} };
  applyTurn();
  updateClosed();
  widgetEl.hidden = !cfg.screen.corner_clock;
  renderTicker(cfg.screen.ticker || []);

  const sig = JSON.stringify(data.items);
  if (units === null) {
    units = data.items;
    unitsSig = sig;
  } else if (sig !== unitsSig) {
    pendingUnits = data.items;          // adoptée à la fin du paquet pour ne pas couper une série
    unitsSig = sig;
    if (!units.length) adoptPending();   // rien à l'écran : on peut tout de suite
  }

  const newOverride = data.override ? data.override.text : null;
  const oldOverride = override;
  override = newOverride;
  paused = !!data.paused;
  if (override !== oldOverride) {
    renderOverride();
    if (!override) kick();
  }
  if (!started) {
    started = true;
    kick();
  } else if (!timer && !override && !closed) {
    kick();
  }
  setUnit();
}

function adoptPending() {
  if (pendingUnits) {
    units = pendingUnits;
    pendingUnits = null;
    deck = [];
    deckPos = 0;
  }
}

function renderOverride() {
  if (override) {
    overrideText.textContent = override;
    overrideEl.hidden = false;
    clearTimeout(timer);
    timer = null;
  } else {
    overrideEl.hidden = true;
  }
}

function renderTicker(messages) {
  document.body.classList.toggle("has-ticker", messages.length > 0);
  if (!messages.length) {
    tickerEl.hidden = true;
    return;
  }
  const text = messages.join("   •   ");
  if (tickerText.textContent === text && !tickerEl.hidden) return;
  tickerText.textContent = text;
  tickerEl.hidden = false;
  const width = tickerText.scrollWidth + viewW();
  tickerText.style.animationDuration = Math.max(15, width / (viewW() / 9)) + "s";
}

// ---------------------------------------------------------------- ordre de diffusion
// Chaque contenu apparaît autant de fois que son importance (1 à 5) dans un « paquet »,
// réparti régulièrement au hasard ; deux fois de suite le même contenu est évité.
function buildDeck(list, mode, avoidFirstId) {
  if (!list.length) return [];
  const entries = [];
  list.forEach((u, index) => {
    const w = Math.max(1, Math.min(10, u.weight || 1));
    for (let k = 0; k < w; k++) {
      const jitter = mode === "random" ? Math.random() : 0.5;
      entries.push({ u, index, pos: (k + jitter) / w });
    }
  });
  entries.sort((a, b) => (a.pos - b.pos) || (a.index - b.index));
  const out = entries.map((e) => e.u);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 1; i < out.length; i++) {
      if (out[i].id !== out[i - 1].id) continue;
      for (let j = i + 1; j < out.length; j++) {
        if (out[j].id !== out[i - 1].id && (j + 1 >= out.length || out[j + 1].id !== out[i].id)) {
          const tmp = out[i]; out[i] = out[j]; out[j] = tmp;
          break;
        }
      }
    }
  }
  if (out.length > 1 && out[0].id === avoidFirstId) {
    for (let j = 1; j < out.length; j++) {
      if (out[j].id !== avoidFirstId) { const tmp = out[0]; out[0] = out[j]; out[j] = tmp; break; }
    }
  }
  return out;
}

function nextUnit() {
  if (deckPos >= deck.length) {
    adoptPending();
    deck = buildDeck(units || [], cfg.screen.order_mode || "random", lastUnitId);
    deckPos = 0;
    if (!deck.length) return null;
  }
  const unit = deck[deckPos++];
  lastUnitId = unit.id;
  return unit;
}

function takeSlide() {
  if (!queue.length) {
    const unit = nextUnit();
    if (!unit) return null;
    if (unit.view) queue = [{ unit, view: unit.view, idx: 0, total: 1 }];
    else queue = unit.slides.map((slide, idx) => ({ unit, slide, idx, total: unit.slides.length }));
  }
  return queue.shift();
}

// ---------------------------------------------------------------- affichage
function present(el) {
  const back = 1 - front;
  const old = layers[front];
  layers[back].replaceChildren(el);
  layers[back].classList.add("active");
  old.classList.remove("active");
  front = back;
  setTimeout(() => { if (!old.classList.contains("active")) old.replaceChildren(); }, 1500);
}

function addRibbon(root, unit) {
  if (!unit.badge) return;
  root.appendChild(mk("div", "ribbon ribbon-" + unit.badge, unit.badge_label));
}

// Quand l'affiche laisse une bande vide en haut (affiche A3 sur un écran 9:16), la pastille devient un
// bandeau horizontal dans cette bande au lieu de recouvrir le coin de l'affiche.
function placeRibbon(root, mediaW, mediaH) {
  const ribbon = root.querySelector(".ribbon");
  if (!ribbon || !mediaW || !mediaH || root.classList.contains("fit-cover")) return;
  const W = viewW(), H = viewH();
  const shownH = Math.min(H, W * mediaH / mediaW);
  const band = (H - shownH) / 2;
  if (band < H * 0.05) return;   // moins de 5 % de la hauteur : on garde la pastille en diagonale
  ribbon.classList.add("ribbon-band");
  ribbon.style.height = Math.floor(band) + "px";
  ribbon.style.fontSize = Math.round(Math.min(band * 0.42, W * 0.065)) + "px";
  const bottom = ribbon.cloneNode(true);   // même bandeau dans la bande vide du bas
  bottom.classList.add("ribbon-bottom");
  root.appendChild(bottom);
}

function waitFor(el, eventName) {
  return new Promise((resolve, reject) => {
    el.addEventListener(eventName, () => resolve(), { once: true });
    el.addEventListener("error", () => reject(new Error("chargement impossible")), { once: true });
    setTimeout(() => reject(new Error("délai dépassé")), LOAD_TIMEOUT_MS);
  });
}

async function buildSlide(entry) {
  const fit = cfg.screen.fit || "contain";
  if (entry.view) return { el: buildView(entry.view, entry.unit), video: null };
  const root = mk("div", "slide fit-" + fit);
  if (entry.slide.type === "video") {
    const v = document.createElement("video");
    v.className = "main";
    // attributs (et pas seulement propriétés) : Safari sur iPhone/iPad en a besoin pour une lecture automatique muette
    v.setAttribute("muted", "");
    v.setAttribute("playsinline", "");
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.src = entry.slide.src;
    root.appendChild(v);
    addRibbon(root, entry.unit);
    const ready = waitFor(v, "canplay");
    // Safari ne charge pas la vidéo tant qu'on ne demande pas la lecture : on la lance, puis on la remet au début
    const kick = v.play();
    if (kick && kick.catch) kick.catch(() => {});
    await ready;
    v.pause();
    try { v.currentTime = 0; } catch (_) { /* ignoré */ }
    placeRibbon(root, v.videoWidth, v.videoHeight);
    return { el: root, video: v };
  }
  if (fit === "blur") {
    const bg = mk("div", "bg");
    bg.style.backgroundImage = "url(\"" + entry.slide.src + "\")";
    root.appendChild(bg);
  }
  const img = new Image();
  img.className = "main";
  img.decoding = "async";
  img.src = entry.slide.src;
  root.appendChild(img);
  addRibbon(root, entry.unit);
  await waitFor(img, "load");
  placeRibbon(root, img.naturalWidth, img.naturalHeight);
  return { el: root, video: null };
}

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(showNext, ms);
}

function kick() {
  clearTimeout(timer);
  timer = null;
  if (override || closed) return;
  showNext();
}

let rendering = false;

async function showNext() {
  if (rendering) return;   // un affichage est déjà en cours de préparation
  rendering = true;
  try {
    await showNextInner();
  } catch (err) {
    // quoi qu'il arrive, l'écran ne doit jamais rester figé : on réessaie dans quelques secondes
    console.error("erreur d'affichage :", err);
    schedule(5000);
  } finally {
    rendering = false;
  }
}

async function showNextInner() {
  clearTimeout(timer);
  timer = null;
  // rechargement préventif entre deux diapositives : libère la mémoire des navigateurs intégrés aux petits boîtiers,
  // qui finissent sinon par fermer l'application après quelques heures
  if (!PREVIEW && !ONLY && Date.now() - pageStartedAt > RELOAD_AFTER_MS) { reloadPage(); return; }
  if (override || closed) return;
  if (paused) { schedule(3000); return; }

  const every = Number(cfg.screen.weather_every) || 0;
  if (!queue.length && every > 0 && sinceWeather >= every && weatherIsFresh()) {
    sinceWeather = 0;
    present(buildWeatherSlide(weather));
    emptyEl.hidden = true;
    schedule((Number(cfg.screen.weather_seconds) || 10) * 1000);
    return;
  }

  const entry = takeSlide();
  if (!entry) {
    emptyEl.hidden = false;
    schedule(5000);
    return;
  }
  emptyEl.hidden = true;

  let built;
  try {
    built = await buildSlide(entry);
  } catch (err) {
    console.warn(err.message, entry.slide ? entry.slide.src : "");
    schedule(1000);
    return;
  }
  if (override || closed) return;
  present(built.el);
  sinceWeather += 1;

  if (built.video) {
    built.video.play().catch((e) => console.warn("lecture vidéo refusée :", e));
    let finished = false;
    const done = () => { if (finished) return; finished = true; clearTimeout(timer); showNext(); };
    built.video.addEventListener("ended", done, { once: true });
    built.video.addEventListener("error", done, { once: true });
    timer = setTimeout(done, VIDEO_TIMEOUT_MS);
  } else {
    schedule((entry.unit.duration || 10) * 1000);
  }
}

// ---------------------------------------------------------------- vues (annonce, QR code, agence)
const RING = '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="38" fill="none"' +
  ' stroke="#E30613" stroke-width="15" stroke-dasharray="190 49" transform="rotate(-40 50 50)"/></svg>';

function ring(small) {
  const div = mk("div", "ring" + (small ? " small" : ""));
  div.innerHTML = RING;   // constante, sans donnée saisie
  return div;
}

function buildView(view, unit) {
  const d = view.data || {};
  const root = mk("div", "view-slide");
  if (view.type === "texte") {
    root.classList.add("theme-" + (d.theme || "creme"));
    root.append(ring(false), ring(true));
    if (d.heading) root.append(mk("div", "v-heading", d.heading));
    if (d.text) root.append(mk("div", "v-text", d.text));
  } else if (view.type === "qr") {
    root.append(ring(false));
    if (d.heading) root.append(mk("div", "v-heading", d.heading));
    const img = new Image();
    img.className = "v-qr";
    img.src = d.qr_src || "";
    root.append(img);
    if (d.caption) root.append(mk("div", "v-caption", d.caption));
  } else {
    root.append(ring(false), ring(true));
    root.append(mk("div", "v-heading", d.heading || "Notre agence"));
    if (d.name) root.append(mk("div", "v-name", d.name));
    if (d.address) root.append(mk("div", "v-line", d.address));
    if (d.phone) root.append(mk("div", "v-phone", d.phone));
    if (d.hours) root.append(mk("div", "v-line", d.hours));
    if (d.site) root.append(mk("div", "v-site", d.site));
  }
  const wrap = mk("div", "slide");
  wrap.appendChild(root);
  addRibbon(wrap, unit);
  return wrap;
}

// ---------------------------------------------------------------- météo
const WEATHER_CODES = [
  [[0], "☀️", "Ensoleillé"],
  [[1, 2], "🌤️", "Éclaircies"],
  [[3], "☁️", "Couvert"],
  [[45, 48], "🌫️", "Brouillard"],
  [[51, 53, 55, 56, 57], "🌦️", "Bruine"],
  [[61, 63, 65, 66, 67, 80, 81, 82], "🌧️", "Pluie"],
  [[71, 73, 75, 77, 85, 86], "❄️", "Neige"],
  [[95, 96, 99], "⛈️", "Orage"],
];

function describeWeather(code) {
  for (let i = 0; i < WEATHER_CODES.length; i++) {
    if (WEATHER_CODES[i][0].indexOf(code) !== -1) return { icon: WEATHER_CODES[i][1], label: WEATHER_CODES[i][2] };
  }
  return { icon: "🌡️", label: "" };
}

function weatherIsFresh() {
  return weather && Date.now() - weather.at < WEATHER_MAX_AGE_MS;
}

async function updateWeather() {
  if (cfg.site.latitude === undefined) { setTimeout(updateWeather, 5000); return; }
  const url = "https://api.open-meteo.com/v1/forecast" +
    "?latitude=" + cfg.site.latitude + "&longitude=" + cfg.site.longitude +
    "&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m" +
    "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max" +
    "&timezone=" + encodeURIComponent(cfg.site.timezone || "auto") + "&forecast_days=5";
  try {
    const data = await fetchJSON(url);
    const days = data.daily.time.map((day, i) => ({
      day,
      code: data.daily.weather_code[i],
      min: Math.round(data.daily.temperature_2m_min[i]),
      max: Math.round(data.daily.temperature_2m_max[i]),
      rain: data.daily.precipitation_probability_max ? data.daily.precipitation_probability_max[i] : null,
    }));
    weather = {
      temp: Math.round(data.current.temperature_2m),
      feels: Math.round(data.current.apparent_temperature),
      wind: Math.round(data.current.wind_speed_10m),
      code: data.current.weather_code,
      days,
      at: Date.now(),
    };
    try { localStorage.setItem("vitrine-weather", JSON.stringify(weather)); } catch (_) { /* ignoré */ }
  } catch (err) {
    console.warn("météo indisponible :", err);
    if (!weather) {
      try { weather = JSON.parse(localStorage.getItem("vitrine-weather") || "null"); } catch (_) { weather = null; }
    }
  }
}

function buildWeatherSlide(w) {
  const now = serverNow();
  const current = describeWeather(w.code);
  const root = mk("div", "weather-slide");

  const head = mk("div", "ws-head");
  head.append(mk("div", "ws-city", cfg.site.city || ""));
  head.append(mk("div", "ws-time", fmtTime(now)));
  head.append(mk("div", "ws-date", fmtDate(now)));
  root.append(head);

  const main = mk("div", "ws-main");
  main.append(mk("div", "ws-icon", current.icon));
  main.append(mk("div", "ws-temp", w.temp + "°"));
  main.append(mk("div", "ws-label", current.label));
  const today = w.days[0];
  const details = ["Ressenti " + w.feels + "°", "Vent " + w.wind + " km/h"];
  if (today && today.rain !== null) details.push("Pluie " + today.rain + " %");
  main.append(mk("div", "ws-details", details.join("  ·  ")));
  if (today) main.append(mk("div", "ws-range", "Min " + today.min + "°   Max " + today.max + "°"));
  root.append(main);

  const forecast = mk("div", "ws-forecast");
  w.days.slice(1, 5).forEach((d) => {
    const cell = mk("div", "ws-day");
    let name = "";
    try { name = new Date(d.day + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "short" }); } catch (_) { name = d.day; }
    cell.append(mk("div", "ws-day-name", name));
    cell.append(mk("div", "ws-day-icon", describeWeather(d.code).icon));
    cell.append(mk("div", "ws-day-max", d.max + "°"));
    cell.append(mk("div", "ws-day-min", d.min + "°"));
    forecast.append(cell);
  });
  root.append(forecast);
  return root;
}

// ---------------------------------------------------------------- horloge en coin
function tickClock() {
  const now = serverNow();
  clockEl.textContent = fmtTime(now);
  dateEl.textContent = fmtDate(now);
  const live = document.querySelector(".ws-time");
  if (live) live.textContent = fmtTime(now);
}

function nudgeWidget() {
  const dx = Math.round((Math.random() - 0.5) * 24);
  const dy = Math.round((Math.random() - 0.5) * 24);
  widgetEl.style.transform = "translate(" + dx + "px, " + dy + "px)";
}

// ---------------------------------------------------------------- démarrage
async function start() {
  setInterval(tickClock, 1000);
  setInterval(nudgeWidget, 60 * 1000);
  setInterval(updateClosed, 15 * 1000);
  await pollPlaylist();
  if (!started) {
    emptyEl.hidden = false;
    // le serveur peut démarrer un peu après le navigateur
    const retry = setInterval(async () => {
      await pollPlaylist();
      if (started) clearInterval(retry);
    }, 3000);
  }
  setInterval(pollPlaylist, POLL_MS);
  await updateWeather();
  setInterval(updateWeather, WEATHER_MS);
}

start();
