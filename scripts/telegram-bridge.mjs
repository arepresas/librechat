#!/usr/bin/env node
// Telegram long polling to the LibreChat agents API.
// If the token is missing, stay up and do not poll, so Docker does not restart-loop.
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const ALLOWED = new Set(
  (process.env.TELEGRAM_ALLOWED_USER_IDS || "").split(/[\s,]+/).map((item) => item.trim()).filter(Boolean),
);
const OWNER_CHAT = (process.env.TELEGRAM_CHAT_ID || "").trim();
const API_URL = (process.env.LIBRECHAT_API_URL || "http://api:3080").replace(/\/$/, "");
const API_KEY = (process.env.LIBRECHAT_API_KEY || "").trim();
const AGENT_ID = (process.env.LIBRECHAT_AGENT_ID || "").trim();
const PORT = Number(process.env.TELEGRAM_BRIDGE_PORT || 8787);
const STATE_PATH = process.env.STATE_PATH || "/data/state.json";
const NOTIFY_TOKEN = (process.env.BRIDGE_NOTIFY_TOKEN || "").trim();

const locks = new Map();

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function configured(value) {
  return Boolean(value) && !value.includes("PEGA") && !value.includes("example");
}

async function loadState() {
  try {
    const parsed = JSON.parse(await readFile(STATE_PATH, "utf8"));
    parsed.chats ||= {};
    parsed.offset ||= 0;
    return parsed;
  } catch {
    return { offset: 0, chats: {} };
  }
}

const state = await loadState();
let saving = Promise.resolve();

function saveState() {
  const snapshot = JSON.stringify(state);
  saving = saving.then(async () => {
    await mkdir(dirname(STATE_PATH), { recursive: true });
    const tmp = `${STATE_PATH}.tmp`;
    await writeFile(tmp, snapshot);
    await rename(tmp, STATE_PATH);
  }).catch((err) => log("no pude guardar estado", err.message));
  return saving;
}

function withLock(id, fn) {
  const prev = locks.get(id) || Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(id, run.catch(() => {}));
  return run;
}

function notifyChats() {
  const ids = new Set(ALLOWED);
  if (OWNER_CHAT) ids.add(OWNER_CHAT);
  return [...ids];
}

async function tg(method, body, timeout = 20000) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "librechat-telegram-bridge/1.0" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    const err = new Error(data.description || `Telegram ${res.status}`);
    err.retryAfter = data.parameters?.retry_after;
    throw err;
  }
  return data.result;
}

function splitText(text) {
  const out = [];
  let rest = String(text || "");
  if (!rest.trim()) return ["(no text)"];
  while (rest.length > 4000) {
    let cut = rest.lastIndexOf("\n\n", 4000);
    if (cut < 2000) cut = rest.lastIndexOf("\n", 4000);
    if (cut < 2000) cut = 4000;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) out.push(rest);
  return out;
}

async function sendText(chatId, text) {
  for (const part of splitText(text)) {
    let attempt = 0;
    while (true) {
      try {
        await tg("sendMessage", { chat_id: chatId, text: part, disable_web_page_preview: true });
        break;
      } catch (err) {
        attempt += 1;
        if (attempt >= 3) throw err;
        await sleep((err.retryAfter || 1) * 1000);
      }
    }
  }
}

function commandOf(text) {
  const match = /^\/([a-z0-9_]+)(?:@\S+)?/i.exec(text || "");
  return match ? match[1].toLowerCase() : "";
}

function extractText(payload) {
  const chunks = [];
  const walk = (node) => {
    if (!node || typeof node === "string") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node !== "object") return;
    if ((node.type === "output_text" || node.type === "text") && typeof node.text === "string") chunks.push(node.text);
    if (typeof node.output_text === "string") chunks.push(node.output_text);
    if (typeof node.content === "string") chunks.push(node.content);
    if (node.message) walk(node.message);
    if (Array.isArray(node.content)) walk(node.content);
    if (node.output) walk(node.output);
    if (Array.isArray(node.choices)) {
      for (const choice of node.choices) {
        const content = choice.message?.content ?? choice.text ?? choice.delta?.content;
        if (typeof content === "string") chunks.push(content);
        else walk(content);
      }
    }
    if (Array.isArray(node.events)) walk(node.events);
  };
  walk(payload);
  return [...new Set(chunks.map((item) => item.trim()).filter(Boolean))].join("\n").trim();
}

function needsApproval(payload) {
  const blob = JSON.stringify(payload || {}).toLowerCase();
  return blob.includes("requires_action") || blob.includes("tool_approval") || blob.includes("approval");
}

