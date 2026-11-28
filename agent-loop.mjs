// Shared multi-step tool loop for OpenAI-compatible chat completions.
// Native tool_calls are preferred. TOOL: lines, <tool_call>, and <task_plan>
// still run when a model only returns text.

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_MAX_OUTPUT_CHARS = 8000;

export const CONFIRM_REQUIRED_TOOLS = [
  "github_merge_pr",
  "do_restart_app",
  "send_email",
  "send_slack",
  "discord_send_message",
  "stripe_create_invoice",
];

const CONFIRM_PATTERNS = {
  github_merge_pr: /\bmerge\b/i,
  do_restart_app: /\b(restart|redeploy)\b/i,
  send_email: /\b(e-?mail|mail)\b/i,
  send_slack: /\bslack\b/i,
  discord_send_message: /\bdiscord\b/i,
  stripe_create_invoice: /\b(stripe|invoice)\b/i,
};

const ARRAY_PARAMS = new Set(["headers", "rows", "sections", "sheets", "items", "permissions"]);
const OBJECT_PARAMS = new Set(["fields"]);
const BOOLEAN_PARAMS = new Set(["private", "auto_register", "auto_load", "loaded_only"]);
const NUMBER_PARAMS = new Set(["width", "height", "numResults", "maxResults", "limit", "pr_number"]);

