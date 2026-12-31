// CI notifications only: configured destinations, no broadcasts to arbitrary channels.
// Never print tokens, webhook URLs, or payment/account information.
import { pathToFileURL } from "node:url";

export function makeMessage({ status, branch, commit, runUrl }) {
  const result = status === "success" ? "PASSED" : "FAILED";
  const shortCommit = (commit || "unknown").slice(0, 7);
  return `MindMappr CI ${result}\nBranch: ${branch || "unknown"}\nCommit: ${shortCommit}\nDetails: ${runUrl || "unavailable"}`;
}

export async function notifyConfigured({ env = process.env, fetchImpl = fetch } = {}) {
  const telegramToken = env.TELEGRAM_BOT_TOKEN;
  const telegramChat = env.TELEGRAM_CHAT_ID;
  const discordWebhook = env.DISCORD_WEBHOOK_URL;
  const message = makeMessage({
    status: env.CI_STATUS,
    branch: env.CI_BRANCH,
    commit: env.CI_COMMIT,
    runUrl: env.CI_RUN_URL,
  });
  const jobs = [];
  if (telegramToken && telegramChat) {
    jobs.push((async () => {
      const response = await fetchImpl(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: telegramChat, text: message }),
      });
      if (!response.ok) throw new Error(`Telegram HTTP ${response.status}`);
      const body = await response.json();
      if (body.ok !== true) throw new Error("Telegram rejected message");
      return "Telegram: delivered";
    })());
  }
  if (discordWebhook) {
    jobs.push((async () => {
      const response = await fetchImpl(discordWebhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } }),
      });
      if (!response.ok) throw new Error(`Discord HTTP ${response.status}`);
      return "Discord: accepted";
    })());
  }
  if (!jobs.length) return ["No notification destinations configured"];
  const results = await Promise.allSettled(jobs);
  const failures = results.filter((r) => r.status === "rejected");
  if (failures.length) {
    throw new Error(`${failures.length} of ${jobs.length} configured notifications failed`);
  }
  return results.map((r) => r.value);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  notifyConfigured().then(
    (lines) => lines.forEach((line) => console.log(line)),
    (error) => { console.error(error.message); process.exitCode = 1; },
  );
}