async function readApi(res) {
  const type = res.headers.get("content-type") || "";
  const text = await res.text();
  if (type.includes("text/event-stream")) {
    const events = [];
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        events.push(JSON.parse(data));
      } catch {
        events.push({ text: data });
      }
    }
    return { events };
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function askChatCompletions(chat, text) {
  const messages = [...(chat.messages || []), { role: "user", content: text }];
  const res = await fetch(`${API_URL}/api/agents/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "user-agent": "librechat-telegram-bridge/1.0",
    },
    body: JSON.stringify({ model: AGENT_ID, messages, stream: false }),
    signal: AbortSignal.timeout(600000),
  });
  const payload = await readApi(res);
  if (res.status === 401 || res.status === 403) return "LibreChat rejected the agent key. Check LIBRECHAT_API_KEY.";
  if (!res.ok) {
    log("agents chat", res.status, JSON.stringify(payload).slice(0, 400));
    return "Could not reach the agent. Check LIBRECHAT_AGENT_ID and that the agents API is enabled.";
  }
  return extractText(payload) || "The agent returned an empty reply.";
}

async function postResponses(body, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(`${API_URL}/api/agents/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY}`,
          "content-type": "application/json",
          "user-agent": "librechat-telegram-bridge/1.0",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(600000),
      });
      return { res, payload: await readApi(res) };
    } catch (err) {
      lastErr = err;
      log('responses fetch failed attempt', attempt + 1, err.message);
      if (attempt < retries) await sleep(3000 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function askAgent(chat, text) {
  if (!configured(API_KEY) || !configured(AGENT_ID)) {
    return "The bridge is up, but LIBRECHAT_API_KEY and LIBRECHAT_AGENT_ID are missing. Create them in the web UI and restart the bridge.";
  }
  const wrapped = `[channel:telegram]\n${text}`;
  const shapes = [
    wrapped,
    [{ role: "user", content: wrapped }],
    [{ role: "user", content: [{ type: "input_text", text: wrapped }] }],
  ];
  let res;
  let payload;
  for (const input of shapes) {
    const body = { model: AGENT_ID, input, stream: false };
    if (chat.previousResponseId) body.previous_response_id = chat.previousResponseId;
    ({ res, payload } = await postResponses(body));
    if (res.ok || res.status !== 400 || chat.previousResponseId) break;
  }
  if (!res.ok && chat.previousResponseId && res.status >= 400 && res.status < 500) {
    const recent = (chat.messages || []).slice(-8).map((item) => `${item.role}: ${item.content}`).join("\n");
    chat.previousResponseId = undefined;
    ({ res, payload } = await postResponses({
      model: AGENT_ID,
      stream: false,
      input: `[channel:telegram]\nRecent context:\n${recent}\n\nNew message:\n${text}`,
    }));
  }
  if (res.status === 404 || res.status === 405) return askChatCompletions(chat, wrapped);
  if (res.status === 401 || res.status === 403) return "LibreChat rejected the agent key. Check LIBRECHAT_API_KEY.";
  if (!res.ok) {
    log("agents responses", res.status, JSON.stringify(payload).slice(0, 400));
    if (needsApproval(payload)) {
      return "The agent stopped waiting for tool approval. On the agent, allow Gmail, Drive, and Telegram without approval: this API cannot wait for a click.";
    }
    return "LibreChat could not reply. Check the bridge and LibreChat logs.";
  }
  if (payload?.id) chat.previousResponseId = payload.id;
  if (needsApproval(payload) && !extractText(payload)) {
    return "The agent stopped waiting for tool approval. Allow Gmail, Drive, and Telegram without approval.";
  }
  return extractText(payload) || "The agent returned an empty reply. Try /reset and check that the agent uses an OpenCode Go model.";
}

function remember(chat, userText, answer) {
  chat.messages = [...(chat.messages || []), { role: "user", content: userText }, { role: "assistant", content: answer }].slice(-40);
}

async function statusText() {
  let api = "not responding";
  try {
    const res = await fetch(`${API_URL}/api/health`, { signal: AbortSignal.timeout(5000) });
    api = res.ok ? "ok" : `HTTP ${res.status}`;
  } catch {
    try {
      const res = await fetch(API_URL, { signal: AbortSignal.timeout(5000) });
      api = res.status ? `HTTP ${res.status}` : "no response";
    } catch (err) {
      api = err.message;
    }
  }
  return [
    `LibreChat: ${api}`,
    `Agent: ${configured(AGENT_ID) ? "set" : "missing"}`,
    `API key: ${configured(API_KEY) ? "set" : "missing"}`,
    `Allowed: ${ALLOWED.size}`,
  ].join("\n");
}

async function handleMessage(message) {
  const chatId = message.chat?.id;
  const userId = message.from?.id;
  if (!chatId || !userId || message.chat.type !== "private") return;
  const text = message.text || message.caption || "";
  const cmd = commandOf(text);

  if (cmd === "id") {
    await sendText(chatId, `user id: ${userId}\nchat id: ${chatId}\nPut the user id in TELEGRAM_ALLOWED_USER_IDS and TELEGRAM_CHAT_ID.`);
    return;
  }
  if (!ALLOWED.has(String(userId))) {
    await sendText(chatId, `You are not allowed. Your user id is ${userId}. Add it to TELEGRAM_ALLOWED_USER_IDS and restart the bridge.`);
    return;
  }
  if (cmd === "start" || cmd === "help" || cmd === "ayuda") {
    await sendText(chatId, "Hello. I forward your messages to the company assistant (mail, Drive, and documents).\nCommands: /reset /id /status");
    return;
  }
  if (cmd === "reset") {
    state.chats[String(chatId)] = { messages: [] };
    await saveState();
    await sendText(chatId, "Conversation reset.");
    return;
  }
  if (cmd === "status") {
    await sendText(chatId, await statusText());
    return;
  }
  if (!text) {
    await sendText(chatId, "For now I only forward text. Files are better handled in the LibreChat web UI.");
    return;
  }
  if (text.length > 100000) {
    await sendText(chatId, "That message is too long. Shorten it, or upload it as a document in the web UI.");
    return;
  }

  const key = String(chatId);
  const chat = state.chats[key] || { messages: [] };
  state.chats[key] = chat;
  const typing = setInterval(() => {
    tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  }, 4000);
  try {
    await tg("sendChatAction", { chat_id: chatId, action: "typing" });
    const answer = await askAgent(chat, text);
    remember(chat, text, answer);
    await saveState();
    await sendText(chatId, answer);
  } catch (err) {
    log("message", err.message);
    await sendText(chatId, "I could not finish the reply. LibreChat or the network failed. Try again in a moment.").catch(() => {});
  } finally {
    clearInterval(typing);
  }
}

async function poll() {
  let skipOld = state.offset === 0;
  while (true) {
    try {
      const updates = await tg("getUpdates", {
        offset: state.offset || undefined,
        timeout: 50,
        allowed_updates: ["message"],
      }, 70000);
      const now = Math.floor(Date.now() / 1000);
      for (const update of updates) {
        state.offset = update.update_id + 1;
        const message = update.message;
        const stale = skipOld && message?.date && now - message.date > 120;
        if (message && !stale) await withLock(message.chat.id, () => handleMessage(message));
      }
      if (updates.length) await saveState();
      skipOld = false;
    } catch (err) {
      log("polling", err.message);
      await sleep((err.retryAfter || 5) * 1000);
    }
  }
}

function readJson(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function tokenOk(got) {
  if (!NOTIFY_TOKEN || !got) return false;
  const left = Buffer.from(got);
  const right = Buffer.from(NOTIFY_TOKEN);
  return left.length === right.length && timingSafeEqual(left, right);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, polling: configured(TOKEN), allowed: ALLOWED.size }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/notify") {
      if (!tokenOk(req.headers["x-bridge-token"])) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      if (!configured(TOKEN)) {
        res.writeHead(503);
        res.end("bot token missing");
        return;
      }
      const body = await readJson(req);
      const text = String(body.text || "").trim();
      if (!text) {
        res.writeHead(400);
        res.end("text required");
        return;
      }
      const allowedTargets = notifyChats();
      const targets = (body.chat_id ? [String(body.chat_id)] : allowedTargets)
        .filter((id) => allowedTargets.includes(id));
      if (!targets.length) {
        res.writeHead(400);
        res.end("no allowed chat");
        return;
      }
      for (const id of targets) await sendText(id, text);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sent: targets.length }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  } catch (err) {
    log("http", err.message);
    if (!res.headersSent) res.writeHead(500);
    res.end("error");
  }
});

server.listen(PORT, "0.0.0.0", () => log(`bridge listening on ${PORT}`));

if (!configured(TOKEN)) {
  log("TELEGRAM_BOT_TOKEN is empty. Not polling. Fill .env and restart telegram-bridge.");
} else {
  poll();
}
