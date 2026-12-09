#!/usr/bin/env node
// Adapts OpenCode Go to LibreChat's OpenAI and Anthropic clients.
// Injects Bearer, User-Agent, and x-opencode-session. Does not log the key.
import http from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const PORT = Number(process.env.PORT || 8088);
const UPSTREAM = "https://opencode.ai/inference/go";
const CATALOG = "https://opencode.ai/inference/go/v1/models";
const API_KEY = (process.env.OPENCODE_API_KEY || "").trim();
const UA = "librechat-opencode-go/1.0";
const BODY_LIMIT = 32 * 1024 * 1024;

const FALLBACK = {
  "chat-completions": [
    "deepseek-v4.1-flash",
    "hy4-flash",
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.4",
    "step-5",
    "deepseek-v4-pro",
    "kimi-k3.1-pro",
    "kimi-k3",
    "mimo-v2.6-flash",
    "mimo-v2.6-pro",
    "minimax-m3.1-flash",
    "minimax-m4",
    "hy4",
    "longcat-2.5",
  ],
  messages: [
    "claude-haiku-5-5",
    "qwen3.8-flash",
    "qwen3.7-plus",
    "qwen3.8-max",
    "qwen4-max",
    "minimax-m3",
  ],
};

let catalog = { at: 0, models: null };

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function keyOk() {
  return API_KEY.length > 20 && !API_KEY.includes("PEGA") && !API_KEY.includes("example");
}

function listBody(ids) {
  return JSON.stringify({
    object: "list",
    data: ids.map((id) => ({ id, object: "model", owned_by: "opencode" })),
  });
}

function usable(model, apiName) {
  if (model?.go?.training) return false;
  if (!model?.capabilities?.tools?.supported) return false;
  return Boolean(model.api?.[apiName]);
}

async function modelIds(apiName) {
  const now = Date.now();
  if (!catalog.models || now - catalog.at > 15 * 60 * 1000) {
    try {
      const res = await fetch(CATALOG, {
        headers: { "user-agent": UA, accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`catalog HTTP ${res.status}`);
      const body = await res.json();
      catalog = { at: now, models: Array.isArray(body.data) ? body.data : [] };
    } catch (err) {
      log("catalog unavailable", err.message);
      if (!catalog.models) return FALLBACK[apiName];
    }
  }
  const ids = catalog.models
    .filter((model) => usable(model, apiName))
    .sort((a, b) => Number(Boolean(b.go?.featured)) - Number(Boolean(a.go?.featured)) || a.id.localeCompare(b.id))
    .map((model) => model.id);
  return ids.length ? ids : FALLBACK[apiName];
}

function sendJson(res, status, payload) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) {
      const err = new Error("el cuerpo supera 32 MB");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  try {
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/healthz")) {
      sendJson(res, 200, { ok: true, hasKey: keyOk() });
      return;
    }

    if (req.method === "GET" && url.pathname === "/openai/v1/models") {
      sendJson(res, 200, listBody(await modelIds("chat-completions")));
      return;
    }
    if (req.method === "GET" && (url.pathname === "/anthropic/v1/models" || url.pathname === "/anthropic/models")) {
      sendJson(res, 200, listBody(await modelIds("messages")));
      return;
    }

    let apiName = "";
    if (url.pathname.startsWith("/openai/")) apiName = "openai";
    else if (url.pathname.startsWith("/anthropic/")) apiName = "anthropic";
    else {
      sendJson(res, 404, { error: { message: "path is not proxied", type: "proxy_error" } });
      return;
    }

    if (!keyOk()) {
      sendJson(res, 503, {
        error: {
          message: "OPENCODE_API_KEY is not set. Paste the oc_sk_ key in .env and restart opencode-proxy.",
          type: "proxy_error",
        },
      });
      return;
    }

    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
    const headers = {
      authorization: `Bearer ${API_KEY}`,
      "user-agent": UA,
      accept: req.headers.accept || "application/json",
    };
    if (body && req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    if (apiName === "anthropic") {
      headers["anthropic-version"] = req.headers["anthropic-version"] || "2023-06-01";
      if (req.headers["anthropic-beta"]) headers["anthropic-beta"] = req.headers["anthropic-beta"];
      headers["x-api-key"] = API_KEY;
    }

    const embeddings = url.pathname.includes("/embeddings");
    if (!embeddings) {
      const session = String(req.headers["x-opencode-session"] || "").trim();
      headers["x-opencode-session"] = session && !session.includes("{{")
        ? session
        : "librechat-shared";
    }

    const upstream = await fetch(`${UPSTREAM}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.timeout(300000),
    });

    const out = {};
    const contentType = upstream.headers.get("content-type");
    if (contentType) out["content-type"] = contentType;
    res.writeHead(upstream.status, out);
    log(req.method, url.pathname, upstream.status, `${Date.now() - started}ms`);
    if (!upstream.body) {
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    log("error", err.message);
    if (res.headersSent || res.writableEnded) {
      res.destroy();
      return;
    }
    sendJson(res, err.status || 502, {
      error: { message: err.message || "proxy failure", type: "proxy_error" },
    });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  log(`proxy on ${PORT}`, keyOk() ? "key present" : "no key");
});
