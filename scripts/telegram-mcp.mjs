#!/usr/bin/env node
// MCP stdio. stdout is protocol only. Logs go to stderr.
import { Buffer } from "node:buffer";

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const CHAT_ID = (process.env.TELEGRAM_CHAT_ID || "").trim()
  || (process.env.TELEGRAM_ALLOWED_USER_IDS || "").split(/[\s,]+/).find(Boolean)
  || "";

function log(...args) {
  console.error(new Date().toISOString(), ...args);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, text) {
  reply(id, { content: [{ type: "text", text }], isError: true });
}

async function sendTelegram(text) {
  if (!TOKEN || TOKEN.includes("PEGA")) {
    throw new Error("TELEGRAM_BOT_TOKEN is not set on the api service.");
  }
  if (!CHAT_ID) throw new Error("TELEGRAM_CHAT_ID is missing.");

  const parts = [];
  let rest = text;
  while (rest.length > 4000) {
    parts.push(rest.slice(0, 4000));
    rest = rest.slice(4000);
  }
  if (rest) parts.push(rest);

  for (const part of parts) {
    const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "librechat-telegram-mcp/1.0",
      },
      body: JSON.stringify({
        chat_id: CHAT_ID,
        text: part,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.description || `Telegram HTTP ${res.status}`);
    }
  }
  return `Sent to Telegram (${CHAT_ID}), ${parts.length} message(s).`;
}

const tool = {
  name: "send_telegram",
  description: "Send a short notice to the owner on Telegram. Do not use it if the message is already marked [channel:telegram]: the bridge delivers that reply. Use it for proactive notices (a deadline, an urgent email) or when asked to notify on Telegram. Summarize; do not paste whole emails.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      text: { type: "string", description: "Short notice in English." },
    },
    required: ["text"],
  },
};

async function handle(msg) {
  if (!msg || msg.jsonrpc !== "2.0" || msg.id === undefined) return;
  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: msg.params?.protocolVersion || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "telegram", version: "1.0.0" },
    });
    return;
  }
  if (msg.method === "ping") {
    reply(msg.id, {});
    return;
  }
  if (msg.method === "tools/list") {
    reply(msg.id, { tools: [tool] });
    return;
  }
  if (msg.method === "tools/call") {
    if (msg.params?.name !== "send_telegram") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } });
      return;
    }
    const text = String(msg.params?.arguments?.text || "").trim();
    if (!text) {
      fail(msg.id, "Text is missing.");
      return;
    }
    try {
      reply(msg.id, { content: [{ type: "text", text: await sendTelegram(text.slice(0, 12000)) }] });
    } catch (err) {
      fail(msg.id, err.message);
    }
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch (err) {
      log("json", err.message);
    }
  }
});

process.stdin.on("end", () => process.exit(0));
log("telegram mcp ready");
