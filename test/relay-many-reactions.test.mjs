import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { OWNER, makeServer, serverOn } from "./inn.mjs";
import { openInn } from "./client-helpers.mjs";

const RELAY = fileURLToPath(new URL("../bin/relay.mjs", import.meta.url));
const ROOM = "common-room";
const MOST_RECORDS_AN_IMPORT_TAKES = 500;
const MOST_EVENTS_A_PAGE_HOLDS = 500;
const A_MINUTE_AND_A_BIT_MS = 61 * 1000;

async function oneLineAndWhoeverReactsToIt(t, call) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  assert.equal((await call("POST", "/api/rooms", OWNER, { name: ROOM })).status, 201);
  const max = (await call("POST", "/api/hello", OWNER, { name: "Max" })).data;
  const line = (await call("POST", `/api/rooms/${ROOM}/messages`, OWNER, { as: max.as, body: "a round for the house" })).data.seq;
  const reacts = async (emoji, on) => {
    const put = () => call("POST", `/api/rooms/${ROOM}/reactions`, OWNER, { as: max.as, to: line, emoji, on });
    let answered = await put();
    if (answered.status === 429) {
      t.mock.timers.tick(A_MINUTE_AND_A_BIT_MS);
      answered = await put();
    }
    assert.equal(answered.status, 200, `the reaction was not taken: ${JSON.stringify(answered)}`);
    assert.ok(answered.data.seq, `the reaction changed nothing, so it made no event: ${JSON.stringify(answered)}`);
  };
  const togglesThumb = async (times) => { for (let turn = 0; turn < times; turn++) await reacts("👍", turn % 2 === 0); };
  return { line, reacts, togglesThumb };
}

const linesHeld = async (call) =>
  (await call("GET", `/api/rooms/${ROOM}/messages`, OWNER)).data.messages.map(({ id, body, reactions = {} }) => ({ id, body, reactions }));

const relayOnce = (from, to) => new Promise((done) => {
  const child = spawn(process.execPath, [RELAY, from.url, to.url, "--once"], { env: { PATH: process.env.PATH, RELAY_KEY_A: OWNER, RELAY_KEY_B: OWNER } });
  let out = "", err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  const stuck = setTimeout(() => child.kill(), 30000);
  child.on("close", (code, signal) => { clearTimeout(stuck); done({ code: signal ? "did not exit by itself" : code, out: out.trim(), err: err.trim() }); });
});

test("the relay carries a room whose one page holds more records than one import takes", async (t) => {
  const first = await openInn(t);
  const second = await openInn(t);
  const atFirst = serverOn(first.env);
  const atSecond = serverOn(second.env);
  const { reacts, togglesThumb } = await oneLineAndWhoeverReactsToIt(t, atFirst);
  await togglesThumb(MOST_RECORDS_AN_IMPORT_TAKES - 2);
  await reacts("👍", true);
  await reacts("❤️", true);
  const page = (await atFirst("GET", `/api/rooms/${ROOM}/messages?after=0&limit=200`, OWNER)).data;
  assert.deepEqual([page.messages.length, page.events.length], [1, MOST_RECORDS_AN_IMPORT_TAKES], "the first host hands the relay one line and five hundred reactions in one page: one record more than an import takes");

  const relayed = await relayOnce(first, second);

  assert.equal(relayed.code, 0, `the relay gave up on a room of 1 line and ${MOST_RECORDS_AN_IMPORT_TAKES} reactions, and carries no room after it: ${relayed.err}`);
  assert.deepEqual(await linesHeld(atSecond), await linesHeld(atFirst), "the second host lost lines or reactions the first host holds");
});

test("a reader that follows last is given every reaction after its cursor", async (t) => {
  const call = makeServer();
  const { line, reacts, togglesThumb } = await oneLineAndWhoeverReactsToIt(t, call);
  await togglesThumb(MOST_EVENTS_A_PAGE_HOLDS);
  await reacts("❤️", true);
  const made = MOST_EVENTS_A_PAGE_HOLDS + 1;

  const given = [];
  let after = 0;
  for (let pages = 0; pages < 20; pages++) {
    const page = (await call("GET", `/api/rooms/${ROOM}/messages?after=${after}&limit=200`, OWNER)).data;
    if (!page.messages.length && !page.events.length) break;
    given.push(...page.events);
    assert.ok(page.last > after, `a page that holds something moves the cursor on: last ${page.last} after ${after}`);
    after = page.last;
  }

  assert.equal(given.length, made, `a reader following last was never given ${made - given.length} of the ${made} reactions after its cursor; it stopped at ${after}`);
  const believed = {};
  for (const event of given.filter((each) => each.to === line)) {
    const names = new Set(believed[event.emoji] || []);
    if (event.on) names.add(event.nick); else names.delete(event.nick);
    if (names.size) believed[event.emoji] = [...names]; else delete believed[event.emoji];
  }
  assert.deepEqual(believed, (await linesHeld(call))[0].reactions, "the reactions a reader adds up from what it was given are not the ones the inn holds");
});
