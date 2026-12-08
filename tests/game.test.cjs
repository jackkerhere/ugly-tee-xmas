const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const site = process.env.GAME_SITE || path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(site, "assets/js/game.js"), "utf8");
const css = fs.readFileSync(path.join(site, "assets/css/styles.css"), "utf8");

function harness() {
  const reads = [];
  const painted = [];
  const listeners = {};
  const lock = { disabled: false };
  const form = { querySelectorAll: () => [], querySelector: selector => selector === "#game-lock" ? lock : null, dataset: { defaultMove: "vote" }, addEventListener: (event, fn) => { listeners[event] = fn; } };
  const root = {
    isConnected: true,
    notice: "",
    querySelector(selector) {
      if (selector === "#player-reconnect" && this.notice) return { remove: () => { this.notice = ""; } };
      if (selector === "#game-turn-form") return form;
      if (selector === "#game-lock") return lock;
      return null;
    },
    querySelectorAll: () => [],
    insertAdjacentHTML: (_, html) => { root.notice = html; }
  };
  let token = "dummy-player";
  let resolveMove;
  const window = {
    UglyTeeUI: { currentToken: () => token },
    InviteData: {
      gameMe: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
      gameSubmit: () => new Promise(resolve => { resolveMove = resolve; })
    }
  };
  const exposed = source.replace("    renderPlayer,", "    renderPlayer, refreshPlayer, playerTurn, bindPlayerTurn,")
    .replace("      renderPlayerInto(root, d);", "      record(d.locked);");
  vm.runInNewContext(exposed, {
    window,
    record: value => painted.push(value),
    FormData: class { get() { return null; } }
  });
  const game = window.UglyTeeGame;
  return { game, root, reads, painted, lock, listeners,
    setToken: value => { token = value; },
    finishMove: result => resolveMove(result) };
}

test("late unlocked response cannot repaint a confirmed lock", async () => {
  const { game, root, reads, painted } = harness();
  const old = game.refreshPlayer(root, false);
  const current = game.refreshPlayer(root, true);
  reads[1].resolve({ ok: true, locked: true });
  await current;
  reads[0].resolve({ ok: true, locked: false });
  await old;
  assert.deepEqual(painted, [true]);
});

for (const failure of ["offline", "failed response"]) {
  test(failure + " preserves the card and recovery clears the notice", async () => {
    const { game, root, reads, painted } = harness();
    const initial = game.refreshPlayer(root, true);
    reads[0].resolve({ ok: true, locked: true });
    await initial;
    const failed = game.refreshPlayer(root, false);
    if (failure === "offline") reads[1].reject(new Error("offline"));
    else reads[1].resolve({ ok: false });
    await failed;
    assert.match(root.notice, /Reconnecting/);
    assert.deepEqual(painted, [true]);
    const restored = game.refreshPlayer(root, false);
    reads[2].resolve({ ok: true, locked: true });
    await restored;
    assert.equal(root.notice, "");
    assert.deepEqual(painted, [true]);
  });
}

test("a pending vote suppresses polls and a saved vote stays disabled through a read failure", async () => {
  const h = harness();
  h.game.bindPlayerTurn(h.root);
  const old = h.game.refreshPlayer(h.root, false);
  const submitted = h.listeners.submit({ preventDefault() {} });
  const skipped = h.game.refreshPlayer(h.root, false);
  assert.equal(h.reads.length, 1);
  await skipped;
  h.reads[0].resolve({ ok: true, locked: false });
  await old;
  assert.deepEqual(h.painted, []);
  h.finishMove({ ok: true });
  await new Promise(setImmediate);
  h.reads[1].reject(new Error("offline"));
  await submitted;
  assert.equal(h.lock.disabled, true);
  assert.equal(h.lock.textContent, "Locked in");
});

test("a rejected vote can be retried", async () => {
  const h = harness();
  h.game.bindPlayerTurn(h.root);
  const submitted = h.listeners.submit({ preventDefault() {} });
  h.finishMove({ ok: false });
  await submitted;
  assert.equal(h.lock.disabled, false);
});

test("responses from a signed-out or replaced session are ignored", async () => {
  const h = harness();
  const pending = h.game.refreshPlayer(h.root, false);
  h.setToken("another-player");
  h.reads[0].resolve({ ok: true, locked: false });
  await pending;
  assert.deepEqual(h.painted, []);
});

