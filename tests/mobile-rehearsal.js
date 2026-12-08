"use strict";

const result = document.querySelector("#result");
const checks = [];
let decisions = null;
const issues = new Set();
const scenario = {
  cocoa: { item: "cocoa", vote: "player", ghost: "haunt" },
  save: { item: "skip", vote: "mixed", ghost: "clue" }
}[new URLSearchParams(location.search).get("scenario")] ||
  { item: "coal", vote: "spare", ghost: "shot" };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function expect(value, message) {
  if (!value) throw new Error(message);
}

function record(value, message) {
  if (!value) issues.add(message);
  else checks.push(message);
}

async function until(probe, label) {
  const end = Date.now() + 16000;
  while (Date.now() < end) {
    const value = probe();
    if (value) return value;
    await pause(60);
  }
  throw new Error("Timed out waiting for " + label);
}

function seat(id, width, height) {
  const frame = document.createElement("iframe");
  frame.title = "Synthetic seat " + id;
  frame.style.cssText = "border:0;vertical-align:top";
  frame.width = width;
  frame.height = height;
  frame.src = id === "host" ? "/seat/host/host.html" : "/seat/" + id + "/game.html" + (decisions ? "" : "?k=" + id);
  document.querySelector("#seats").append(frame);
  return { id, frame, node: selector => frame.contentDocument?.querySelector(selector) };
}

async function waitNode(s, selector, enabled = false) {
  return until(() => {
    const node = s.node(selector);
    return node && (!enabled || !node.disabled) ? node : null;
  }, s.id + " " + selector + (enabled ? " enabled" : ""));
}

async function click(s, selector) {
  const node = await waitNode(s, selector, true);
  node.click();
  return node;
}

function bounds(s, selector, label = selector) {
  const node = s.node(selector);
  if (!node) return;
  node.scrollIntoView({block:"nearest"});
  const rect = node.getBoundingClientRect();
  const win = s.frame.contentWindow;
  record(rect.height >= 43.5 && rect.width >= 43.5, label + " is at least 44px");
  record(rect.left >= -1 && rect.right <= win.innerWidth + 1, label + " fits horizontally");
  record(rect.top >= -1 && rect.bottom <= win.innerHeight + 1, label + " is reachable vertically");
}

function noOverflow(s, name) {
  const doc = s.frame.contentDocument.documentElement;
  record(doc.scrollWidth <= doc.clientWidth + 1, name + " has no horizontal overflow");
}

function decision(s, shift = 0) {
  return (decisions?.[s.id - 1] || 0) + shift;
}

function fixturePin(id) {
  return decisions ? String(493680 + Number(id === "host" ? 15 : id)) : "493682";
}

async function guestSignIn(s) {
  await click(s, "#game-sign-in");
  await click(s, '[data-guest-id="' + s.id + '"]');
  await waitNode(s, ".pin-digit");
  const digits = [...s.frame.contentDocument.querySelectorAll(".pin-digit")];
  expect(digits.length === 6, "Six PIN fields for seat " + s.id);
  for (const [index, digit] of [...fixturePin(s.id)].entries()) {
    digits[index].value = digit;
    digits[index].dispatchEvent(new s.frame.contentWindow.Event("input", { bubbles: true }));
  }
}

async function nightAction(s, night = 1) {
  await waitNode(s, "#game-night-open");
  bounds(s, "#game-night-open");
  await click(s, "#game-night-open");
  const form = await waitNode(s, "#game-night-dialog[open] #game-night-form");
  record(s.node("#game-night-lock").disabled, "Night lock waits for a choice");
  bounds(s, "#game-night-lock");
  bounds(s, "#game-night-dialog .player-picker-close", "Night Back to card");
  const choices = [...form.querySelectorAll('input[name="night-choice"]')];
  const choice = decisions ? choices[decision(s, night - 1) % choices.length]
    : choices.find(option => option.value === scenario.item) || choices[0];
  expect(choice, "night choices for player " + s.id);
  choice.click();
  if (choice.hasAttribute("data-needs-target")) {
    record(s.node("#game-night-lock").disabled, "Biscuit lock waits for a target");
    const targets = [...form.querySelectorAll('input[name="night-target"]')];
    targets[decision(s, night) % targets.length].click();
  }
  await click(s, "#game-night-lock");
  await waitNode(s, ".player-night-ready");
  checks.push("Night move acknowledged for seat " + s.id);
}