function clamp(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function jsonType(name) {
  if (ARRAY_PARAMS.has(name)) return "array";
  if (OBJECT_PARAMS.has(name)) return "object";
  if (BOOLEAN_PARAMS.has(name)) return "boolean";
  if (NUMBER_PARAMS.has(name)) return "number";
  return "string";
}

export function registryToTools(registry) {
  return Object.entries(registry || {}).map(([name, info]) => {
    const properties = {};
    const required = [];
    for (const raw of info?.params || []) {
      const optional = String(raw).endsWith("?");
      const key = String(raw).replace(/\?$/, "");
      if (!key) continue;
      properties[key] = { type: jsonType(key), description: key };
      if (!optional) required.push(key);
    }
    const parameters = { type: "object", properties };
    if (required.length > 0) parameters.required = required;
    return {
      type: "function",
      function: {
        name,
        description: info?.description || name,
        parameters,
      },
    };
  });
}

export function prepareArgs(name, args) {
  const clean = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {};
  delete clean.confirm;
  delete clean._positional;
  if (name === "github_create_pr" && !clean.head && clean.branch) clean.head = clean.branch;
  return clean;
}

export function prerequisiteError(name, args) {
  const params = args || {};
  if (name === "discord_send_message" && !params.channelId) {
    return {
      success: false,
      error: "channelId is required.",
      missing: "channelId",
      hint: "call discord_list_channels first",
    };
  }
  if (name === "stripe_create_invoice" && !params.customer_id) {
    return {
      success: false,
      error: "customer_id is required.",
      missing: "customer_id",
      hint: "call stripe_list_customers first",
    };
  }
  if (name === "github_create_pr" && !params.head) {
    return {
      success: false,
      error: "A branch is required to open a pull request.",
      missing: "head",
      hint: "Push a branch first, then call github_create_pr with head set to that branch name.",
    };
  }
  if (name === "upload_to_drive" && !params.filename) {
    return {
      success: false,
      error: "filename is required.",
      missing: "filename",
      hint: "Create the file first, then call upload_to_drive with that filename.",
    };
  }
  if (name === "execute_skill" && !params.skill_id && !params.name) {
    return {
      success: false,
      error: "skill_id is required.",
      missing: "skill_id",
      hint: "call load_skill first",
    };
  }
  return null;
}

export function latestUserText(messages) {
  const users = (messages || []).filter((message) => message && message.role === "user" && typeof message.content === "string");
  return users.length ? users[users.length - 1].content : "";
}

export function userAskedForTool(name, messages) {
  const pattern = CONFIRM_PATTERNS[name];
  if (!pattern) return true;
  return pattern.test(latestUserText(messages));
}

export function truncateToolOutput(value, maxChars = DEFAULT_MAX_OUTPUT_CHARS) {
  const limit = clamp(maxChars, DEFAULT_MAX_OUTPUT_CHARS, 200, 100000);
  let text;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value); }
    catch { text = String(value); }
  }
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} characters]`;
}

function parseArguments(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try { return JSON.parse(raw); }
  catch { return { input: raw }; }
}

function parseToolLine(rest) {
  const colon = rest.indexOf(":");
  if (colon === -1) {
    const name = rest.trim();
    return name ? { name, args: {} } : null;
  }
  const name = rest.slice(0, colon).trim();
  if (!name) return null;
  const rawArgs = rest.slice(colon + 1).trim();
  if (!rawArgs) return { name, args: {} };
  if (rawArgs.startsWith("{") || rawArgs.startsWith("[")) {
    return { name, args: parseArguments(rawArgs) };
  }
  return { name, args: { _positional: rawArgs.split(":").map((part) => part.trim()) } };
}

// Small local models (Gemma 3 has no tool-call tokens) often write a tool call
// as text and get the wrapper wrong: the closing tag is missing or cut off, the
// JSON sits in a code fence, uses name/arguments instead of tool/params, or has
// words after it. These helpers read all of those. They only accept a COMPLETE
// JSON object; a call cut off in the middle of its arguments is never guessed.
const TOOL_NAME_KEYS = ["tool", "name", "tool_name", "function"];
const TOOL_ARG_KEYS = ["params", "arguments", "parameters", "args", "input"];
const MAX_SCAN_CHARS = 200000;

// First complete JSON object in `text` that parses, or null.
function firstJsonObject(text, from = 0) {
  const limit = Math.min(text.length, from + MAX_SCAN_CHARS);
  let start = text.indexOf("{", from);
  while (start !== -1 && start < limit) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < limit; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            return { value: JSON.parse(text.slice(start, i + 1)), end: i + 1 };
          } catch { break; }
        }
      }
    }
    start = text.indexOf("{", start + 1);
  }
  return null;
}

// Turn a parsed object into { name, args }, or null when it is not a tool call.
// `loose` is for JSON found outside a <tool_call> tag. There we also need the
// shape of a call (a "tool" key, or a name plus arguments) so ordinary JSON in
// an answer is not run as a tool.
function callFromObject(obj, { loose = false } = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  let name = "";
  let nameKey = "";
  for (const key of TOOL_NAME_KEYS) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) { name = value.trim(); nameKey = key; break; }
    if (key === "function" && value && typeof value === "object" && typeof value.name === "string" && value.name.trim()) {
      return callFromObject(value, { loose });
    }
  }
  if (!name) return null;
  const argKey = TOOL_ARG_KEYS.find((key) => obj[key] !== undefined);
  if (loose && nameKey !== "tool" && !argKey) return null;
  const raw = argKey ? obj[argKey] : {};
  const args = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw
    : (typeof raw === "string" ? parseArguments(raw) : {});
  return { name, args: args && typeof args === "object" && !Array.isArray(args) ? args : { input: args } };
}

function stripFence(text) {
  const fenced = text.match(/^\s*```[a-zA-Z_]*\s*([\s\S]*?)(?:```|$)/);
  return fenced ? fenced[1] : text;
}

// Reads tool calls written as text. Order of attempts:
//   1. <tool_call>...</tool_call>, also when the closing tag is missing or cut off
//   2. JSON inside a code fence (json, tool_code, tool_call or plain)
//   3. a reply that is just a JSON tool call, with or without words after it
// A later step only runs when an earlier step found nothing.
function parseTaggedToolCalls(text) {
  const calls = [];
  const openRe = /<tool_call>/gi;
  const opens = [];
  let open;
  while ((open = openRe.exec(text))) opens.push(open.index + open[0].length);
  opens.forEach((from, index) => {
    const nextOpen = index + 1 < opens.length ? opens[index + 1] - "<tool_call>".length : text.length;
    const closeAt = text.slice(from, nextOpen).search(/<\/tool_call>/i);
    const region = text.slice(from, closeAt === -1 ? nextOpen : from + closeAt);
    const found = firstJsonObject(stripFence(region));
    const call = found && callFromObject(found.value);
    if (call) calls.push(call);
  });
  return calls;
}

function parseFencedToolCalls(text) {
  const calls = [];
  const fenceRe = /```[a-zA-Z_]*\s*([\s\S]*?)```/g;
  let match;
  while ((match = fenceRe.exec(text))) {
    const found = firstJsonObject(match[1]);
    const call = found && callFromObject(found.value, { loose: true });
    if (call) calls.push(call);
  }
  return calls;
}

function parseBareToolCall(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return [];
  const found = firstJsonObject(trimmed);
  const call = found && callFromObject(found.value, { loose: true });
  return call ? [call] : [];
}

export function parseTextToolCalls(text) {
  const calls = [];
  let plan = null;
  if (typeof text !== "string" || !text.trim()) return { calls, plan };
  let tagged = parseTaggedToolCalls(text);
  if (tagged.length === 0) tagged = parseFencedToolCalls(text);
  if (tagged.length === 0) tagged = parseBareToolCall(text);
  calls.push(...tagged);
  const planMatch = text.match(/<task_plan>([\s\S]*?)<\/task_plan>/);
  if (planMatch) {
    try {
      const parsed = JSON.parse(planMatch[1].trim());
      if (Array.isArray(parsed)) plan = parsed;
    } catch { /* skip a malformed plan */ }
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("TOOL:")) continue;
    const parsed = parseToolLine(trimmed.slice(5));
    if (parsed) calls.push(parsed);
  }
  return { calls, plan };
}

function normalizeNativeCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.map((call, index) => {
    const fn = call && call.function ? call.function : {};
    const name = fn.name || call.name || "";
    const rawArgs = fn.arguments !== undefined ? fn.arguments : call.arguments;
    return {
      id: (call && call.id) || `call_${index}_${name || "tool"}`,
      type: "function",
      function: {
        name,
        arguments: typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs || {}),
      },
    };
  }).filter((call) => call.function.name);
}

function resolvePlanParams(params, prior) {
  let raw = JSON.stringify(params || {});
  for (const [key, value] of Object.entries(prior)) {
    if (!value || typeof value !== "object") continue;
    if (value.file) raw = raw.split(`{{${key}.file}}`).join(String(value.file));
    if (value.output !== undefined && value.output !== null) {
      raw = raw.split(`{{${key}.output}}`).join(String(value.output));
    }
  }
  try { return JSON.parse(raw); }
  catch { return params || {}; }
}

function addUsage(total, usage) {
  if (!usage) return;
  total.prompt_tokens += usage.prompt_tokens || 0;
  total.completion_tokens += usage.completion_tokens || 0;
}

function isToolsUnsupported(err) {
  const status = err && err.status;
  if (status && status !== 400 && status !== 422) return false;
  const text = `${err && err.message ? err.message : ""} ${err && err.body ? err.body : ""}`.toLowerCase();
  return /tool|function.?call|unsupported/.test(text);
}

function formatToolFeedback(items, maxChars) {
  const lines = ["Tool results:"];
  items.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.name}: ${truncateToolOutput(item.result, maxChars)}`);
  });
  lines.push("");
  lines.push("Use these results. Call another tool if you still need one, or answer the user.");
  return lines.join("\n");
}

