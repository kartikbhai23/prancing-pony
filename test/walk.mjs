#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((pair) => { const [name, ...rest] = pair.trim().split(" "); return [name, rest.join(" ")]; }));
if (!args.page || !args.inn || !args.room || !args["key-file"]) {
  console.error("usage: node test/walk.mjs --page <address or file> --inn <inn address> --room <room> --key-file <path> [--out <dir>] [--owner-file <path>]");
  process.exit(2);
}
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const page = args.page.startsWith("http") ? args.page : pathToFileURL(resolve(args.page)).href;
const innBase = args.inn.replace(/\/+$/, "");
const room = args.room;
const key = readFileSync(args["key-file"], "utf8").trim();
const out = resolve(args.out || "walk-out");
mkdirSync(out, { recursive: true });

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const profile = mkdtempSync(join(tmpdir(), "pony-walk-"));
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const port = await new Promise((done, fail) => {
  let seen = "";
  chrome.stderr.on("data", (chunk) => { seen += chunk; const hit = seen.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//); if (hit) done(hit[1]); });
  setTimeout(() => fail(new Error("Chrome did not start")), 20000);
});
const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((done) => (socket.onopen = done));
let nextId = 0;
const waiting = new Map();
const asked = [];
const requested = [];
let sayNoOnce = false;
const problems = [];
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
  if (message.method === "Page.javascriptDialogOpening") { asked.push(message.params.message); socket.send(JSON.stringify({ id: ++nextId, method: "Page.handleJavaScriptDialog", params: { accept: !sayNoOnce } })); sayNoOnce = false; }
  if (message.method === "Fetch.requestPaused") socket.send(JSON.stringify({ id: ++nextId, method: "Fetch.fulfillRequest", params: message.params.request.method === "GET" ? { requestId: message.params.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "image/png" }], body: STRIPED_PNG.toString("base64") } : { requestId: message.params.requestId, responseCode: 404 } }));
  if (message.method === "Network.requestWillBeSent") requested.push({ address: message.params.request.url, method: message.params.request.method, withKey: Object.entries(message.params.request.headers).some(([name, value]) => name.toLowerCase() === "authorization" && value === "Bearer " + key) });
  if (message.method === "Network.webSocketCreated") requested.push({ address: message.params.url, method: "GET", withKey: false });
  if (message.method === "Runtime.exceptionThrown") problems.push("page error: " + (message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text).split("\n")[0]);
  if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") problems.push("console error: " + message.params.args.map((a) => a.value || a.description || "").join(" ").slice(0, 200));
};
const cdp = (method, params = {}) => new Promise((done, fail) => {
  const id = ++nextId;
  waiting.set(id, (message) => (message.error ? fail(new Error(method + ": " + message.error.message)) : done(message.result)));
  socket.send(JSON.stringify({ id, method, params }));
});
const run = async (expression) => {
  const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error("in page: " + (result.exceptionDetails.exception?.description || result.exceptionDetails.text));
  return result.result.value;
};
const until = async (expression, what, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await run(expression)) return; } catch {} await sleep(200); }
  throw new Error("timed out waiting for: " + what);
};
const soon = async (expression, ms = 6000) => { try { await until(expression, "", ms); return true; } catch { return false; } };
const shot = async (name) => {
  const { data } = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(out, name + ".png"), Buffer.from(data, "base64"));
};
const asWalk = { authorization: "Bearer " + key, "content-type": "application/json", "user-agent": "prancing-pony-walk/0.1" };
const slowed = [];
const send = async (path, body) => {
  for (let tries = 0; ; tries++) {
    const answer = await fetch(innBase + path, { method: "POST", headers: asWalk, body: JSON.stringify(body) });
    if (answer.status !== 429 || tries === 30) { if (!answer.ok && answer.status !== 404) slowed.push(`${path} answered ${answer.status}`); return answer; }
    if (!tries) slowed.push(`${path} was told to slow down`);
    await sleep(2500);
  }
};
const say = (body, as) => send(`/api/rooms/${room}/messages`, { as, body });