async function ballot(s, short) {
  await waitNode(s, "#game-turn-form");
  if (short) await click(s, ".player-turn-open");
  const picker = await waitNode(s, ".player-picker-trigger");
  bounds(s, ".player-picker-trigger", "Vote target chooser");
  picker.click();
  const useSpare = scenario.vote === "spare" || (scenario.vote === "mixed" && s.id % 2 === 0);
  const options = [...s.frame.contentDocument.querySelectorAll("dialog[open] [data-pick-value]")];
  const target = decisions ? options[decision(s) % options.length].dataset.pickValue
    : useSpare ? "spare" : (s.id === 1 ? "2" : "1");
  await click(s, '[data-pick-value="' + target + '"]');
  bounds(s, "#game-lock", "Vote lock");
  await click(s, "#game-lock");
  await until(() => s.node(".player-card-turn")?.textContent.includes("Vote locked in"), "vote acknowledged");
  checks.push("Ballot acknowledged for seat " + s.id);
}

async function run() {
  const config = await fetch("/fixture-run");
  if (config.ok) decisions = (await config.json()).decisions;
  const widths = [[320,568], [390,844], [430,932]];
  const host = seat("host", 940, 740);
  const players = Array.from({length:14}, (_, i) => seat(i+1, ...widths[i % widths.length]));
  const pin = await waitNode(host, "#host-pin");
  pin.value = fixturePin("host");
  await click(host, "#host-login button");
  await waitNode(host, "#host-shuffle");
  record(host.node("#host-shuffle").disabled, "Host cannot shuffle an empty lobby");
  await Promise.all(players.map(async s => {
    if (decisions) await guestSignIn(s);
    await click(s, "#game-join-lobby");
    await waitNode(s, "#game-leave-lobby");
    noOverflow(s, "Lobby");
    bounds(s, "#game-leave-lobby", "Leave lobby");
    bounds(s, ".game-sign-out", "Sign out");
  }));
  await until(() => host.node("#host-player-count")?.textContent.includes("14 players"), "14 joined on host");
  await click(host, "#host-shuffle");
  await Promise.all(players.map(s => waitNode(s, ".player-card")));
  expect(players.every(s => !s.node("#game-night-open")), "No action before Night 1");
  for (const s of players) {
    noOverflow(s, "Role card");
    for (const node of s.frame.contentDocument.querySelectorAll(".role-card-skill-note, .role-card-goal")) {
      record(parseFloat(s.frame.contentWindow.getComputedStyle(node).fontSize) >= 14, "Skill and win text is at least 14px");
    }
  }
  const cards = players.map(s => s.node(".role-card-name :is(h1,h2,h3)")?.textContent.trim());
  expect(cards.every(Boolean) && new Set(cards).size === 12 && cards.filter(card => card === "Grinch").length === 2 && !cards.includes("Witness"), "Expected the saved 14-player deck: " + cards.join(", "));
  const first = players[0];
  await click(first, '.logout-line a[href*="how-to-play"]');
  await waitNode(first, ".howto-comic img");
  await click(first, ".game-docs-back a");

  await waitNode(first, ".player-card");
  expect(first.node(".role-card-name :is(h1,h2,h3)").textContent.trim() === cards[0], "Guide round trip changed the player's role");
  await click(first, '.logout-line a[href*="guide.html"]');
  await waitNode(first, ".game-docs-back a");
  await click(first, ".game-docs-back a");
  await waitNode(first, ".player-card");
  record(first.node(".role-card-name :is(h1,h2,h3)").textContent.trim() === cards[0], "Character guide round trip retains the role");
  const longNameSeat = players[2];
  await click(host, "#host-start");
  await click(host, "#host-advance");
  await Promise.all(players.map(s => nightAction(s)));
  const beforeReload = first.frame.contentDocument;
  first.frame.contentWindow.location.reload();
  await until(() => first.frame.contentDocument !== beforeReload, "a fresh player document");
  await waitNode(first, ".player-night-ready");
  record(first.node(".role-card-name :is(h1,h2,h3)").textContent.trim() === cards[0], "Role and lock survive a refresh");
  first.frame.contentWindow.confirm = () => true;
  await click(first, ".game-sign-out");
  await guestSignIn(first);
  await waitNode(first, ".player-night-ready");
  record(first.node(".role-card-name :is(h1,h2,h3)").textContent.trim() === cards[0], "PIN sign-in restores role and lock");
  await click(host, "#host-advance");
  await click(host, "#host-advance");
  await click(host, "#host-town-hall-start");
  await waitNode(longNameSeat, "[data-town-hall-clock]");
  host.frame.contentWindow.confirm = () => true;
  if (!decisions || decisions[14] % 2 === 1) await click(host, "#host-town-hall-skip");
  await Promise.all(players.filter(s => s.id !== 11).map(s => ballot(s, s.frame.height === "568")));
  await click(host, "#host-advance");
  await click(host, "#host-advance");
  await until(() => first.node(".player-card-turn")?.textContent.includes("Voting complete"), "post-vote directions");
  await click(host, "#host-skip-twist");
  await until(() => players[10].node(".player-card-turn")?.textContent.includes("Ghost duties"), "ghost action after elimination");
  const ghost = players[10];
  const selector = await waitNode(ghost, "#game-action-choice");
  record([...selector.options].map(option => option.value).join() === "clue,haunt,shot", "All three Ghost moves appear");
  bounds(ghost, "#game-action-choice", "Ghost move chooser");
  for (const move of ["clue", "haunt", "shot"]) {
    selector.value = move;
    selector.dispatchEvent(new ghost.frame.contentWindow.Event("change", { bubbles: true }));
    record(ghost.frame.contentDocument.querySelectorAll("[data-move]:not([hidden]):not(:disabled)").length === 1,
      "Only the active Ghost move shows targets");
    await click(ghost, '[data-move="' + move + '"] .player-picker-trigger');
    const option = await waitNode(ghost, "dialog[open] [data-pick-value]");
    bounds(ghost, "dialog[open] [data-pick-value]", "Ghost target row");
    option.click();
  }
  selector.value = decisions ? ["clue", "haunt", "shot"][decision(ghost) % 3] : scenario.ghost;
  selector.dispatchEvent(new ghost.frame.contentWindow.Event("change", { bubbles: true }));
  await click(ghost, "#game-lock");
  await until(() => ghost.node(".player-card-turn")?.textContent.includes("Ghost choice locked in"), "Ghost move acknowledged");
  checks.push("Ghost move acknowledged");
  let evidence;
  if (decisions) {
    await Promise.all(players.filter(s => s.id !== 11).map(s => nightAction(s, 2)));
    await click(host, "#host-advance");
    await click(host, "#host-advance");
    await Promise.all(players.map(s => until(() => s.node(".player-card-turn")?.textContent.includes("Game over"), "end on seat " + s.id)));
    await waitNode(host, "#host-new-lobby");
    const { playerSignIns, hostSignedIn, signIns, turns, phase } = await (await fetch("/fixture-run")).json();
    expect(playerSignIns === 14 && hostSignedIn && signIns === 16, "Every account used its own PIN, with one re-entry");
    expect(phase === "ended" && turns.map(turn => turn.actions.length).join() === "14,13,14", "All turns completed with the expected number of moves");
    evidence = { playerSignIns, hostSignedIn, signIns, turns };
  }
  result.textContent = JSON.stringify({status: issues.size ? "FAIL" : "PASS", scenario, cards,
    successfulAssertions: checks.length, issues: [...issues], evidence}, null, 2);
  document.title = issues.size ? "FAIL: Mobile rehearsal" : "PASS: Mobile rehearsal";
}

run().catch(error => {
  result.textContent = JSON.stringify({status:"FAIL", error:error.message,
    successfulAssertions:checks.length, issues:[...issues]}, null, 2);
  document.title = "FAIL: Mobile rehearsal";
});