test("players see different directions before and after the vote", () => {
  const { game } = harness();
  const player = { phase: "twist", you: { id: "dummy" }, living: [] };
  assert.equal(game.playerTurn(player).title, "Town hall");
  const after = game.playerTurn({ ...player, reveal: { mode: "post_vote" } });
  assert.equal(after.title, "Voting complete");
  assert.match(after.note, /next night/);
  assert.match(game.howtoInnerHtml(), /host can open voting early/i);
});

test("signed-in game shell includes both guides and sign out", () => {
  const signedInBranch = source.split("if (signedIn) {")[1]?.split("renderLobby(playRoot)")[0] || "";
  assert.match(signedInBranch, /href="how-to-play\.html"/);
  assert.match(signedInBranch, /href="guide\.html"/);
  assert.match(signedInBranch, /game-sign-out/);
});

test("short-phone player actions retain 44px targets and readable player notes", () => {
  assert.match(css, /\.game-player-shell \.logout-line :is\(a, button\)\s*\{[^}]*min-height:\s*44px/);
  assert.doesNotMatch(css, /\.game-player-shell \.game-sign-out\s*\{[^}]*min-height:\s*(?:[1-3]\d|4[0-3])px/);
  assert.match(css, /\.player-card :is\(\.role-card-skill-note, \.role-card-goal, \.player-card-turn p\)\s*\{[^}]*font-size:\s*0\.875rem/);
});

const self = { id: "self", display_name: "Tester One" };
const other = { id: "other", display_name: "Tester With a Long Display Name" };
const dead = { id: "dead", display_name: "Tester Ghost" };
const night = { phase: "night", living: [self, other], dead: [dead] };

for (const [role, nightAction] of [
  ["grinch", "steal"], ["tough_grinch", "steal"], ["krampus", "krampus_steal"],
  ["santa", "save"], ["reindeer", "guard"], ["detective", "check"],
  ["gingerbread", "watch"], ["fruitcake", "watch"], ["liar_elf", "watch"],
  ["citizen", "watch"], ["snowman", "watch"], ["witness", "watch"]
]) {
  test(role + " offers its night action and honors a locked choice", () => {
    const { game } = harness();
    const state = { ...night, you: { ...self, role, nightAction } };
    const turn = game.playerTurn(state);
    assert.equal(turn.actions[0].id, nightAction);
    assert.ok(turn.actions[0].fields[0].options.some(option => option.value === other.id));
    assert.match(game.playerTurn({ ...state, locked: true }).title, /locked in/);
  });
}

for (const [cocoaUsed, coalUsed, expected] of [
  [false, false, ["skip", "cocoa", "coal"]],
  [true, false, ["skip", "coal"]],
  [false, true, ["skip", "cocoa"]],
  [true, true, ["skip"]]
]) {
  test(`Mrs Claus actions with cocoa used=${cocoaUsed} and biscuit used=${coalUsed}`, () => {
    const { game } = harness();
    const turn = game.playerTurn({ ...night, you: { ...self, nightAction: "item", cocoaUsed, coalUsed } });
    assert.deepEqual(Array.from(turn.actions, action => action.id), expected);
  });
}

test("Santa cannot target the previous save and Reindeer cannot target themself", () => {
  const { game } = harness();
  const santa = game.playerTurn({ ...night, you: { ...self, nightAction: "save", blockedSaveId: other.id } });
  assert.deepEqual(Array.from(santa.actions[0].fields[0].options, option => option.value), [self.id]);
  const reindeer = game.playerTurn({ ...night, you: { ...self, nightAction: "guard" } });
  assert.deepEqual(Array.from(reindeer.actions[0].fields[0].options, option => option.value), [other.id]);
});

test("a ghost gets their three night actions and cannot vote by day", () => {
  const { game } = harness();
  const state = { ...night, you: { ...dead, alive: false } };
  assert.deepEqual(Array.from(game.playerTurn(state).actions, action => action.id), ["clue", "haunt", "shot"]);
  assert.equal(game.playerTurn({ ...state, phase: "day" }).actions, undefined);
});

