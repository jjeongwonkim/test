import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import worker from "./worker.js";

const wrangler = "node_modules/wrangler/bin/wrangler.js";
const testEnv = { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", CI: "true" };
const fixtureToken = "local-test-fixture-api-token-00000000";
const auth = { Authorization: `Bearer ${fixtureToken}` };
const browser = { "User-Agent": "Mozilla/5.0", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };

test("Worker returns the article redirect while the click write is pending", { timeout: 1000 }, async () => {
  const destination = "https://example.com/article";
  const token = randomUUID();
  const write = Promise.withResolvers();
  const scheduled = [];
  const db = {
    prepare(statement) {
      assert.match(statement, /SELECT destination|INSERT INTO events/);
      return {
        bind(boundToken) {
          assert.equal(boundToken, token);
          return { first: async () => ({ destination }), run: () => write.promise };
        },
      };
    },
  };
  const response = await worker.fetch(new Request(`https://relay.example/r/${token}`, { headers: browser }),
    { DB: db }, { waitUntil: (promise) => scheduled.push(promise) });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), destination);
  assert.equal(scheduled.length, 1);
  write.resolve();
  await scheduled[0];
});

async function localWorker(t) {
  const storage = await mkdtemp(join(tmpdir(), "relay-worker-"));
  t.after(() => rm(storage, { recursive: true, force: true }));
  execFileSync(process.execPath, [wrangler, "d1", "migrations", "apply", "DB", "--local", "--persist-to", storage], {
    env: testEnv,
  });
  const child = spawn(process.execPath, [
    wrangler, "dev", "--ip", "127.0.0.1", "--port", "0", "--persist-to", storage,
    "--var", `RELAY_API_TOKEN:${fixtureToken}`,
  ], { env: testEnv, stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  return await new Promise((resolve, reject) => {
    let output = "";
    const wait = setTimeout(() => reject(new Error(`Worker did not start: ${output}`)), 20_000);
    child.once("error", (cause) => { clearTimeout(wait); reject(cause); });
    child.once("exit", () => { clearTimeout(wait); reject(new Error(`Worker stopped: ${output}`)); });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        output += chunk;
        const match = /Ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
        if (match) {
          clearTimeout(wait);
          resolve(match[1]);
        }
      });
    }
  });
}

test("Worker records clicks and one open per token, protects feed, and never changes a registered destination", async (t) => {
  const host = await localWorker(t);
  const request = (path, { body, ...options } = {}) => new Promise((resolve, reject) => {
    const outgoing = httpRequest(host + path, options, (incoming) => {
      const chunks = [];
      incoming.on("data", (chunk) => chunks.push(chunk));
      incoming.on("error", reject);
      incoming.on("end", () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, {
        status: incoming.statusCode,
        headers: incoming.headers,
      })));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
  const click = randomUUID();
  const open = randomUUID();
  const another = randomUUID();
  const original = "https://example.com/article";
  const targets = [{ token: click, destination: original }, { token: open }];
  const register = (targets, headers = auth) => request("/v1/targets", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ targets }),
  });

  assert.equal((await request("/health")).status, 200);
  assert.equal((await register(targets, {})).status, 401);
  assert.equal((await register(targets)).status, 204);
  assert.equal((await register(targets)).status, 204);
  assert.equal((await register([{ token: another, destination: original }, { token: click, destination: "https://other.example/" }])).status, 409);
  assert.equal((await register([{ token: another, destination: "javascript:alert(1)" }])).status, 422);
  assert.equal((await request(`/r/${another}`)).status, 404);
  assert.equal((await request(`/r/${click}`, { method: "HEAD", headers: browser })).status, 302);
  assert.equal((await request(`/r/${click}`, { headers: { "User-Agent": "Mozilla/5.0 scanner" } })).status, 302);
  for (let i = 0; i < 2; i++) {
    const redirected = await request(`/r/${click}`, { headers: browser });
    assert.equal(redirected.status, 302);
    assert.equal(redirected.headers.get("Location"), original);
  }

  assert.equal((await request(`/o/${open}.gif`, { method: "HEAD" })).status, 200);
  for (const token of [open, open, click, randomUUID()]) {
    const pixel = await request(`/o/${token}.gif`);
    assert.equal(pixel.headers.get("Content-Type"), "image/gif");
    assert.equal((await pixel.text()).slice(0, 3), "GIF");
  }
  assert.equal((await request("/v1/events")).status, 401);
  assert.equal((await request("/v1/events?limit=501", { headers: auth })).status, 422);
  let events;
  const deadline = Date.now() + 2000;
  do {
    ({ events } = await (await request("/v1/events", { headers: auth })).json());
    if (events.length === 3) break;
    await delay(50);
  } while (Date.now() < deadline);
  assert.deepEqual(events.map(({ kind, token }) => [kind, token]), [["click", click], ["click", click], ["open", open]]);
  const after = await (await request(`/v1/events?after=${events[1].id}`, { headers: auth })).json();
  assert.deepEqual(after.events, events.slice(2));
});
