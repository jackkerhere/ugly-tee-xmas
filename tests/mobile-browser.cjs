"use strict";

const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const { chromium } = require("playwright");

async function main() {
  const site = process.env.GAME_SITE || path.resolve(__dirname, "..");
  const server = fork(path.join(__dirname, "mobile-server.cjs"), [site], {
    env: { ...process.env, CHRIS_QA_PORT: "0" }
  });
  let browser;
  try {
    const [{ port }] = await Promise.race([
      once(server, "message"),
      once(server, "exit").then(([code]) => { throw new Error("Fixture server exited: " + code); })
    ]);
    const origin = "http://127.0.0.1:" + port;
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1580, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const scenario = new URLSearchParams({ scenario: process.argv[2] || "biscuit" });
    await page.goto(origin + "/mobile-rehearsal.html?" + scenario);
    await page.waitForFunction(() => /^(PASS|FAIL):/.test(document.title), undefined, { timeout: 120000 });
    const report = JSON.parse(await page.locator("#result").textContent());
    console.log(JSON.stringify(report, null, 2));
    assert.equal(report.status, "PASS", "Mobile browser rehearsal failed");
    assert.deepEqual(errors, [], "Unexpected browser errors");
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
