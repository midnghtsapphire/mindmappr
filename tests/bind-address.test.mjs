// Starts the real server twice: once with BIND_ADDRESS=127.0.0.1 (must refuse
// connections that arrive on the machine's other network address) and once
// without it (must keep listening on all addresses, as the Docker / DigitalOcean
// deployment needs).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function externalAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return null;
}

function tryConnect(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(2000);
    socket.on("connect", () => { socket.destroy(); resolve("open"); });
    socket.on("timeout", () => { socket.destroy(); resolve("timeout"); });
    socket.on("error", (err) => resolve(err.code || "error"));
  });
}

async function withServer(port, bindAddress, fn) {
  const env = { ...process.env, PORT: String(port), LLM_API_KEY: "test-key", NODE_ENV: "test" };
  // Never let a test server talk to real chat apps.
  delete env.TELEGRAM_BOT_TOKEN;
  delete env.TELEGRAM_CHAT_ID;
  delete env.DISCORD_BOT_TOKEN;
  if (bindAddress === undefined) delete env.BIND_ADDRESS;
  else env.BIND_ADDRESS = bindAddress;
  const child = spawn("node", ["server.mjs"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start in 20s: ${out.slice(0, 300)}`)), 20000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
      if (out.includes("running on port")) { clearTimeout(timer); resolve(out); }
    });
    child.stderr.on("data", (chunk) => { out += chunk.toString(); });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`server exited early (${code}): ${out.slice(0, 300)}`)); });
  });
  try {
    const banner = await ready;
    await fn(banner);
  } finally {
    child.removeAllListeners("exit");
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      child.on("exit", resolve);
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } resolve(); }, 3000);
    });
  }
}

test("BIND_ADDRESS=127.0.0.1 listens on this computer only", async (t) => {
  const outside = externalAddress();
  await withServer(13006, "127.0.0.1", async (banner) => {
    assert.match(banner, /bound to 127\.0\.0\.1/);
    assert.equal(await tryConnect("127.0.0.1", 13006), "open");
    if (!outside) return t.diagnostic("no non-loopback IPv4 address here; skipped the outside check");
    assert.equal(await tryConnect(outside, 13006), "ECONNREFUSED");
  });
});

test("without BIND_ADDRESS the server still listens on all addresses", async (t) => {
  const outside = externalAddress();
  await withServer(13007, undefined, async (banner) => {
    assert.doesNotMatch(banner, /bound to/);
    assert.equal(await tryConnect("127.0.0.1", 13007), "open");
    if (!outside) return t.diagnostic("no non-loopback IPv4 address here; skipped the outside check");
    assert.equal(await tryConnect(outside, 13007), "open");
  });
});
