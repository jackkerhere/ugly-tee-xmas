const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const site = path.resolve(process.argv[2] || path.join(__dirname, "../repo"));
const roles = ["grinch", "tough_grinch", "krampus", "santa", "reindeer", "detective", "mrs_claus",
  "gingerbread", "fruitcake", "grinch", "liar_elf", "citizen", "snowman", "fruitcake"];
const actions = {grinch:"steal", tough_grinch:"steal", krampus:"krampus_steal", santa:"save", reindeer:"guard", detective:"check", mrs_claus:"item"};
const players = roles.map((role, index) => ({
  id: String(index + 1), display_name: index === 0 ? "Synthetic Player With A Very Long Name" : "Test Player " + (index + 1),
  role, nightAction: actions[role] || "watch", alive: true, claimed: true
}));
const host = { id: "host", display_name: "Jack", claimed: true };
const joined = new Set();
const batch = process.env.CHRIS_QA_DECISIONS ? JSON.parse(process.env.CHRIS_QA_DECISIONS) : null;
const signedIn = new Set();
let signIns = 0;
const pinFor = id => batch ? String(493680 + Number(id === "host" ? 15 : id)) : "493682";
const tokenFor = id => batch ? "synthetic-seat-" + id : id;
const hostToken = "local-host";
const turns = [];
const moves = new Map();
let phase = "not_started";
let mode;
let deadline;
let nightNumber = 1;
const ok = data => ({ ok: true, ...data });
const denied = { ok: false };
const publicState = () => ({ phase, nightNumber, dayNumber: nightNumber,
  reveal: mode ? { mode } : null, townHallEndsAt: deadline, serverNow: new Date().toISOString(),
  ...(phase === "ended" && { winnerText: "The round is over.", winnerSide: "town" }) });
const expected = () => players.filter(p => joined.has(p.id) && (phase === "night" || p.alive));
function change(next, revealMode) {
  const previousPhase = phase;
  phase = next;
  mode = revealMode;
  if (["night", "day"].includes(previousPhase) && previousPhase !== next) {
    turns.push({ phase: previousPhase, nightNumber, actions: [...moves.values()] });
  }
  moves.clear();
}
function rpc(name, body) {
  if (phase === "town_hall" && Date.now() >= Date.parse(deadline)) change("day");
  const player = players.find(p => tokenFor(p.id) === body.token && (!batch || signedIn.has(p.id)));
  const living = players.filter(p => joined.has(p.id) && p.alive).map(({id, display_name}) => ({id, display_name}));
  const dead = players.filter(p => joined.has(p.id) && !p.alive).map(({id, display_name}) => ({id, display_name}));
  const lobby = { count: joined.size, maxPlayers: 14, minPlayers: 5,
    members: players.filter(p => joined.has(p.id)).map(({id, display_name}) => ({id, display_name})) };
  switch (name) {
    case "list_guests_public": return ok({ guests: [...players.map(({id, display_name, claimed}) => ({id, display_name, claimed})), host] });
    case "get_me": return player ? ok({ guest: { id: player.id, display_name: player.display_name } }) : denied;
    case "login_with_pin":
      if (!players.some(p => p.id === body.guest_id) || body.pin !== pinFor(body.guest_id)) return denied;
      signedIn.add(body.guest_id);
      signIns++;
      return ok({ token: tokenFor(body.guest_id) });

    case "unread_counts": return ok({});
    case "game_public": return ok(publicState());
    case "game_lobby": return player ? ok({ ...lobby, open: phase === "not_started", joined: joined.has(player.id) }) : denied;
    case "game_lobby_set":
      if (!player || phase !== "not_started") return denied;
      if (body.joining) joined.add(player.id);
      else joined.delete(player.id);
      return rpc("game_lobby", body);
    case "game_me":
      return player ? ok({ ...publicState(), dealt: phase !== "not_started", isPlayer: joined.has(player.id),
        you: player, living, dead, locked: moves.has(player.id), pendingGingerbread: phase === "gingerbread" && player.role === "gingerbread" }) : denied;
    case "game_submit":
      if (body.action === "vote" && !(body.extra_text === "spare" && !body.target) &&
        !living.some(target => target.id === body.target && target.id !== player?.id)) return denied;
      if (body.action === "coal" && !living.some(target => target.id === body.target)) return denied;
      if (["haunt", "shot"].includes(body.action) && !living.some(target => target.id === body.target)) return denied;
      if (body.action === "clue" && !dead.some(target => target.id === body.target)) return denied;
      if (!player || !expected().includes(player) || moves.has(player.id)) return denied;
      if (phase === "night" && !(player.alive
        ? (player.nightAction === "item" ? ["skip", "cocoa", "coal"] : [player.nightAction])
        : ["haunt", "clue", "shot"]).includes(body.action)) return denied;
      if (phase === "day" && body.action !== "vote") return denied;
      if (!["night", "day", "gingerbread"].includes(phase)) return denied;
      moves.set(player.id, { action: body.action, target: body.target });
      return ok({});
    case "game_host_login":
      if (body.guest_id !== "host" || body.pin !== pinFor("host")) return denied;
      signedIn.add("host");
      signIns++;
      return ok({ hostToken });

    default: break;
  }
  if (body.host_token !== hostToken || (batch && !signedIn.has("host"))) return denied;
  switch (name) {
    case "game_host_state": return ok({ ...publicState(), hostName: "Jack", lobby, dealt: phase !== "not_started",
      canShuffle: ["not_started", "shuffled"].includes(phase), canStart: phase === "shuffled",
      canReshuffle: phase === "shuffled", canStartTownHall: mode === "post_morning",
      expectedCount: expected().length, submittedCount: moves.size, canAdvance: moves.size === expected().length,
      canCloseTurn: true, roles: phase === "not_started" ? [] : players.filter(p => joined.has(p.id)),
      submitted: Array.from(moves.keys(), id => ({id})) });
    case "game_host_tv_preview": return denied;
    case "game_host_deal_lobby": if (!["not_started", "shuffled"].includes(phase) || joined.size < 5) return denied; change("shuffled"); break;
    case "game_host_start": if (phase !== "shuffled") return denied; change("reveal", "intro"); break;
    case "game_host_close_turn":
    case "game_host_advance":
      if (name === "game_host_advance" && ["night", "day"].includes(phase) && moves.size !== expected().length) return denied;
      if (phase === "reveal") {
        if (mode === "final") change("ended");
        else change(mode === "intro" ? "night" : "twist", mode === "intro" ? null : mode === "night" ? "post_morning" : "post_vote");
      }
      else if (phase === "night") {
        if (nightNumber === 1) players[10].alive = false;
        change("reveal", batch && nightNumber === 2 ? "final" : "night");
      } else if (phase === "day") change("reveal", "vote");
      else return denied;
      break;
    case "game_host_start_town_hall":
      change("town_hall");
      deadline = new Date(Date.now() + (batch && batch[14] % 2 === 0 ? 1600 : 210000)).toISOString();
      break;
    case "game_host_skip_town_hall": change("day"); deadline = null; break;
    case "game_host_skip_twist":
      if (mode === "post_vote") nightNumber++;
      change(mode === "post_vote" ? "night" : "day");
      break;
    default: return denied;
  }
  return rpc("game_host_state", body);
}

