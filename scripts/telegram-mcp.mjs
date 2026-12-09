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
  const json = JSON.stringify(message);
  process.stdout.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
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

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const headerEnd = buf.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
      const lineEnd = buf.indexOf("\n");
      if (lineEnd === -1 || buf.includes("Content-Length:")) return;
      const line = buf.slice(0, lineEnd).toString("utf8").trim();
      buf = buf.slice(lineEnd + 1);
      if (!line) continue;
      try {
        handle(JSON.parse(line));
      } catch (err) {
        log("json", err.message);
      }
      continue;
    }
    const header = buf.slice(0, headerEnd).toString("utf8");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      buf = buf.slice(headerEnd + 4);
      continue;
    }
    const start = headerEnd + 4;
    const len = Number(match[1]);
    if (buf.length < start + len) return;
    const body = buf.slice(start, start + len).toString("utf8");
    buf = buf.slice(start + len);
    try {
      handle(JSON.parse(body));
    } catch (err) {
      log("json", err.message);
    }
  }
});

process.stdin.on("end", () => process.exit(0));
log("telegram mcp ready");