test("Gingerbread can make one final pick", () => {
  const { game } = harness();
  const state = { ...night, pendingGingerbread: true, you: { ...self, alive: false } };
  assert.equal(game.playerTurn(state).actions[0].id, "gingerbread");
  assert.equal(game.playerTurn({ ...state, locked: true }).title, "Final pick locked in");
});

test("a living player can spare everyone or vote for someone else", () => {
  const { game } = harness();
  const state = { ...night, phase: "day", you: self };
  const vote = game.playerTurn(state);
  assert.deepEqual(Array.from(vote.actions[0].fields[0].options, option => option.value), ["spare", other.id]);
  assert.equal(game.playerTurn({ ...state, locked: true }).title, "Vote locked in");
  for (const flag of ["isHaunted", "isHungover"]) {
    assert.equal(game.playerTurn({ ...state, you: { ...self, [flag]: true } }).actions, undefined);
  }
});

test("shuffle, morning reveal, timed discussion and game over have distinct directions", () => {
  const { game } = harness();
  const state = { ...night, you: { ...self, role: "citizen" } };
  assert.match(game.playerTurn({ ...state, phase: "shuffled" }).title, /Citizen/);
  assert.equal(game.playerTurn({ ...state, phase: "reveal", reveal: { mode: "night" } }).title, "The next morning");
  assert.equal(game.playerTurn({ ...state, phase: "town_hall" }).clock, true);
  assert.equal(game.playerTurn({ ...state, phase: "ended", winnerText: "Grinches win." }).note, "Grinches win.");
});

test("the illustrated guide and its transcript both explain that the host can open voting early", () => {
  const html = fs.readFileSync(path.join(site, "how-to-play.html"), "utf8");
  const [visible, transcript] = html.split('<section class="visually-hidden" aria-label="Comic transcript">');
  for (const text of [visible, transcript]) {
    assert.match(text, /up to 3 minutes and 30 seconds\. The host can open voting early/);
  }
});

test("a late host poll cannot roll readiness and controls back", async () => {
  const reads = [];
  const painted = [];
  const window = {
    InviteData: {
      gameHostState: () => new Promise(resolve => reads.push(resolve)),
      gameHostTvPreview: () => Promise.resolve(null)
    }
  };
  const exposed = source.replace("    renderHost,", "    renderHost, refreshHost,")
    .replace("    paintHost(root, d);", "    record(d);");
  vm.runInNewContext(exposed, {
    window,
    sessionStorage: { getItem: () => "fixture-host" },
    record: d => painted.push(d)
  });
  const root = { isConnected: true };
  const early = window.UglyTeeGame.refreshHost(root, false);
  const late = window.UglyTeeGame.refreshHost(root, false);
  reads[1]({ ok: true, phase: "night", submittedCount: 14, expectedCount: 14 });
  await late;
  reads[0]({ ok: true, phase: "night", submittedCount: 13, expectedCount: 14 });
  await early;
  assert.deepEqual(painted.map(d => d.submittedCount), [14]);
});

test("a second attack opens as another story from the same night", () => {
  const window = { document: { baseURI: "http://127.0.0.1/tv.html" } };
  const context = { window, URL };
  for (const file of ["tv-comic-catalog", "tv-slideshow"]) {
    vm.runInNewContext(fs.readFileSync(path.join(site, "assets/js", file + ".js"), "utf8"), context);
  }
  const tv = window.ConcertoTvSlideshow;
  const snapshot = { phase: "reveal", nightNumber: 1, players: [],
    reveal: { mode: "night", sceneIndex: 1, beatIndex: 0, current: { kind: "hit", beatCount: 6 } } };
  const phrase = "Another story from the same night.";
  assert.ok(tv.render(snapshot, { face: () => "", escapeHtml: String }).includes(phrase));
  assert.ok(tv.hostCue(snapshot).startsWith(phrase));
  snapshot.reveal.sceneIndex = 0;
  assert.ok(!tv.hostCue(snapshot).startsWith(phrase));
});

test("both guides describe the exception for a lifesaving Santa rescue", () => {
  assert.match(harness().game.howtoInnerHtml(), /names Santa if his save alone stops a death/);
  const html = fs.readFileSync(path.join(site, "how-to-play.html"), "utf8");
  assert.equal((html.match(/Santa’s save alone stops a death, the TV names him/g) || []).length, 2);
});