const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".png": "image/png", ".mp3": "audio/mpeg", ".pdf": "application/pdf" };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  res.setHeader("Content-Security-Policy", "default-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self'");
  if (url.pathname.startsWith("/rest/v1/rpc/") && req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify(rpc(url.pathname.split("/").at(-1), JSON.parse(raw || "{}"))));
    } catch (err) {
      console.error(err);
      res.writeHead(500);
      return res.end();
    }
  }
  if (batch && url.pathname === "/fixture-run") {
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify({ decisions: batch, playerSignIns: signedIn.size - Number(signedIn.has("host")),
      signIns, hostSignedIn: signedIn.has("host"), phase, turns }));
  }
  if (["/mobile-rehearsal.html", "/mobile-rehearsal.js"].includes(url.pathname)) {
    res.setHeader("Content-Type", types[path.extname(url.pathname)]);
    return res.end(fs.readFileSync(path.join(__dirname, path.basename(url.pathname))));
  }
  if (url.pathname === "/fixture-storage.js") {
    res.setHeader("Content-Type", "text/javascript");
    return res.end(`(() => {
      const seat = location.pathname.split("/")[2];
      if (${Boolean(batch)}) {
        const interval = window.setInterval.bind(window);
        window.setInterval = (fn, ms, ...args) => interval(fn, [4000, 5000].includes(ms) ? 220 : ms, ...args);
      }
      for (const method of ["getItem", "setItem", "removeItem"]) {
        const original = Storage.prototype[method];
        Storage.prototype[method] = function (key, ...args) {
          return original.call(this, seat + ":" + key, ...args);
        };
      }
    })();`);
  }
  const route = url.pathname.replace(/^\/seat\/(?:\d+|host)(?=\/)/, "");
  const file = path.resolve(site, "." + decodeURIComponent(route));
  const allowed = /^\/(game|host|guide|how-to-play|tv|index|itinerary|menu|me)\.html$/.test(route) ||
    file.startsWith(path.join(site, "assets") + path.sep);
  if (!allowed || !file.startsWith(site + path.sep)) {
    res.writeHead(404); return res.end();
  }
  try {
    let data = fs.readFileSync(file);
    if (route !== url.pathname && route.endsWith(".html")) {
      data = data.toString().replace("<head>", '<head><script src="/fixture-storage.js"></script>');
    }
    if (url.pathname.endsWith("/adapters/supabase.js")) {
      data = data.toString().replace(/const PROJECT_URL = "[^"]+";/, "const PROJECT_URL = location.origin;")
        .replace(/const PUBLISHABLE_KEY = "[^"]+";/, 'const PUBLISHABLE_KEY = "local-fixture";');
    }
    res.setHeader("Content-Type", types[path.extname(file)] || "application/octet-stream");
    return res.end(data);
  } catch {
    res.writeHead(404); return res.end();
  }
});
server.listen(Number(process.env.CHRIS_QA_PORT || 18765), "127.0.0.1", () => {
  if (process.send) process.send({ port: server.address().port });
});