function limitText(stopReason, trace, maxChars) {
  const why = stopReason === "timeout"
    ? "I stopped because this took too long."
    : stopReason === "repeat"
      ? "I stopped because the same tool was requested with the same arguments again."
      : "I stopped after the tool step limit.";
  const last = trace[trace.length - 1];
  if (!last) return why;
  return `${why}\n\nLast tool (${last.tool}): ${truncateToolOutput(last.result, Math.min(maxChars, 2000))}`;
}

// Compare tool calls so a model that asks for the same work again does not loop.
function stableJson(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value === undefined) return "null";
  try { return JSON.stringify(value); }
  catch { return "null"; }
}

function callKey(name, args) {
  const clean = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  return `${String(name || "")}:${stableJson(clean)}`;
}

function findPriorCall(trace, name, args) {
  const key = callKey(name, args);
  return trace.find((row) => callKey(row.tool, row.args) === key) || null;
}

export async function runAgentLoop(options = {}) {
  if (typeof options.chat !== "function") throw new Error("runAgentLoop requires a chat function.");
  const messages = Array.isArray(options.messages) ? options.messages.map((message) => ({ ...message })) : [];
  const originalMessages = messages.map((message) => ({ ...message }));
  const tools = Array.isArray(options.tools) ? options.tools : [];
  const executeTool = options.executeTool;
  // Audrey asked on 2026-11-28 to turn the multi-step loop back on, capped at
  // 8 steps, with a guard so the same tool plus the same arguments is not run again.
  const maxSteps = clamp(options.maxSteps, DEFAULT_MAX_STEPS, 1, 32);
  const deadline = Date.now() + clamp(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1000, 600000);
  const maxOutputChars = clamp(options.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS, 200, 100000);
  const confirmRequired = new Set(Array.isArray(options.confirmRequired) ? options.confirmRequired : CONFIRM_REQUIRED_TOOLS);
  const userConfirmed = options.userConfirmed;
  const trace = [];
  const usage = { prompt_tokens: 0, completion_tokens: 0 };
  let steps = 0;
  let nativeTools = tools.length > 0 && options.nativeTools !== false;
  let stopReason = "final";

  const toolAllowed = (name) => {
    if (userConfirmed === true) return true;
    if (userConfirmed === false) return false;
    return userAskedForTool(name, originalMessages);
  };

  const expandArgs = (name, args) => {
    const source = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {};
    if (Array.isArray(source._positional)) {
      const positional = source._positional;
      delete source._positional;
      const bound = typeof options.bindArgs === "function" ? options.bindArgs(name, positional) : {};
      return prepareArgs(name, { ...bound, ...source });
    }
    return prepareArgs(name, source);
  };

  const invokeOne = async (name, rawArgs) => {
    const args = expandArgs(name, rawArgs);
    const missing = prerequisiteError(name, args);
    if (missing) return { name, args, result: missing };
    if (confirmRequired.has(name) && !toolAllowed(name)) {
      return {
        name,
        args,
        result: {
          success: false,
          error: `${name} needs confirmation and was not run.`,
          confirmRequired: true,
          hint: "This action only runs when the latest user message asks for it. Tell the user what will happen and wait for a message that names the send, merge, restart, or invoice.",
        },
      };
    }
    if (typeof executeTool !== "function") {
      return { name, args, result: { success: false, error: `No executor for ${name}.` } };
    }
    try {
      const result = await executeTool(name, args);
      return { name, args, result: result === undefined ? { success: false, error: "Tool returned no result." } : result };
    } catch (err) {
      return { name, args, result: { success: false, error: err.message || String(err) } };
    }
  };

  const record = (outcome, extra) => {
    trace.push({ step: steps, tool: outcome.name, args: outcome.args, result: outcome.result, ...extra });
  };

  const answerAfterRepeat = async (repeats = [], extraFeedback = []) => {
    stopReason = "repeat";
    const lines = [];
    if (extraFeedback.length > 0) lines.push(formatToolFeedback(extraFeedback, maxOutputChars));
    lines.push("I already ran this tool with the same arguments, so I did not run it again.");
    for (const item of repeats) {
      const prior = findPriorCall(trace, item.name, item.args);
      if (prior) lines.push(`Earlier ${prior.tool} result: ${truncateToolOutput(prior.result, maxOutputChars)}`);
    }
    lines.push("");
    lines.push("Answer the user now from the results you have. Do not call the same tool with the same arguments again.");
    messages.push({ role: "user", content: lines.join("\n") });
    if (Date.now() <= deadline) {
      try {
        const response = await options.chat(messages, [], { nativeTools: false });
        addUsage(usage, response && response.usage);
        const message = response && response.message ? response.message : {};
        const content = typeof message.content === "string" ? message.content : "";
        const native = normalizeNativeCalls(message.tool_calls);
        const parsed = parseTextToolCalls(content);
        const stillCalling = native.length > 0
          || parsed.calls.length > 0
          || (Array.isArray(parsed.plan) && parsed.plan.length > 0);
        if (!stillCalling && content.trim()) {
          return { text: content, trace, steps, stopReason: "repeat", usage };
        }
      } catch { /* use the clear message below */ }
    }
    return { text: limitText("repeat", trace, maxOutputChars), trace, steps, stopReason: "repeat", usage };
  };

  try {
    while (steps < maxSteps && Date.now() <= deadline) {
      let response;
      try {
        response = await options.chat(messages, nativeTools ? tools : [], { nativeTools });
      } catch (err) {
        if (nativeTools && isToolsUnsupported(err)) {
          nativeTools = false;
          continue;
        }
        throw err;
      }
      addUsage(usage, response && response.usage);
      const message = response && response.message ? response.message : {};
      const nativeCalls = normalizeNativeCalls(message.tool_calls);
      if (nativeCalls.length > 0) {
        const prepared = nativeCalls.map((call) => {
          const name = call.function.name;
          const raw = parseArguments(call.function.arguments);
          return { call, name, raw, args: expandArgs(name, raw) };
        });
        const fresh = [];
        const repeats = [];
        const seenKeys = new Set();
        for (const item of prepared) {
          const key = callKey(item.name, item.args);
          if (findPriorCall(trace, item.name, item.args)) repeats.push(item);
          else if (seenKeys.has(key)) repeats.push(item);
          else { seenKeys.add(key); fresh.push(item); }
        }
        // Same-turn exact duplicates of a brand-new call are just de-duplicated,
        // not treated as a loop. A match against an earlier step is a repeat.
        const loopRepeats = repeats.filter((item) => findPriorCall(trace, item.name, item.args));
        if (fresh.length > 0) steps += 1;
        messages.push({
          role: "assistant",
          content: message.content ?? null,
          tool_calls: nativeCalls,
        });
        const outcomesByIndex = new Map();
        if (fresh.length > 0) {
          const outcomes = await Promise.all(fresh.map((item) => invokeOne(item.name, item.raw)));
          outcomes.forEach((outcome, index) => {
            record(outcome, { via: "native" });
            outcomesByIndex.set(fresh[index].call.id, outcome);
          });
        }
        for (const item of prepared) {
          const prior = findPriorCall(trace, item.name, item.args);
          const outcome = outcomesByIndex.get(item.call.id) || {
            name: item.name,
            args: item.args,
            result: {
              success: false,
              error: "This tool was already run with the same arguments and was not run again.",
              alreadyRan: true,
              previous: prior ? prior.result : undefined,
            },
          };
          messages.push({
            role: "tool",
            tool_call_id: item.call.id,
            content: truncateToolOutput(outcome.result, maxOutputChars),
          });
        }
        if (loopRepeats.length > 0) return await answerAfterRepeat(loopRepeats);
        continue;
      }

      const content = typeof message.content === "string" ? message.content : "";
      const parsed = parseTextToolCalls(content);
      const hasPlan = Array.isArray(parsed.plan) && parsed.plan.length > 0;
      if (parsed.calls.length === 0 && !hasPlan) {
        return { text: content, trace, steps, stopReason: "final", usage };
      }

      messages.push({ role: "assistant", content });
      const feedback = [];
      let hitRepeat = false;
      const repeats = [];
      if (hasPlan) {
        const prior = {};
        for (let i = 0; i < parsed.plan.length; i++) {
          if (steps >= maxSteps || Date.now() > deadline) {
            stopReason = Date.now() > deadline ? "timeout" : "max_steps";
            break;
          }
          const step = parsed.plan[i] || {};
          const stepNum = step.step || i + 1;
          const raw = resolvePlanParams(step.params || {}, prior);
          const name = step.tool;
          const args = expandArgs(name, raw);
          if (findPriorCall(trace, name, args)) {
            hitRepeat = true;
            repeats.push({ name, args });
            break;
          }
          steps += 1;
          const outcome = await invokeOne(name, raw);
          prior[`step${stepNum}`] = outcome.result;
          record(outcome, { via: "task_plan", planStep: stepNum, description: step.description || "" });
          feedback.push(outcome);
          if (outcome.result && outcome.result.success === false) break;
        }
      }
      if (parsed.calls.length > 0 && !hitRepeat && steps < maxSteps && Date.now() <= deadline) {
        const items = parsed.calls.map((call) => ({
          name: call.name,
          raw: call.args,
          args: expandArgs(call.name, call.args),
        }));
        const fresh = [];
        const seenKeys = new Set();
        for (const item of items) {
          const key = callKey(item.name, item.args);
          if (findPriorCall(trace, item.name, item.args)) { hitRepeat = true; repeats.push(item); }
          else if (seenKeys.has(key)) { /* same-turn duplicate of a new call */ }
          else { seenKeys.add(key); fresh.push(item); }
        }
        if (fresh.length > 0) {
          steps += 1;
          const outcomes = await Promise.all(fresh.map((item) => invokeOne(item.name, item.raw)));
          outcomes.forEach((outcome) => {
            record(outcome, { via: "text" });
            feedback.push(outcome);
          });
        }
      }
      if (hitRepeat) return await answerAfterRepeat(repeats, feedback);
      if (feedback.length > 0) {
        messages.push({ role: "user", content: formatToolFeedback(feedback, maxOutputChars) });
      }
    }
  } catch (err) {
    err.trace = trace;
    throw err;
  }

  if (Date.now() > deadline) stopReason = "timeout";
  else if (stopReason === "final") stopReason = "max_steps";
  return { text: limitText(stopReason, trace, maxOutputChars), trace, steps, stopReason, usage };
}
