import test from "node:test";
import assert from "node:assert/strict";
import { makeMessage, notifyConfigured } from "../scripts/notify-ci.mjs";

test("safe message includes run details", () => {
  const msg = makeMessage({ status: "failure", branch: "feature/test", commit: "123456789", runUrl: "https://github.com/example/runs/1" });
  assert.match(msg, /FAILED/);
  assert.match(msg, /1234567/);
  assert.match(msg, /feature\/test/);
});
test("no destinations never sends", async () => {
  const result = await notifyConfigured({ env: {}, fetchImpl: () => { throw new Error("unexpected network"); } });
  assert.equal(result[0], "No notification destinations configured");
});
test("two configured destinations receive structured non-mention notifications", async () => {
  const calls = [];
  const env = { TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_CHAT_ID: "123", DISCORD_WEBHOOK_URL: "https://discord.example/webhook", CI_STATUS: "success", CI_BRANCH: "master", CI_COMMIT: "abcdefabcdef" };
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const result = await notifyConfigured({ env, fetchImpl });
  assert.equal(result.length, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body.allowed_mentions, { parse: [] });
  assert.equal(calls[0].body.chat_id, "123");
});
test("HTTP errors fail the delivery check", async () => {
  await assert.rejects(() => notifyConfigured({
    env: { DISCORD_WEBHOOK_URL: "https://discord.example/webhook" },
    fetchImpl: async () => ({ ok: false, status: 403 }),
  }), /configured notifications failed/);
});