const pngPart = (kind, data) => { const body = Buffer.concat([Buffer.from(kind), data]), length = Buffer.alloc(4), sum = Buffer.alloc(4); length.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(body)); return Buffer.concat([length, body, sum]); };
const stripedPng = (width, height) => {
  const head = Buffer.alloc(13), rows = Buffer.alloc(height * (1 + width * 3));
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head.set([8, 2, 0, 0, 0], 8);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.set((x + y) % 16 < 8 ? [196, 120, 40] : [40, 90, 60], y * (1 + width * 3) + 1 + x * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngPart("IHDR", head), pngPart("IDAT", deflateSync(rows)), pngPart("IEND", Buffer.alloc(0))]);
};
const STRIPED_PNG = stripedPng(96, 64);
const INN_BEFORE_FILES_HAD_ROOMS = innBase + "/files/" + "0d".repeat(16) + "/old-inn.png";
const results = [];
const check = (size, name, pass, detail = "") => { results.push({ size, name, pass: !!pass, detail }); console.log(`${pass ? "ok  " : "FAIL"} ${size} ${name}${detail ? " — " + detail : ""}`); };

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Network.enable");
await cdp("Fetch.enable", { patterns: [{ urlPattern: INN_BEFORE_FILES_HAD_ROOMS }] });
const keepsFiles = (await (await fetch(innBase + "/api/rooms", { headers: asWalk })).json()).files === true;
const leaveFile = async (name, type, bytes) => {
  const answer = await fetch(`${innBase}/api/files?name=${name}&room=${room}`, { method: "POST", headers: { ...asWalk, "content-type": type }, body: bytes });
  if (!answer.ok) throw new Error(`leaving ${name} at the inn answered ${answer.status}`);
  return innBase + new URL((await answer.json()).url).pathname;
};
const innId = JSON.parse((await (await fetch(innBase + "/api/info", { headers: { "user-agent": "prancing-pony-walk/0.1" } })).json()).manifest).inn;
const outside = await (await fetch(innBase + "/api/hello", { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json", "user-agent": "prancing-pony-walk/0.1" }, body: JSON.stringify({ name: "walk-outside" }) })).json();

const leaver = await (await fetch(innBase + "/api/hello", { method: "POST", headers: asWalk, body: JSON.stringify({ name: "walk-gone" }) })).json();

await say("walk: a line so the room has history (test line)", outside.as);

for (const size of [{ name: "desktop", width: 1280, height: 800, mobile: false }, { name: "phone", width: 390, height: 844, mobile: true }]) {
  try {
    await cdp("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 2, mobile: size.mobile });
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: size.mobile });
    await cdp("Page.navigate", { url: page });
    await until("document.readyState === 'complete'", "page load");
    await run("localStorage.clear()");
    await cdp("Page.navigate", { url: page });
    await until("document.readyState === 'complete' && !!document.getElementById('invite')", "entry screen");
    await sleep(400);
    await shot(`${size.name}-1-entry`);
    const entry = await run("(() => { const b = document.getElementById('enter').getBoundingClientRect(); return { visible: !document.getElementById('gate').hidden, bottom: b.bottom, h: innerHeight, fields: [...document.querySelectorAll('#gate input')].filter((i) => i.offsetParent).length }; })()");
    check(size.name, "entry shows one field and its button without scrolling", entry.visible && entry.fields === 1 && entry.bottom <= entry.h, `fields ${entry.fields}, button bottom ${Math.round(entry.bottom)} of ${entry.h}`);

    const swap = await run("(() => { const b = document.getElementById('useKey'); b.click(); const key = { fields: [...document.querySelectorAll('#gate input')].filter((i) => i.offsetParent).length, label: b.textContent }; b.click(); return { key, back: { fields: [...document.querySelectorAll('#gate input')].filter((i) => i.offsetParent).length, label: b.textContent, invite: !document.getElementById('invite').hidden } }; })()");
    check(size.name, "switching to a key and back to a link works", swap.key.fields === 2 && swap.key.label === "Use an invitation link instead" && swap.back.fields === 1 && swap.back.invite && swap.back.label === "Use a key instead", `${swap.key.label} / ${swap.back.label}`);

    await cdp("Page.navigate", { url: page + "#" + innBase + "/join/" + "0".repeat(32) });
    await until("document.getElementById('gateError').textContent.length > 0", "invitation answer");
    const refused = await run("({ text: document.getElementById('gateError').textContent, gate: !document.getElementById('gate').hidden, hash: location.hash })");
    check(size.name, "a used invitation link says so plainly", refused.gate && /already used or has expired/.test(refused.text) && refused.hash === "", refused.text);
    await shot(`${size.name}-1b-used-invitation`);

    await run(`localStorage.setItem('pony.key', ${JSON.stringify(key)}); localStorage.setItem('pony.base', ${JSON.stringify(innBase)}); localStorage.setItem('pony.room.' + ${JSON.stringify(innId)}, ${JSON.stringify(room)}); localStorage.setItem('pony.name.' + ${JSON.stringify(innId)}, ${JSON.stringify("walk-" + size.name)});`);
    const started = Date.now();
    await cdp("Page.navigate", { url: page });
    await until("!document.getElementById('app').hidden && document.querySelectorAll('#log .msg').length > 0", "room with history");
    const toRoom = Date.now() - started;
    await sleep(500);
    await shot(`${size.name}-2-room`);
    const view = await run("(() => { const c = document.getElementById('text').getBoundingClientRect(), s = document.getElementById('send').getBoundingClientRect(), log = document.getElementById('log'); return { h: innerHeight, w: innerWidth, composerBottom: c.bottom, sendRight: s.right, lines: log.querySelectorAll('.msg').length, atBottom: log.scrollHeight - log.scrollTop - log.clientHeight < 80, title: document.getElementById('roomTitle').textContent, me: document.getElementById('me').textContent, inn: document.getElementById('innName').dataset.checked, overflowX: document.documentElement.scrollWidth > innerWidth, roomsShown: getComputedStyle(document.getElementById('rooms')).transform === 'none' && document.getElementById('rooms').getBoundingClientRect().left >= 0, peopleShown: document.getElementById('people').getBoundingClientRect().left < innerWidth }; })()");
    check(size.name, "lands in the room with history", view.lines > 0 && view.title.includes(room), `${view.lines} lines, "${view.title}", ${toRoom} ms`);
    check(size.name, "composer and Send are inside the screen", view.composerBottom <= view.h && view.sendRight <= view.w, `bottom ${Math.round(view.composerBottom)} of ${view.h}`);
    check(size.name, "view rests on the newest line", view.atBottom);
    check(size.name, "no sideways scroll", !view.overflowX);
    check(size.name, "inn signature checked", view.inn === "yes");
    check(size.name, size.mobile ? "room and people lists are folded away" : "room and people lists are shown", size.mobile ? !view.roomsShown && !view.peopleShown : view.roomsShown && view.peopleShown);

    const mine = `walk ${size.name} ${new Date().toISOString().slice(11, 19)}: typed in the page (test line)`;
    const atOnce = await run(`(() => { const box = document.getElementById('text'); box.focus(); box.value = ${JSON.stringify(mine)}; box.dispatchEvent(new Event('input')); document.getElementById('composer').requestSubmit(); const shown = [...document.querySelectorAll('#log .msg')].filter((m) => m.querySelector('.body').textContent === ${JSON.stringify(mine)}); return { shown: shown.length, dimmed: shown.every((m) => m.classList.contains('pending')), box: box.value }; })()`);
    check(size.name, "a line being sent shows at once, dimmed, and the box is cleared", atOnce.shown === 1 && atOnce.dimmed && atOnce.box === "", JSON.stringify(atOnce));
    await until(`[...document.querySelectorAll('#log .msg:not(.pending) .body')].some((b) => b.textContent === ${JSON.stringify(mine)})`, "own line appears");
    check(size.name, "a line typed in the page appears", true);
    await sleep(600);
    const settled = await run(`(() => { const shown = [...document.querySelectorAll('#log .msg')].filter((m) => m.querySelector('.body').textContent === ${JSON.stringify(mine)}); return { shown: shown.length, pending: document.querySelectorAll('#log .pending').length }; })()`);
    check(size.name, "once the inn has it the line is shown once, at full strength", settled.shown === 1 && settled.pending === 0, JSON.stringify(settled));
    const picked = await run(`(() => { const row = [...document.querySelectorAll('#log .msg')].find((m) => m.querySelector('.body').textContent === ${JSON.stringify(mine)}); row.querySelector('.body').click(); const open = !document.getElementById('picker').hidden; row.querySelector('.body').click(); return { open, closedAgain: document.getElementById('picker').hidden }; })()`);
    check(size.name, "tapping a line opens the reactions, and tapping it again puts them away", picked.open && picked.closedAgain, JSON.stringify(picked));

    const lost = `lost-answer ${size.name} ${Date.now()} (test line)`;
    const heardBy = async () => (await (await fetch(`${innBase}/api/rooms/${room}/messages?limit=200`, { headers: { authorization: "Bearer " + key, "user-agent": "prancing-pony-walk/0.1" } })).json()).messages.filter((m) => m.body === lost).length;
    const typeAndSend = (text) => run(`(() => { const box = document.getElementById('text'); box.focus(); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input')); document.getElementById('composer').requestSubmit(); })()`);
    await run(`(() => { const real = window.fetch; window.fetch = async (...asked) => { const answer = await real(...asked); if (asked[1] && asked[1].method === "POST" && String(asked[0]).endsWith("/messages")) { window.fetch = real; throw new TypeError("the answer was lost on the way back"); } return answer; }; })()`);
    await typeAndSend(lost);
    for (let i = 0; i < 25 && (await heardBy()) < 1; i++) await sleep(200);
    await sleep(500);
    await typeAndSend(lost);
    await sleep(1500);
    const twice = { inn: await heardBy(), page: await run(`[...document.querySelectorAll('#log .msg:not(.pending) .body')].filter((b) => b.textContent === ${JSON.stringify(lost)}).length`), box: await run("document.getElementById('text').value") };
    check(size.name, "a line whose answer was lost, sent again, is said once", twice.inn === 1 && twice.page === 1 && twice.box === "", JSON.stringify(twice));

    const entered = `enter-check ${size.name} ${Date.now()} (test line)`;
    await run(`(() => { const box = document.getElementById('text'); box.focus(); box.value = ${JSON.stringify(entered)}; box.dispatchEvent(new Event('input')); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); })()`);
    if (size.mobile) {
      await sleep(1200);
      const held = await run(`({ kept: document.getElementById('text').value === ${JSON.stringify(entered)}, sent: [...document.querySelectorAll('#log .body')].some((b) => b.textContent === ${JSON.stringify(entered)}) })`);
      check(size.name, "on a phone Enter makes a new line and only the button sends", held.kept && !held.sent);
      await run("(() => { const box = document.getElementById('text'); box.value = ''; box.dispatchEvent(new Event('input')); })()");
    } else {
      await until(`[...document.querySelectorAll('#log .body')].some((b) => b.textContent === ${JSON.stringify(entered)})`, "Enter sends on a keyboard");
      check(size.name, "on a keyboard Enter sends the line", true);
    }

    const whoHas = async (nick) => (await (await fetch(`${innBase}/api/rooms/${room}/who`, { headers: { authorization: "Bearer " + key, "user-agent": "prancing-pony-walk/0.1" } })).json()).here.some((p) => p.nick === nick);
    const mine0 = await run("me.nick");
    await run("(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); })()");
    let gone = false;
    for (let i = 0; i < 15 && !gone; i++) { await sleep(300); gone = !(await whoHas(mine0)); }
    if (gone) { await sleep(3000); gone = !(await whoHas(mine0)); }
    check(size.name, "going to the background steps the page out of the room, so the next mention is pushed", gone);
    await run("(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); })()");
    let back = false;
    for (let i = 0; i < 15 && !back; i++) { await sleep(300); back = await whoHas(mine0); }
    check(size.name, "coming back puts the page in the room again", back);

    const mark = `walk-${size.name}-${Date.now()}`;
    const theirs = `${mark}: said from outside the page, @${view.me} see https://example.com/a?b=1 <b>not bold</b> and \`inline code\`\n\`\`\`js\nconst html = "<i>still text</i>";\n\`\`\`\n(test line)`;
    await say(theirs, outside.as);
    await until(`[...document.querySelectorAll('#log .body')].some((b) => b.textContent.includes(${JSON.stringify(mark)}))`, "outside line appears without reload");
    const safe = await run(`(() => { const b = [...document.querySelectorAll('#log .body')].find((x) => x.textContent.includes(${JSON.stringify(mark)})); const a = b.querySelector('a'); const row = b.closest('.msg'); return { links: b.querySelectorAll('a').length, href: a && a.href, target: a && a.target, bold: b.querySelectorAll('b, i').length, block: b.querySelectorAll('pre.code code').length, blockText: (b.querySelector('pre.code code') || {}).textContent, inline: (b.querySelector('code.inline') || {}).textContent, mention: row.classList.contains('mention'), tag: (b.querySelector('.tag.me') || {}).textContent, picture: document.querySelectorAll('#log svg.ident').length, atBottom: (() => { const l = document.getElementById('log'); return l.scrollHeight - l.scrollTop - l.clientHeight < 80; })() }; })()`);
    check(size.name, "a line from someone else arrives live", true);
    check(size.name, "their markup stays text and only the web address is a link", safe.links === 1 && safe.bold === 0 && safe.target === "_blank", `links ${safe.links}, tags ${safe.bold}`);
    check(size.name, "a fenced block and inline code are shown as code, still as text", safe.block === 1 && safe.blockText === 'const html = "<i>still text</i>";' && safe.inline === "inline code", String(safe.blockText));
    check(size.name, "a line that mentions you is marked", safe.mention && safe.tag === "@" + view.me, String(safe.tag));
    check(size.name, "speakers have a generated picture", safe.picture > 0, `${safe.picture}`);
    const drawn = await run("(() => { const byName = {}; for (const row of document.querySelectorAll('#log .msg.first')) { const who = row.querySelector('.who'), picture = row.querySelector('svg.ident'); (byName[who.dataset.nick] ||= new Set()).add(picture ? picture.innerHTML : 'no picture'); } const each = Object.values(byName); return { names: each.length, sameForOneName: each.every((seen) => seen.size === 1 && !seen.has('no picture')), pictures: new Set(each.flatMap((seen) => [...seen])).size, initials: document.querySelectorAll('#log .avatar').length }; })()");
    check(size.name, "one name always has the same picture, two names have different ones, and no initial stands in for it", drawn.names >= 2 && drawn.sameForOneName && drawn.pictures === drawn.names && drawn.initials === 0, JSON.stringify(drawn));
    check(size.name, "view follows new lines", safe.atBottom);

    const offlineLine = `offline-${size.name}-${Date.now()}: said with no network`;
    await run(`(() => { window.walkOnlineFetch = window.fetch; window.fetch = async (...asked) => { if (asked[1] && asked[1].method === "POST" && String(asked[0]).endsWith("/messages")) throw new TypeError("Failed to fetch"); return window.walkOnlineFetch(...asked); }; })()`);
    await typeAndSend(offlineLine);
    await until("!!document.querySelector('#log .note.unsent')", "a send with no network is answered with a notice");
    const noNetwork = await run(`({ notice: document.querySelector('#log .note.unsent').textContent, box: document.getElementById('text').value })`);
    check(size.name, "a send with no network says you seem to be offline, not what the browser calls it, and gives the line back", /offline/i.test(noNetwork.notice) && !/fetch/i.test(noNetwork.notice) && noNetwork.box === offlineLine, JSON.stringify(noNetwork));
    await run("window.fetch = window.walkOnlineFetch");
    await run("document.getElementById('composer').requestSubmit()");
    await until(`[...document.querySelectorAll('#log .msg:not(.pending) .body')].some((b) => b.textContent === ${JSON.stringify(offlineLine)})`, "the line is sent once the network is back");
    check(size.name, "the offline notice goes once the line is sent", await soon("document.querySelectorAll('#log .note.unsent').length === 0"));
    const turnBefore = await run("watch");
    await run("window.dispatchEvent(new Event('online'))");
    await until(`watch > ${turnBefore}`, "the page starts connecting again by itself when the phone says it is online");
    if (await run("sockets")) await until("socket && socket.readyState === 1", "and is connected again");
    check(size.name, "back online, the page connects again by itself, with nothing touched", (await run("watch")) > turnBefore);

    if (await run("sockets && !!socket")) {
      const whileAway = `cut-off-${size.name}-${Date.now()}: said while the page was away`;
      const onReturn = `returned-${size.name}-${Date.now()}: said once it was back`;
      await run(`(() => { const plain = window.fetch; window.walkPlainFetch = plain; window.fetch = async (...asked) => { if (String(asked[0]).includes("/messages?after=") && !String(asked[0]).includes("wait=")) await new Promise((later) => setTimeout(later, 2500)); return plain(...asked); }; window.walkCutSocket = socket; socket.close(); })()`);
      await say(whileAway, outside.as);
      await until("socket && socket !== window.walkCutSocket && socket.readyState === 1", "the page connects again");
      await say(onReturn, outside.as);
      await until(`[...document.querySelectorAll('#log .body')].some((b) => b.textContent.includes(${JSON.stringify(onReturn)}))`, "the line said on return appears");
      await sleep(3000);
      const order = await run(`(() => { const said = [...document.querySelectorAll('#log .body')].map((b) => b.textContent); return { whileAway: said.findIndex((t) => t.includes(${JSON.stringify(whileAway)})), onReturn: said.findIndex((t) => t.includes(${JSON.stringify(onReturn)})) }; })()`);
      await run("window.fetch = window.walkPlainFetch");
      check(size.name, "a line said while the page was cut off is shown, and before the one that came after it", order.whileAway >= 0 && order.whileAway < order.onReturn, JSON.stringify(order));
    }

    if (args["owner-file"] && (await run("!!currency"))) {
      const ownerKey = readFileSync(args["owner-file"], "utf8").trim();
      const ask = async (as, method, path, body) => {
        const answered = await fetch(innBase + path, { method, headers: { authorization: "Bearer " + as, "content-type": "application/json", "user-agent": "prancing-pony-walk/0.1" }, body: body ? JSON.stringify(body) : undefined });
        const data = await answered.json().catch(() => ({}));
        if (!answered.ok) throw new Error(`${method} ${path} answered ${answered.status}: ${data.error || ""}`);
        return data;
      };
      const job = `gate-${size.name}-${Date.now()}`;
      const work = `Mend the ${job}`;
      const proof = `mended, see the hinge of the ${job}`;
      const contracts = `/api/rooms/${room}/contracts`;
      const innkeeper = await ask(ownerKey, "POST", "/api/hello", {});
      const takerKey = (await ask(ownerKey, "POST", "/api/keys", { label: `taker-${job}` })).key;
      const taker = await ask(takerKey, "POST", "/api/hello", { name: `taker-${Date.now() % 1000000}` });
      await ask(ownerKey, "POST", "/api/tags/revoke", { name: view.me, tag: "human" });
      await ask(ownerKey, "POST", "/api/tags", { name: view.me, tag: "moderator" });
      await ask(ownerKey, "POST", "/api/pints/brew", { pints: 2 });
      const n = (await ask(takerKey, "POST", contracts, { as: taker.as, title: work })).contract;
      await ask(ownerKey, "POST", `${contracts}/${n}/value`, { as: innkeeper.as, pints: 2 });
      await ask(takerKey, "POST", `${contracts}/${n}/claim`, { as: taker.as });
      await ask(takerKey, "POST", `${contracts}/${n}/proof`, { as: taker.as, body: proof });
      await ask(takerKey, "POST", contracts, { as: taker.as, title: `Later work, after the ${job}` });
      const held = async () => (await ask(key, "GET", "/api/pints")).balances[taker.nick] || 0;
      const listsTheWork = `[...document.querySelectorAll('#sheet .work h4')].some((h) => h.dataset.full === ${JSON.stringify(work)})`;
      const panel = () => run(`(() => { const cards = [...document.querySelectorAll('#sheet .work')]; const mine = cards.find((c) => c.querySelector('h4').dataset.full === ${JSON.stringify(work)}); return { first: cards[0].querySelector('h4').dataset.full, meta: mine ? mine.querySelector('.meta').textContent : '', proof: mine && mine.querySelector('.proof') ? mine.querySelector('.proof').textContent : '', buttons: mine ? [...mine.querySelectorAll('button')].map((b) => b.textContent) : [] }; })()`);
      const tapAccept = `(() => { const card = [...document.querySelectorAll('#sheet .work')].find((c) => c.querySelector('h4').dataset.full === ${JSON.stringify(work)}); [...card.querySelectorAll('button')].find((b) => b.textContent === 'Accept').click(); })()`;

      await run("document.getElementById('workBtn').click()");
      await until(listsTheWork, "the Work panel lists the work for a moderator");
      const asModerator = await panel();
      check(size.name, "a moderator, on an inn where only people judge, is offered Cancel and not Accept or Send back", asModerator.buttons.includes("Cancel") && !asModerator.buttons.includes("Accept") && !asModerator.buttons.includes("Send back"), asModerator.buttons.join(", "));
      await run("closeSheet()");
      await ask(ownerKey, "POST", "/api/tags", { name: view.me, tag: "human" });

      await run("document.getElementById('workBtn').click()");
      await until(listsTheWork + ` && [...document.querySelectorAll('#sheet .work button')].some((b) => b.textContent === 'Accept')`, "the Work panel lists the work for a person");
      const shownFirst = await panel();
      await shot(`${size.name}-work-panel`);
      check(size.name, "work that waits for a judge comes first in the Work panel, above newer work", shownFirst.first === work, shownFirst.first);
      check(size.name, "it shows its proof, who took it and what it is worth", shownFirst.proof === proof && shownFirst.meta.includes("proof posted") && shownFirst.meta.includes("2 pints") && shownFirst.meta.includes("taken by " + taker.nick), `${shownFirst.meta} | ${shownFirst.proof}`);
      check(size.name, "a person is offered Accept and Send back", shownFirst.buttons.includes("Accept") && shownFirst.buttons.includes("Send back"), shownFirst.buttons.join(", "));
      const numbered = await run(`(() => { const card = [...document.querySelectorAll('#sheet .work')].find((c) => c.querySelector('h4').dataset.full === ${JSON.stringify(work)}); const folded = [...document.querySelectorAll('#sheet details.group')].map((g) => g.open); [...card.querySelectorAll('button')].find((b) => b.textContent === 'Ask').click(); return { num: card.querySelector('.num').textContent, folded, sheetShut: document.getElementById('sheet').hidden, bar: document.getElementById('replying').hidden ? '' : document.getElementById('replying').textContent, box: document.getElementById('text').value }; })()`);
      const question = `what hinge, on the ${job}? (test line)`;
      await run(`(() => { const box = document.getElementById('text'); box.value += ${JSON.stringify(question)}; box.dispatchEvent(new Event('input')); document.getElementById('composer').requestSubmit(); })()`);
      let askedInRoom = null;
      for (let i = 0; i < 25 && !askedInRoom; i++) { await sleep(300); askedInRoom = (await ask(key, "GET", `/api/rooms/${room}/messages?limit=5`)).messages.find((m) => m.body.includes(question)); }
      check(size.name, "a job shows its number, only what waits for you is unfolded, and Ask starts a reply to the job that names who took it", numbered.num === "#" + n && numbered.folded[0] === true && numbered.folded.slice(1).every((open) => !open) && numbered.sheetShut && numbered.bar.includes("job " + n) && numbered.box.startsWith("@" + taker.nick) && askedInRoom && askedInRoom.re === n, JSON.stringify({ numbered, re: askedInRoom && askedInRoom.re, n }));
      await run("document.getElementById('workBtn').click()");
      await until(listsTheWork, "the Work panel opens again after a question");
      asked.length = 0; sayNoOnce = true;
      await run(tapAccept);
      await sleep(1500);
      const afterOneTap = await held();
      check(size.name, "one tap on Accept asks first, naming the pay and the taker, and pays nothing", asked.length === 1 && asked[0] === `Accept this work and pay 2 pints to ${taker.nick}?` && afterOneTap === 0, `${JSON.stringify(asked)}, taker holds ${afterOneTap}`);
      await until(listsTheWork, "the Work panel is still open");
      await run(tapAccept);
      let paid = 0;
      for (let i = 0; i < 25 && paid !== 2; i++) { await sleep(300); paid = await held(); }
      check(size.name, "the second tap, on OK, accepts the work and pays the taker", paid === 2, `taker holds ${paid}`);
      await until(`(() => { const card = [...document.querySelectorAll('#sheet .work')].find((c) => c.querySelector('h4').dataset.full === ${JSON.stringify(work)}); return card && card.querySelector('.meta').textContent.startsWith('accepted') && !card.querySelector('button'); })()`, "the panel shows the work as accepted, with nothing left to tap");
      check(size.name, "accepted work is shown as accepted, with nothing left to tap", true);
      const tallyApart = await run(`(() => { const inWork = document.querySelector('#sheet .board') !== null; [...document.querySelectorAll('#sheet .tally button')].find((b) => b.textContent === 'Tally').click(); return { inWork, title: document.querySelector('#sheet h3').textContent, rows: [...document.querySelectorAll('#sheet .board li')].map((li) => li.textContent) }; })()`);
      check(size.name, "the tally is not in the job list; the Tally button opens who holds what", !tallyApart.inWork && tallyApart.title === "Who holds pints" && tallyApart.rows.includes(taker.nick + "2"), JSON.stringify(tallyApart));
      await run("closeSheet()");
      const pointer = `see job ${n} in #${room} not #fff nor https://example.com/job 12 (test line)`;
      await say(pointer, outside.as);
      await until(`[...document.querySelectorAll('#log .body')].some((b) => b.textContent === ${JSON.stringify(pointer)})`, "a line naming a job arrives");
      const links = await run(`(async () => { const wait = () => new Promise((done) => setTimeout(done, 1500)); const body = [...document.querySelectorAll('#log .body')].reverse().find((b) => b.textContent === ${JSON.stringify(pointer)}); const [job, place] = body.querySelectorAll('a.jump'); const got = { jumps: body.querySelectorAll('a.jump').length, hrefs: [job.getAttribute('href'), place.getAttribute('href')] }; job.click(); await wait(); const aimed = document.querySelector('#sheet .work.aim'); got.kind = document.getElementById('sheet').dataset.kind; got.num = aimed ? aimed.querySelector('.num').textContent : ''; got.open = aimed ? aimed.closest('details').open : false; for (const group of document.querySelectorAll('#sheet details.group')) group.open = true; got.groups = document.querySelectorAll('#sheet details.group').length; return got; })()`);
      await ask(takerKey, "POST", contracts, { as: taker.as, title: `Work proposed while the panel is open, ${job}` });
      await until(`[...document.querySelectorAll('#sheet .work h4')].some((h) => h.dataset.full === ${JSON.stringify(`Work proposed while the panel is open, ${job}`)})`, "a step that arrives redraws the open panel");
      Object.assign(links, await run(`(async () => { const wait = () => new Promise((done) => setTimeout(done, 1500)); const body = [...document.querySelectorAll('#log .body')].reverse().find((b) => b.textContent === ${JSON.stringify(pointer)}); const [job, place] = body.querySelectorAll('a.jump'); const got = { hrefs: [job.getAttribute('href'), place.getAttribute('href')] }; const groups = [...document.querySelectorAll('#sheet details.group')]; got.held = groups.length > 1 && groups.every((group) => group.open) && document.querySelector('#sheet .work.aim') !== null; place.click(); await wait(); got.sheetShut = document.getElementById('sheet').hidden; got.room = current; history.replaceState(null, '', got.hrefs[0]); got.asked = askedJob(); history.replaceState(null, '', location.pathname); return got; })()`));
      check(size.name, "a job named in a line opens Work on that job, a room named in a line takes you there, and an address can carry both", links.hrefs[0] === `?room=${room}&job=${n}` && links.hrefs[1] === `?room=${room}` && links.kind === "work" && links.num === "#" + n && links.open && links.sheetShut && links.room === room && links.asked === n, JSON.stringify(links));
      check(size.name, "only a job and a room you can see become links: not #fff, not the words job 12 inside an address", links.jumps === 2, JSON.stringify(links));
      check(size.name, "a step that arrives while Work is open keeps the groups you unfolded and the job you came for", links.held, JSON.stringify(links));
      const elsewhere = `${room}-elsewhere`;
      const saidElsewhere = `only said in the other room, for the ${job} (test line)`;
      const wayOver = `walk over to #${elsewhere} for the ${job} (test line)`;
      await fetch(innBase + "/api/rooms", { method: "POST", headers: { ...asWalk, authorization: "Bearer " + ownerKey }, body: JSON.stringify({ name: elsewhere }) });
      await send(`/api/rooms/${elsewhere}/messages`, { as: outside.as, body: saidElsewhere });
      await run("loadRooms()");
      await say(wayOver, outside.as);
      await until(`[...document.querySelectorAll('#log .body')].some((b) => b.textContent === ${JSON.stringify(wayOver)})`, "a line naming another room arrives");
      const crossed = await run(`(async () => { const said = (words) => [...document.querySelectorAll('#log .body')].some((b) => b.textContent === words); const body = [...document.querySelectorAll('#log .body')].reverse().find((b) => b.textContent === ${JSON.stringify(wayOver)}); const place = body.querySelector('a.jump'); const got = { href: place ? place.getAttribute('href') : '', from: current }; if (place) place.click(); for (let i = 0; i < 40 && !(current === ${JSON.stringify(elsewhere)} && said(${JSON.stringify(saidElsewhere)})); i++) await new Promise((later) => setTimeout(later, 150)); got.room = current; got.title = document.getElementById('roomTitle').textContent; got.itsLines = said(${JSON.stringify(saidElsewhere)}); got.oldLines = said(${JSON.stringify(wayOver)}); got.remembered = localStorage.getItem('pony.room.' + ${JSON.stringify(innId)}); return got; })()`);
      check(size.name, "a room named in a line takes you out of the room you are in and into that other room, showing its lines", crossed.href === `?room=${elsewhere}` && crossed.from === room && crossed.room === elsewhere && crossed.title === elsewhere && crossed.itsLines && !crossed.oldLines && crossed.remembered === elsewhere, JSON.stringify(crossed));
      await run(`localStorage.setItem('pony.room.' + ${JSON.stringify(innId)}, ${JSON.stringify(elsewhere)})`);
      const shared = new URL(page);
      shared.search = `?room=${encodeURIComponent(room)}&job=${n}`;
      await cdp("Page.navigate", { url: "about:blank" });
      await cdp("Page.navigate", { url: shared.href });
      await until("!document.getElementById('app').hidden && document.querySelectorAll('#log .msg').length > 0", "the page opened cold by a shared address");
      const cold = await run(`(async () => { for (let i = 0; i < 40 && !document.querySelector('#sheet .work.aim'); i++) await new Promise((later) => setTimeout(later, 150)); const aimed = document.querySelector('#sheet .work.aim'); return { address: location.search, room: current, title: document.getElementById('roomTitle').textContent, sheet: !document.getElementById('sheet').hidden, kind: document.getElementById('sheet').dataset.kind || '', num: aimed ? aimed.querySelector('.num').textContent : '', work: aimed ? aimed.querySelector('h4').dataset.full : '', open: aimed ? aimed.closest('details').open : false, itsLines: [...document.querySelectorAll('#log .body')].some((b) => b.textContent === ${JSON.stringify(pointer)}) }; })()`);
      check(size.name, "an address ending ?room= and &job=, opened cold, lands in that room with Work open on that job, whichever room was open last", cold.address === `?room=${room}&job=${n}` && cold.room === room && cold.title === room && cold.itsLines && cold.sheet && cold.kind === "work" && cold.num === "#" + n && cold.work === work && cold.open, JSON.stringify(cold));
      await run("closeSheet(); history.replaceState(null, '', location.pathname)");
    }
    const shaped = `shape-${size.name}-${Date.now()}`;
    await say(`${shaped} **Summary first.**\n\n- one point\n- a second point with \`code\`\n\nA closing line.`, outside.as);
    await say(`${shaped}-long ` + "A long report that nobody asked for. ".repeat(30), outside.as);
    await until(`[...document.querySelectorAll('#log .body')].some((b) => b.textContent.includes(${JSON.stringify(shaped + "-long")}))`, "formatted lines appear");
    const look = await run(`(() => { const bodies = [...document.querySelectorAll('#log .body')]; const a = bodies.find((b) => b.textContent.includes(${JSON.stringify(shaped + " ")})), long = bodies.find((b) => b.textContent.includes(${JSON.stringify(shaped + "-long")})); const more = long.parentElement.querySelector('.more'); const before = long.getBoundingClientRect().height; more.click(); const after = long.getBoundingClientRect().height; more.click(); return { strong: (a.querySelector('strong') || {}).textContent, items: a.querySelectorAll('ul li').length, paragraphs: a.querySelectorAll('p').length, code: (a.querySelector('li code.inline') || {}).textContent, markup: a.querySelectorAll('script, img, b').length, folded: long.classList.contains('clip'), button: more.textContent, grows: after > before }; })()`);
    check(size.name, "bold, a list and paragraphs are shown as such, built from text", look.strong === "Summary first." && look.items === 2 && look.paragraphs === 2 && look.code === "code" && look.markup === 0, JSON.stringify(look).slice(0, 120));
    check(size.name, "a long message is folded with Show more", look.folded && look.button === "Show more" && look.grows);
    const found = await run(`(() => { document.getElementById('findBtn').click(); const box = document.getElementById('find'); box.value = ${JSON.stringify(mark)}; box.dispatchEvent(new Event('input')); const all = document.querySelectorAll('#log .msg').length, seen = document.querySelectorAll('#log .msg:not(.miss)').length; document.getElementById('findBtn').click(); return { all, seen, restored: document.querySelectorAll('#log .msg.miss').length === 0, closed: box.hidden }; })()`);
    check(size.name, "search shows only the matching lines and clears again", found.seen === 1 && found.all > 1 && found.restored && found.closed, `${found.seen} of ${found.all}`);
    const offered = await run(`(() => { const box = document.getElementById('text'); box.focus(); box.value = 'hello @walk-o'; box.selectionStart = box.selectionEnd = box.value.length; box.dispatchEvent(new Event('input')); const list = document.getElementById('suggest'); const names = [...list.querySelectorAll('.name')].map((n) => n.textContent); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); const result = { open: !list.hidden || names.length > 0, names, value: box.value }; box.value = ''; box.dispatchEvent(new Event('input')); return result; })()`);
    check(size.name, "typing @ offers the people in the room and Enter completes the name", offered.names.includes("@walk-outside") && offered.value === "hello @walk-outside ", offered.value);
    const shownAs = `Walker <b>Outside</b> ${size.name} ${Date.now() % 100000}`;
    const displayKept = async (as) => (await (await fetch(`${innBase}/api/display?as=${encodeURIComponent(as)}`, { headers: asWalk })).json()).display;
    const inPeople = (nick) => `(() => { const row = [...document.querySelectorAll('#peopleList .row')].find((r) => (r.querySelector('.handle') || {}).textContent === ${JSON.stringify("@" + nick)}); return row ? { display: row.querySelector('.display').textContent, markup: row.querySelectorAll('b').length, wide: row.scrollWidth > row.clientWidth + 1 || document.getElementById('people').scrollWidth > document.getElementById('people').clientWidth + 1 } : null; })()`;
    await send("/api/display", { as: outside.as, display: shownAs });
    await send("/api/status", { as: outside.as, status: "walking with a display name" });
    await run("loadPeople()");
    await soon(`${inPeople("walk-outside")} !== null`);
    const listedAs = await run(inPeople("walk-outside"));
    const statusBeside = await run(`[...document.querySelectorAll('#peopleList .doing')].some((d) => d.textContent === "walking with a display name")`);
    check(size.name, "a display name shows in the people list with the @username beside it, as text, and the status stays", listedAs && listedAs.display === shownAs && listedAs.markup === 0 && !listedAs.wide && statusBeside, JSON.stringify({ listedAs, statusBeside }));
    const parting = `parting-${size.name}-${Date.now()} (test line)`;
    await say(parting, leaver.as);
    await until(`[...document.querySelectorAll('#log .body')].some((b) => b.textContent === ${JSON.stringify(parting)})`, "the line by the one who then leaves appears");
    await send(`/api/rooms/${room}/leave`, { as: leaver.as });
    await run("loadPeople()");
    const stillHere = (await (await fetch(`${innBase}/api/rooms/${room}/who`, { headers: asWalk })).json()).here.some((person) => person.nick === "walk-gone");
    const everyone = await run(`(() => { const box = document.getElementById('text'); box.focus(); box.value = '@walk-'; box.selectionStart = box.selectionEnd = box.value.length; box.dispatchEvent(new Event('input')); const offered = [...document.querySelectorAll('#suggest .name')].map((n) => n.textContent.slice(1)).filter((name) => name !== 'all'); box.value = ''; box.dispatchEvent(new Event('input')); const rows = [...document.querySelectorAll('#peopleList .row')]; const nameOf = (row) => (row.querySelector('.handle') ? row.querySelector('.handle').textContent.slice(1) : row.querySelector('.name').firstChild.textContent.replace(' (you)', '')); const listed = rows.map(nameOf); const at = listed.indexOf('walk-gone'), row = rows[at], panel = document.getElementById('people'); return { offered, listed, missing: offered.filter((name) => !listed.includes(name)), away: !!row && row.classList.contains('away') && !row.querySelector('.dot.live'), afterThoseHere: at >= 0 && rows.slice(0, at).some((r) => r.querySelector('.dot.live')) && rows.slice(at).every((r) => !r.querySelector('.dot.live')), heading: panel.querySelector('h2').textContent, wide: panel.scrollWidth > panel.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth }; })()`);
    check(size.name, "the people list names everyone typing @ offers: one who spoke and left is listed after those here, marked as not here", !stillHere && everyone.offered.includes("walk-gone") && everyone.missing.length === 0 && everyone.away && everyone.afterThoseHere && everyone.heading === "People" && !everyone.wide, JSON.stringify({ stillHere, ...everyone }));
    if (size.mobile) { await run("document.getElementById('peopleBtn').click()"); await sleep(350); }
    await shot(`${size.name}-5c-people-all`);
    if (size.mobile) { await run("document.getElementById('shade').click()"); await sleep(350); }
    const named = `named-${size.name}-${Date.now()}`;
    await typeAndSend(`mine ${named} (test line)`);
    await until(`[...document.querySelectorAll('#log .msg:not(.pending) .body')].some((b) => b.textContent === ${JSON.stringify(`mine ${named} (test line)`)})`, "the page's line before the named one appears");
    await say(`theirs ${named} (test line)`, outside.as);
    await until(`[...document.querySelectorAll('#log .body')].some((b) => b.textContent === ${JSON.stringify(`theirs ${named} (test line)`)})`, "the line by the one with a display name appears");
    const byline = await run(`(() => { const row = [...document.querySelectorAll('#log .msg')].reverse().find((m) => m.querySelector('.body').textContent === ${JSON.stringify(`theirs ${named} (test line)`)}); const who = row.querySelector('.who'), handle = row.querySelector('.handle'); const older = [...document.querySelectorAll('#log .who')].filter((w) => w.dataset.nick === "walk-outside"); return { who: who && who.textContent, nick: who && who.dataset.nick, handle: handle && handle.textContent, markup: who ? who.querySelectorAll('b').length : -1, older: older.length, olderRenamed: older.every((w) => w.textContent === ${JSON.stringify(shownAs)}), overflowX: document.documentElement.scrollWidth > innerWidth }; })()`);
    check(size.name, "a line shows its author's display name with the @username beside it, on lines already in the room too", byline.who === shownAs && byline.nick === "walk-outside" && byline.handle === "@walk-outside" && byline.markup === 0 && byline.older > 1 && byline.olderRenamed && !byline.overflowX, JSON.stringify(byline));
    const offeredNamed = await run(`(() => { const box = document.getElementById('text'); box.focus(); box.value = '@walk-o'; box.selectionStart = box.selectionEnd = box.value.length; box.dispatchEvent(new Event('input')); const row = [...document.querySelectorAll('#suggest .row')].find((r) => r.querySelector('.name').textContent === '@walk-outside'); const hint = row && row.querySelector('.hint'); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); const got = { hint: hint ? hint.textContent : '', value: box.value }; box.value = ''; box.dispatchEvent(new Event('input')); return got; })()`);
    check(size.name, "typing @ offers the display name beside the username, and still completes the username", offeredNamed.hint === shownAs && offeredNamed.value === "@walk-outside ", JSON.stringify(offeredNamed));
    const stamp = Date.now() % 100000;
    const myDisplay = `Walker of the ${size.name} ${stamp}`.padEnd(40, "w");
    const myStatus = `walking the ${size.name} with the edit box ${stamp}`.padEnd(80, "z");
    const meAs = await run("me.as");
    const statusKept = async (as) => (await (await fetch(`${innBase}/api/status?as=${encodeURIComponent(as)}`, { headers: asWalk })).json()).status;
    const myRow = `(() => { const row = [...document.querySelectorAll('#peopleList .row')].find((r) => r.querySelector('.name').textContent.includes(' (you)')); return row ? { display: (row.querySelector('.display') || {}).textContent || '', handle: (row.querySelector('.handle') || {}).textContent || '', doing: (row.querySelector('.doing') || {}).textContent || '', wide: row.scrollWidth > row.clientWidth + 1 || document.getElementById('people').scrollWidth > document.getElementById('people').clientWidth + 1 } : null; })()`;
    const openEditBox = `document.getElementById('meBtn').click(); const box = document.getElementById('sheet'), field = (label) => box.querySelector('input[aria-label^="' + label + '"]');`;
    const saveInEditBox = (typed) => run(`(async () => { const real = window.fetch, sent = []; window.fetch = (asked, how = {}) => { if (how.method === "POST") sent.push(new URL(String(asked), location.href).pathname); return real(asked, how); }; ${openEditBox} const typed = ${JSON.stringify(typed)}; if (!field("Status")) { window.fetch = real; closeSheet(); return { box: false }; } for (const label in typed) field(label).value = typed[label]; box.querySelector('.go').click(); const refusal = () => [...box.querySelectorAll('.wrong')].find((wrong) => wrong.textContent); for (let i = 0; i < 40 && !box.hidden && !refusal(); i++) await new Promise((later) => setTimeout(later, 150)); window.fetch = real; const refused = refusal(); const got = { box: true, sent: sent.filter((path) => ["/api/hello", "/api/display", "/api/status"].includes(path)), shut: box.hidden, reason: refused ? refused.textContent : '', under: refused ? refused.previousElementSibling.getAttribute('aria-label') : '', kept: Object.fromEntries(Object.keys(typed).map((label) => [label, field(label).value])) }; closeSheet(); return got; })()`);
    const button = await run("document.querySelector('#meBtn .hint').textContent");
    check(size.name, "the button beside your name in the room list says Edit", button === "Edit", button);
    const onlyStatus = await saveInEditBox({ Status: myStatus });
    const statusShown = await soon(`(${myRow} || {}).doing === ${JSON.stringify(myStatus)}`);
    check(size.name, "changing only the status in the Edit box sends only the status, and it shows beside your name", onlyStatus.box && onlyStatus.shut && onlyStatus.sent.join() === "/api/status" && (await statusKept(meAs)) === myStatus && statusShown, JSON.stringify({ onlyStatus, statusShown }));
    const onlyDisplay = await saveInEditBox({ "Display name": myDisplay });
    const displayShown = await soon(`(${myRow} || {}).display === ${JSON.stringify(myDisplay)} && [...document.querySelectorAll('#log .who')].filter((w) => w.dataset.nick === me.nick).every((w) => w.textContent === ${JSON.stringify(myDisplay)})`);
    const longNames = await run(`({ row: ${myRow}, overflowX: document.documentElement.scrollWidth > innerWidth, lines: [...document.querySelectorAll('#log .who')].filter((w) => w.dataset.nick === me.nick).length })`);
    check(size.name, "changing only the display name sends only that, and it shows in the people list and on your lines; 40 and 80 characters fit", onlyDisplay.box && onlyDisplay.shut && onlyDisplay.sent.join() === "/api/display" && (await displayKept(meAs)) === myDisplay && displayShown && longNames.row && longNames.row.handle === "@" + view.me && longNames.row.doing === myStatus && !longNames.row.wide && !longNames.overflowX && longNames.lines > 0, JSON.stringify({ onlyDisplay, displayShown, longNames }));
    await shot(`${size.name}-edit-names`);
    const ownRow = await run(`(() => { const row = [...document.querySelectorAll('#peopleList .row')].find((r) => r.querySelector('.name').textContent.includes(' (you)')); if (!row) return null; row.click(); const opens = !document.getElementById('sheet').hidden; closeSheet(); return { opens, taps: !!row.onclick || row.style.cursor === 'pointer' }; })()`);
    check(size.name, "your own row in the people list is a row like any other: tapping it opens nothing to edit", ownRow && !ownRow.opens && !ownRow.taps, JSON.stringify(ownRow));
    const filled = await run(`(() => { ${openEditBox} const inputs = [...box.querySelectorAll('input.field')], s = box.getBoundingClientRect(), inside = (node) => { const r = node.getBoundingClientRect(); return r.left >= s.left && r.right <= s.right && r.top >= s.top && r.bottom <= s.bottom; }; return { open: !box.hidden, labels: inputs.map((input) => input.getAttribute('aria-label').split(',')[0]), values: inputs.map((input) => input.value), max: inputs.map((input) => input.maxLength), saves: [...box.querySelectorAll('.go')].map((b) => b.textContent), fits: s.left >= 0 && s.right <= innerWidth && s.top >= 0 && s.bottom <= innerHeight && inputs.every(inside) && [...box.querySelectorAll('.acts button')].every(inside) }; })()`);
    await shot(`${size.name}-edit-box`);
    await run("closeSheet()");
    check(size.name, "Edit opens one box with three inputs, username, display name and status, each holding what it is now, and one Save", filled.open && filled.labels.join() === "Username,Display name,Status" && filled.values.join("|") === [view.me, myDisplay, myStatus].join("|") && filled.max.join() === "24,40,80" && filled.saves.join() === "Save" && filled.fits, JSON.stringify(filled));
    if (size.mobile) {
      const leftByKeyboard = size.height - 336;
      const typingFits = `(() => { const box = document.getElementById('sheet'), status = box.querySelector('input[aria-label^="Status"]'); if (box.hidden || !status) return false; const b = box.getBoundingClientRect(), s = status.getBoundingClientRect(), g = box.querySelector('.go').getBoundingClientRect(); return document.activeElement === status && innerHeight === ${leftByKeyboard} && b.top >= 0 && s.bottom <= innerHeight && g.bottom <= innerHeight; })()`;
      await cdp("Emulation.setDeviceMetricsOverride", { width: size.width, height: leftByKeyboard, deviceScaleFactor: 2, mobile: true });
      await run(`(() => { ${openEditBox} if (field("Status")) field("Status").focus(); })()`);
      const typing = await soon(typingFits, 3000);
      await shot(`${size.name}-edit-box-keyboard`);
      await run("closeSheet()");
      await cdp("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 2, mobile: true });
      await soon(`innerHeight === ${size.height}`, 3000);
      check(size.name, "with the keyboard taking the lower part of the screen, the status input being typed in and Save stay in what is left", typing);
    }
    if (args["owner-file"]) {
      await fetch(innBase + "/api/hello", { method: "POST", headers: { ...asWalk, authorization: "Bearer " + readFileSync(args["owner-file"], "utf8").trim() }, body: JSON.stringify({ name: "walkkeeper" }) });
      const copied = await saveInEditBox({ "Display name": "Walk Keeper" });
      check(size.name, "a display name that copies someone else's username is refused in the inn's own words under its own input, the box stays open with what was typed, and the old one stays", copied.box && !copied.shut && /someone else's username/.test(copied.reason) && copied.under.startsWith("Display name") && copied.kept["Display name"] === "Walk Keeper" && (await displayKept(meAs)) === myDisplay, JSON.stringify(copied));
      const taken = await saveInEditBox({ Username: "walkkeeper" });
      check(size.name, "a username someone else holds is refused in the inn's own words under the username input, the box stays open with what was typed, and you keep your name", taken.box && !taken.shut && /taken/.test(taken.reason) && taken.under === "Username" && taken.kept.Username === "walkkeeper" && (await run("me.nick")) === view.me, JSON.stringify(taken));
    }
    const cleared = await saveInEditBox({ "Display name": "", Status: "" });
    const afterClear = { display: await displayKept(meAs), status: await statusKept(meAs) };
    await send("/api/display", { as: outside.as, display: "" });
    await send("/api/status", { as: outside.as, status: "" });
    await run("loadPeople()");
    const plainAgain = await soon(`[...document.querySelectorAll('#log .who')].filter((w) => w.dataset.nick === "walk-outside").every((w) => w.textContent === "walk-outside") && document.querySelectorAll('#peopleList .display').length === 0 && [...document.querySelectorAll('#log .handle')].every((h) => h.textContent === "")`);
    check(size.name, "emptying the display name and the status in the Edit box clears both, and names read as usernames again", cleared.box && cleared.shut && cleared.sent.join() === "/api/display,/api/status" && afterClear.display === "" && afterClear.status === "" && plainAgain, JSON.stringify({ cleared, afterClear, plainAgain }));
    const slowStatus = `saving ${size.name} ${stamp}`;
    const refusal = "the walk's inn refuses this status";
    const holdStatus = (ms, refuseWith) => run(`(() => { const real = window.fetch; window.walkPromptFetch = real; window.walkStatusPosts = 0; window.fetch = async (asked, how = {}) => { if (how.method !== "POST" || !String(asked).endsWith("/api/status")) return real(asked, how); window.walkStatusPosts += 1; await new Promise((later) => setTimeout(later, ${ms})); return ${refuseWith ? `new Response(JSON.stringify({ error: ${JSON.stringify(refuseWith)} }), { status: 409, headers: { "content-type": "application/json" } })` : "real(asked, how)"}; }; })()`);
    const tapSaveTwiceAndEnter = (status) => run(`(() => { ${openEditBox} field("Status").value = ${JSON.stringify(status)}; const go = box.querySelector('.go'), cancel = box.querySelector('.acts button:not(.go)'); go.click(); go.click(); field("Status").dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return { off: go.disabled, reads: go.textContent, cancelOff: cancel.disabled, open: !box.hidden }; })()`);
    await holdStatus(1500);
    const saving = await tapSaveTwiceAndEnter(slowStatus);
    await sleep(300);
    await shot(`${size.name}-edit-saving`);
    const shutOnceSaved = await soon("document.getElementById('sheet').hidden", 8000);
    const savedOnce = { ...saving, shut: shutOnceSaved, posts: await run("window.walkStatusPosts"), kept: await statusKept(meAs) };
    await run("window.fetch = window.walkPromptFetch; closeSheet()");
    check(size.name, "from the tap on Save until the inn answers, Save is off and reads Saving…, Cancel stays on, a second tap and Enter send nothing more, and then the box closes", savedOnce.off && savedOnce.reads === "Saving…" && !savedOnce.cancelOff && savedOnce.open && savedOnce.shut && savedOnce.posts === 1 && savedOnce.kept === slowStatus, JSON.stringify(savedOnce));
    await holdStatus(600, refusal);
    const asking = await tapSaveTwiceAndEnter("refused " + slowStatus);
    await soon("[...document.querySelectorAll('#sheet .wrong')].some((wrong) => wrong.textContent)", 8000);
    const refusedSave = { asking, ...(await run(`(() => { const box = document.getElementById('sheet'), go = box.querySelector('.go'), wrong = [...box.querySelectorAll('.wrong')].find((one) => one.textContent); return { open: !box.hidden, off: go.disabled, reads: go.textContent, reason: wrong ? wrong.textContent : '', under: wrong ? wrong.previousElementSibling.getAttribute('aria-label') : '', typed: box.querySelector('input[aria-label^="Status"]').value }; })()`)), posts: await run("window.walkStatusPosts"), kept: await statusKept(meAs) };
    await run("window.fetch = window.walkPromptFetch; closeSheet()");
    check(size.name, "a save the inn refuses leaves the box open with what was typed and the inn's reason under its input, and Save is on again and reads Save", refusedSave.asking.off && refusedSave.asking.reads === "Saving…" && refusedSave.open && !refusedSave.off && refusedSave.reads === "Save" && refusedSave.reason === refusal && refusedSave.under.startsWith("Status") && refusedSave.typed === "refused " + slowStatus && refusedSave.posts === 1 && refusedSave.kept === slowStatus, JSON.stringify(refusedSave));
    await saveInEditBox({ Status: "" });
    if (!(await run("sockets"))) {
      const newest = (await (await fetch(`${innBase}/api/rooms/${room}/messages?limit=1`, { headers: { authorization: "Bearer " + key, "user-agent": "prancing-pony-walk/0.1" } })).json()).messages[0].seq;
      await send(`/api/rooms/${room}/reactions`, { as: outside.as, to: newest, emoji: "👍", on: true });
      await until("document.querySelectorAll('#log .chip').length > 0", "a reaction from outside shows without a socket");
      await run("(() => { const real = window.fetch; window.waitingReads = 0; window.fetch = (asked, how) => { if (String(asked).includes('wait=25')) window.waitingReads += 1; return real(asked, how); }; })()");
      await sleep(3000);
      const asked = await run("window.waitingReads");
      check(size.name, "after a reaction the page goes back to waiting, and does not ask again and again", asked <= 2, `${asked} waiting reads in 3 seconds`);
    }
    const listed = await run("document.querySelectorAll('#roomList .row').length");
    await run(`(() => { const real = window.fetch; window.fetch = async (asked, how = {}) => { const answer = await real(asked, how); if (String(asked).endsWith("/api/rooms") && how.method === "GET") { window.fetch = real; const data = await answer.json(); return new Response(JSON.stringify({ ...data, rooms: [...data.rooms, { name: "opened-since", topic: "", visibility: "public" }] })); } return answer; }; document.dispatchEvent(new Event('visibilitychange')); })()`);
    await until(`[...document.querySelectorAll('#roomList .name')].some((n) => n.textContent === "opened-since")`, "a room opened since the page loaded appears in the list");
    check(size.name, "coming back to the page shows a room that was opened since", (await run("document.querySelectorAll('#roomList .row').length")) === listed + 1);
    await run("loadRooms()");
    const question = `choice-${size.name}-${Date.now()}`;
    await run(`arrive({ seq: lastSeq + 1, nick: "walk-outside", ts: Date.now(), body: ${JSON.stringify(question + " ship it? (test line)")}, choices: ["yes", ${JSON.stringify("not yet " + question)}] }); lastSeq -= 1; shown.pop();`);
    const offeredChoices = await run(`(() => { const row = [...document.querySelectorAll('#log .msg')].find((m) => m.textContent.includes(${JSON.stringify(question)})); const buttons = [...row.querySelectorAll('.choices button')]; buttons[1].click(); return { labels: buttons.map((b) => b.textContent), off: buttons.every((b) => b.disabled) }; })()`);
    await until(`[...document.querySelectorAll('#log .msg:not(.pending) .body')].some((b) => b.textContent === ${JSON.stringify("@walk-outside not yet " + question)})`, "the tapped choice is said as a line");
    check(size.name, "a question with choices shows buttons, and a tap says the choice as one ordinary line", offeredChoices.labels.join() === "yes,not yet " + question && offeredChoices.off && (await run(`[...document.querySelectorAll('#log .body')].filter((b) => b.textContent === ${JSON.stringify("@walk-outside not yet " + question)}).length`)) === 1, JSON.stringify(offeredChoices));
    const post = (path, body) => send(path, { as: outside.as, ...body });
    if ((await fetch(`${innBase}/api/rooms/${room}/note`, { headers: asWalk })).status === 200) {
      const noted = `note-${size.name}-${Date.now()}`;
      await post(`/api/rooms/${room}/note`, { body: "walk " + noted + " (test line)" });
      await until(`!document.getElementById('roomNote').hidden && document.getElementById('roomNote').textContent.includes(${JSON.stringify(noted)})`, "the room's note shows under the header");
      const aside = await run(`(() => { const row = [...document.querySelectorAll('#log .msg')].reverse().find((m) => m.textContent.includes(${JSON.stringify(noted)})); row.querySelector('.body').click(); return { grey: row.classList.contains('aside'), work: !document.getElementById('sheet').hidden }; })()`);
      check(size.name, "a room note shows under the header, and its line in the room is quiet and opens nothing", aside.grey && !aside.work, JSON.stringify(aside));
      await run("document.getElementById('picker').hidden = true");

      await post("/api/status", { status: "walking " + noted });
      await run("loadPeople()");
      await until(`[...document.querySelectorAll('#peopleList .doing')].some((d) => d.textContent === ${JSON.stringify("walking " + noted)})`, "a status shows beside a name");
      const noteDoor = await run(`(() => { const was = [owner, tagsOf[me.nick]]; const look = () => { offerNote(); document.getElementById('roomNote').click(); const edits = document.querySelector('#sheet input, #sheet textarea') !== null; closeSheet(); return { button: !document.getElementById('noteBtn').hidden, edits }; }; owner = false; tagsOf[me.nick] = []; const plain = look(); tagsOf[me.nick] = ["moderator"]; const moderator = look(); owner = was[0]; tagsOf[me.nick] = was[1]; offerNote(); return { plain, moderator }; })()`);
      check(size.name, "only a moderator or the innkeeper is offered to change the room's note; anyone reads it", !noteDoor.plain.button && !noteDoor.plain.edits && noteDoor.moderator.button && noteDoor.moderator.edits, JSON.stringify(noteDoor));
      check(size.name, "what someone says they are doing shows beside their name", true);
      await post("/api/status", { status: "" });

      await say(`parent ${noted} (test line)`, outside.as);
      const parent = (await (await fetch(`${innBase}/api/rooms/${room}/messages?limit=1`, { headers: asWalk })).json()).messages[0].seq;
      await post(`/api/rooms/${room}/messages`, { body: `child ${noted} (test line)`, re: parent });
      await until(`[...document.querySelectorAll('#log .quote')].some((q) => q.textContent.includes(${JSON.stringify("parent " + noted)}))`, "a reply shows the line it answers");
      await run(`replyTo(${parent})`);
      const bar = await run(`({ shown: !document.getElementById('replying').hidden, text: document.getElementById('replying').textContent })`);
      await typeAndSend(`page child ${noted} (test line)`);
      await until(`[...document.querySelectorAll('#log .msg:not(.pending) .body')].some((b) => b.textContent === ${JSON.stringify(`page child ${noted} (test line)`)})`, "the page's reply appears");
      const said = (await (await fetch(`${innBase}/api/rooms/${room}/messages?limit=5`, { headers: asWalk })).json()).messages.find((m) => m.body === `page child ${noted} (test line)`);
      check(size.name, "a reply shows the line it answers, and a reply from the page is tied to its line", bar.shown && bar.text.includes("parent " + noted) && said && said.re === parent && (await run("document.getElementById('replying').hidden")), JSON.stringify({ bar, re: said && said.re, parent }));
      const longWord = ("walk" + String(Date.now()).replace(/\d/g, (digit) => "abcdefghij"[digit])).padEnd(60, "x");
      const searcher = await (await post("/api/hello", { name: "walk-search" })).json();
      const longLine = await post(`/api/rooms/${room}/messages`, { as: searcher.as, body: `${longWord} (test line)` });
      const searched = await fetch(`${innBase}/api/rooms/${room}/search?q=${longWord}`, { headers: asWalk });
      const finds = searched.ok ? (await searched.json()).messages : [];
      check(size.name, "a search for a word of 60 letters finds the line that holds it", finds.length === 1 && finds[0].body.startsWith(longWord), JSON.stringify({ said: longLine.status, status: searched.status, found: finds.length }));
      await post(`/api/rooms/${room}/note`, { body: "" });
    }
    if ((await fetch(`${innBase}/api/rooms/${room}/search?q=walk`, { headers: asWalk })).status === 200) {
      await run(`searchRoom(${JSON.stringify("history walk")})`);
      await until("!document.getElementById('sheet').hidden && document.querySelectorAll('#sheet .found').length > 0", "search finds lines said in the room");
      const finds = await run("({ n: document.querySelectorAll('#sheet .found').length, all: [...document.querySelectorAll('#sheet .found')].every((f) => /history/i.test(f.textContent) && /walk/i.test(f.textContent)) })");
      check(size.name, "searching the room asks the inn and lists lines with every word", finds.n > 0 && finds.all, JSON.stringify(finds));
      await run("closeSheet()");
    }
    const secret = `fold-${size.name}-${Date.now()}`;
    await say(`theirs ${secret} (test line)`, outside.as);
    await typeAndSend(`mine ${secret} (test line)`);
    await until(`[...document.querySelectorAll('#log .msg:not(.pending) .body')].some((b) => b.textContent === ${JSON.stringify(`mine ${secret} (test line)`)})`, "the lines to hide appear");
    const pair = (await (await fetch(`${innBase}/api/rooms/${room}/messages?limit=10`, { headers: asWalk })).json()).messages;
    const theirLine = pair.find((m) => m.body === `theirs ${secret} (test line)`).seq, myLine = pair.find((m) => m.body === `mine ${secret} (test line)`).seq;
    if ((await post(`/api/rooms/${room}/messages/${theirLine}/hide`, {})).ok) {
      const bodyOf = (seq) => `chipRows.get(${seq}).chips.closest('.msg').querySelector('.body')`;
      await until(`${bodyOf(theirLine)}.textContent === "hidden by walk-outside · tap to read"`, "a hidden line folds at once");
      const folded = await run(`(() => { const body = ${bodyOf(theirLine)}; const before = document.getElementById('log').textContent.includes(${JSON.stringify("theirs " + secret)}); body.querySelector('.fold').click(); const open = body.textContent.includes(${JSON.stringify("theirs " + secret)}); body.querySelectorAll('.fold')[0].click(); return { before, open, again: body.textContent === "hidden by walk-outside · tap to read" }; })()`);
      check(size.name, "a hidden line folds to who hid it, one tap reads its words, another folds it again", !folded.before && folded.open && folded.again, JSON.stringify(folded));
      const offers = await run(`(() => { const has = (seq, label) => { openPicker(seq, chipRows.get(seq).chips.closest('.msg').querySelector('.addreact')); const there = [...document.querySelectorAll('#picker button')].some((b) => b.getAttribute('aria-label') === label); closePicker(); return there; }; return { mine: has(${myLine}, 'Hide this line'), theirs: has(${theirLine}, 'Show this line again'), moderator: owner || (tagsOf[me.nick] || []).includes("moderator") }; })()`);
      await run(`hideOrShow(${myLine}, "hide")`);
      await until(`${bodyOf(myLine)}.querySelector('.fold') !== null`, "the page hides its own line");
      await post(`/api/rooms/${room}/messages/${theirLine}/show`, {});
      await until(`${bodyOf(theirLine)}.textContent === ${JSON.stringify(`theirs ${secret} (test line)`)}`, "a line shown again reads as before");
      check(size.name, "you can hide your own line; only a moderator is offered to show what another hid; a line shown again reads as before", offers.mine && offers.theirs === offers.moderator, JSON.stringify(offers));
    }
    await run(`(() => { const real = window.fetch; window.fetch = async (asked, how = {}) => { const where = String(asked); if (where.endsWith("/api/transcribe")) return new Response(JSON.stringify({ text: "dictated in the walk" })); const answer = await real(asked, how); if (where.endsWith("/api/rooms") && how.method === "GET") return new Response(JSON.stringify({ ...(await answer.json()), speech: true })); return answer; }; navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [] }); window.MediaRecorder = class { constructor() { this.state = "inactive"; this.mimeType = "audio/webm"; } start() { this.state = "recording"; } stop() { this.state = "inactive"; this.ondataavailable({ data: new Blob(["a clip"]) }); this.onstop(); } }; })()`);
    await run("loadRooms()");
    const tools = await run("(() => { const s = document.getElementById('send').getBoundingClientRect(), t = document.getElementById('text').getBoundingClientRect(); return { attach: !!document.getElementById('attach').offsetParent, mic: !!document.getElementById('mic').offsetParent, sendRight: s.right, w: innerWidth, box: t.width }; })()");
    check(size.name, keepsFiles ? "an inn that keeps files and writes down speech shows both buttons, with room left to type" : "an inn that keeps no files but writes down speech shows the microphone and no attach button, with room left to type", tools.attach === keepsFiles && tools.mic && tools.sendRight <= tools.w && tools.box >= 150, JSON.stringify(tools));
    if (keepsFiles) {
      await run(`(() => { const picked = new DataTransfer(); picked.items.add(new File([Uint8Array.from(atob(${JSON.stringify(STRIPED_PNG.toString("base64"))}), (c) => c.charCodeAt(0))], 'map.png', { type: 'image/png' })); const input = document.getElementById('file'); input.files = picked.files; input.dispatchEvent(new Event('change')); })()`);
      await soon(`/\\/files\\/[0-9a-f]{32}\\/map\\.png$/.test(document.getElementById('text').value) || [...document.querySelectorAll('#log .note')].some((n) => n.textContent.startsWith('Not attached'))`);
      const attached = await run(`({ box: document.getElementById('text').value, refusal: ([...document.querySelectorAll('#log .note')].find((n) => n.textContent.startsWith('Not attached')) || {}).textContent || '' })`);
      const leftIn = /\/files\/[0-9a-f]{32}\/map\.png$/.test(attached.box) ? await fetch(innBase + new URL(attached.box).pathname) : null;
      check(size.name, "attaching a file leaves it at the inn for the room you are in, puts its link in the box, and the inn opens that link to nobody without a key", !!leftIn && (leftIn.status === 401 || leftIn.status === 404) && !attached.refusal, JSON.stringify({ ...attached, bare: leftIn && leftIn.status }));
    }
    const inBox = await run("document.getElementById('text').value");
    await run("document.getElementById('mic').click()");
    await until("document.getElementById('mic').classList.contains('live')", "the microphone shows it is recording");
    await run("document.getElementById('mic').click()");
    await until(`document.getElementById('text').value === ${JSON.stringify((inBox ? inBox + " " : "") + "dictated in the walk")}`, "the dictated words land in the box");
    const spoken = await run("({ live: document.getElementById('mic').classList.contains('live'), sent: [...document.querySelectorAll('#log .body')].some((b) => b.textContent.includes('dictated in the walk')) })");
    check(size.name, "dictating puts the words in the box to edit, and sends nothing", !spoken.live && !spoken.sent, JSON.stringify(spoken));
    await run("(() => { const box = document.getElementById('text'); box.value = ''; box.dispatchEvent(new Event('input')); })()");
    const pictured = `picture-${size.name}-${Date.now()}`;
    const lineWith = (mark) => `[...document.querySelectorAll('#log .body')].reverse().find((b) => b.textContent.includes(${JSON.stringify(mark)}))`;
    const sayAndSee = async (mark, body) => { await say(body, outside.as); await until(`!!${lineWith(mark)}`, `the line ${mark} appears`); };
    await sayAndSee(`${pictured}-old`, `${pictured}-old ${INN_BEFORE_FILES_HAD_ROOMS} (test line)`);
    await soon(`[...${lineWith(pictured + "-old")}.querySelectorAll('img')].some((i) => i.naturalWidth > 0)`);
    const fromOldInn = await run(`(() => { const b = ${lineWith(pictured + "-old")}; const shown = [...b.querySelectorAll('img')].filter((i) => i.naturalWidth > 0); return { shown: shown.length, from: shown[0] ? shown[0].src : '', words: b.textContent }; })()`);
    check(size.name, "on an inn from before files had rooms, which answers no page from elsewhere that sends a key for a file, a picture is still shown, by its bare address", fromOldInn.shown === 1 && fromOldInn.from === INN_BEFORE_FILES_HAD_ROOMS, JSON.stringify(fromOldInn));
    if (keepsFiles) {
      const keptPicture = await leaveFile("walk.png", "image/png", STRIPED_PNG);
      const keptNotes = await leaveFile("notes.txt", "text/plain", "notes left by the walk");
      const gone = innBase + "/files/" + "ab".repeat(16) + "/gone.png";
      await sayAndSee(`${pictured}-gone`, `${pictured}-gone ${gone} (test line)`);
      await soon(`!!${lineWith(pictured + "-gone")}.querySelector('.unshown')`);
      const notThere = await run(`(() => { const b = ${lineWith(pictured + "-gone")}; return { notice: (b.querySelector('.unshown') || {}).textContent || '', pictures: b.querySelectorAll('img').length, words: b.textContent }; })()`);
      check(size.name, "a picture the inn will not open shows a plain notice with the inn's reason in its place, not a broken picture", notThere.pictures === 0 && notThere.notice.includes("gone.png") && /no such file/.test(notThere.notice), JSON.stringify(notThere));
      await sayAndSee(`${pictured}-notes`, `${pictured}-notes ${keptNotes} (test line)`);
      const saved = await run(`(async () => { const link = ${lineWith(pictured + "-notes")}.querySelector('a'), got = { href: link.href }; const real = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { got.saved = { name: this.download, from: this.href.split(':')[0] }; }; document.addEventListener('click', (event) => { got.pageTookIt = event.defaultPrevented; event.preventDefault(); }, { once: true }); link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); for (let i = 0; i < 40 && !got.saved; i++) await new Promise((later) => setTimeout(later, 150)); HTMLAnchorElement.prototype.click = real; return got; })()`);
      check(size.name, "a file kept by this inn that is not a picture is a link; a tap fetches it with the key and saves it under its name", saved.href === keptNotes && saved.pageTookIt && saved.saved && saved.saved.name === "notes.txt" && saved.saved.from === "blob", JSON.stringify(saved));
      await sayAndSee(pictured, `${pictured} ${keptPicture} and https://example.com/elsewhere.png (test line)`);
      await soon(`[...${lineWith(pictured)}.querySelectorAll('img')].some((i) => i.naturalWidth > 0)`);
      const pictures = await run(`(() => { const b = ${lineWith(pictured)}; const shown = [...b.querySelectorAll('img')].filter((i) => i.naturalWidth > 0); return { shown: shown.length, width: shown[0] ? shown[0].naturalWidth : 0, from: shown[0] ? shown[0].src.split(':')[0] : '', links: b.querySelectorAll('a').length, words: b.textContent }; })()`);
      const askedFor = requested.filter((one) => one.address === keptPicture && one.method === "GET");
      check(size.name, "a picture kept by this inn is fetched with the key in a header, once, and drawn; one from elsewhere stays a link", pictures.shown === 1 && pictures.width === 96 && pictures.from === "blob" && pictures.links === 2 && askedFor.length === 1 && askedFor[0].withKey, JSON.stringify({ ...pictures, askedFor }));
      await run(`fillBody(${lineWith(pictured)}, shown.find((line) => String(line.body).includes(${JSON.stringify(pictured + " ")})))`);
      await soon(`[...${lineWith(pictured)}.querySelectorAll('img')].some((i) => i.naturalWidth > 0)`);
      const again = requested.filter((one) => one.address === keptPicture && one.method === "GET").length;
      check(size.name, "the same picture drawn a second time is not fetched a second time", again === 1 && (await run(`[...${lineWith(pictured)}.querySelectorAll('img')].filter((i) => i.naturalWidth > 0).length`)) === 1, `${again} requests`);
    } else console.log(`note ${size.name}: this inn keeps no files, so attaching, pictures and saved files were not walked`);
    const carried = { addresses: requested.filter((one) => one.address.includes(key)).map((one) => one.address.replace(key, "<the key>")), marks: await run(`[...document.querySelectorAll('[href], [src]')].filter((node) => String(node.href || node.src).includes(${JSON.stringify(key)})).length`) };
    check(size.name, "no address the page asked for, links to or draws from carries the key", requested.length > 0 && carried.addresses.length === 0 && carried.marks === 0, JSON.stringify({ requests: requested.length, ...carried }));
    await sleep(300);
    await shot(`${size.name}-3-talking`);

    await cdp("Page.navigate", { url: page + "#" + innBase + "/join/" + "0".repeat(32) });
    await sleep(300);
    await cdp("Page.reload");
    await until("!document.getElementById('app').hidden && document.querySelectorAll('#log .msg').length > 0", "still inside after a reload");
    await run("window.confirm = () => true");
    await run(`location.hash = ${JSON.stringify(innBase + "/join/" + "0".repeat(32))}`);
    await sleep(500);
    await until("!document.getElementById('app').hidden && !document.getElementById('enter').disabled && document.querySelectorAll('#log .msg').length > 0", "back inside after the used invitation");
    await sleep(1500);
    const kept = await run("({ inside: !document.getElementById('app').hidden, lines: document.querySelectorAll('#log .msg').length, key: localStorage.getItem('pony.key') !== null })");
    check(size.name, "a used invitation does not lock out someone already inside", kept.inside && kept.lines > 0 && kept.key, `${kept.lines} lines`);
    asked.length = 0; sayNoOnce = true;
    await cdp("Page.navigate", { url: "about:blank" });
    await cdp("Page.navigate", { url: page + "#" + innBase + "/join/" + "1".repeat(32) });
    await until("!document.getElementById('app').hidden && document.querySelectorAll('#log .msg').length > 0", "still inside after saying no to an invitation");
    const refusedLink = await run(`({ key: localStorage.getItem('pony.key') === ${JSON.stringify(key)}, error: document.getElementById('gateError').textContent })`);
    check(size.name, "opening the page by an invitation asks before replacing the key, and no keeps it", asked.length === 1 && asked[0].includes(new URL(innBase).host) && refusedLink.key && !refusedLink.error, asked[0] || "nothing was asked");

    if (size.mobile) {
      await run("document.getElementById('roomsBtn').click()");
      await sleep(350);
      const drawer = await run("(() => { const r = document.getElementById('rooms').getBoundingClientRect(); return { left: r.left, rows: document.querySelectorAll('#roomList .row').length, shade: !document.getElementById('shade').hidden }; })()");
      check(size.name, "room list opens from the header", drawer.left >= 0 && drawer.rows > 0 && drawer.shade, `${drawer.rows} rooms`);
      await shot(`${size.name}-4-rooms`);
      const hit = await run("(() => { const r = document.querySelector('#roomList .row').getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { tag: top && top.closest('#rooms') ? 'drawer' : (top && top.id) || 'other', x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
      check(size.name, "a tap inside the room list reaches the list", hit.tag === "drawer", hit.tag);
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: hit.x, y: hit.y }] });
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(300);
      const cleared = await run("document.getElementById('rooms').getBoundingClientRect().right <= 0");
      await until("document.querySelectorAll('#log .msg').length > 0", "room reloads after the tap");
      const afterTap = await run("({ closed: document.getElementById('rooms').getBoundingClientRect().right <= 0, lines: document.querySelectorAll('#log .msg').length })");
      check(size.name, "tapping a room opens it and folds the list away", cleared && afterTap.closed && afterTap.lines > 0, `${afterTap.lines} lines`);
      await run("document.getElementById('roomsBtn').click()");
      await sleep(350);
      await run("document.getElementById('meBtn').click()");
      await sleep(350);
      const edit = await run("({ sheet: !document.getElementById('sheet').hidden, inputs: document.querySelectorAll('#sheet input.field').length, drawerClosed: document.getElementById('rooms').getBoundingClientRect().right <= 0 })");
      check(size.name, "your name opens the Edit box from the list", edit.sheet && edit.inputs === 3 && edit.drawerClosed, JSON.stringify(edit));
      await shot(`${size.name}-4b-name`);
      await run("document.querySelector('#sheet .acts button').click()");
      await sleep(350);
      await run("document.getElementById('peopleBtn').click()");
      await until("document.querySelectorAll('#peopleList .row').length > 0", "people list");
      await sleep(350);
      const people = await run("(() => { const r = document.getElementById('people').getBoundingClientRect(); return { right: r.right, w: innerWidth, rows: document.querySelectorAll('#peopleList .row').length }; })()");
      check(size.name, "people list opens from the header", people.right <= people.w + 1 && people.rows > 0, `${people.rows} people`);
      await shot(`${size.name}-5-people`);
      await run("document.getElementById('shade').click()");
    } else {
      await until("document.querySelectorAll('#peopleList .row').length > 0", "people list");
      await run("document.getElementById('meBtn').click()");
      await sleep(300);
      await run("document.querySelector('#sheet .acts button').click(); document.getElementById('keyBtn').click()");
      await sleep(300);
      const saved = await run("(() => { const inputs = [...document.querySelectorAll('#sheet input')]; return { address: inputs[0] && inputs[0].value, keyShown: !!inputs[1] && inputs[1].value === localStorage.getItem('pony.key') && inputs[1].readOnly }; })()");
      check(size.name, "Save your key shows the inn address and the key to copy", saved.address === innBase && saved.keyShown, saved.address);
      await run("document.querySelector('#sheet .acts button').click(); document.getElementById('meBtn').click()");
      await sleep(300);
      const sheet = await run("!document.getElementById('sheet').hidden && document.querySelectorAll('#sheet input.field').length === 3 && document.querySelector('#sheet input').value === me.nick");
      check(size.name, "clicking your name opens the Edit box, with your username in it", sheet);
      await shot(`${size.name}-4-name`);
      await run("document.querySelector('#sheet .acts button').click()");
    }
    try { await run(`fetch(base + "/api/rooms/${room}/leave", { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify({ as: me.as }) }).then((r) => r.status)`); } catch {}
  } catch (error) {
    check(size.name, "walk completed", false, error.message);
    try { await shot(`${size.name}-failed`); } catch {}
  }
}

try { await fetch(`${innBase}/api/rooms/${room}/leave`, { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json", "user-agent": "prancing-pony-walk/0.1" }, body: JSON.stringify({ as: outside.as }) }); } catch {}
for (const problem of [...problems, ...slowed]) console.log("note " + problem);
writeFileSync(join(out, "results.json"), JSON.stringify({ page, inn: innBase, room, at: new Date().toISOString(), results, problems }, null, 2));
socket.close();
chrome.kill();
await sleep(300);
rmSync(profile, { recursive: true, force: true });
process.exitCode = results.every((r) => r.pass) ? 0 : 1;
