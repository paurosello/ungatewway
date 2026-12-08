// mockllm: a tiny, deterministic, OpenAI-compatible chat completions server.
// Zero dependencies. Env: MOCKLLM_HOST (127.0.0.1), MOCKLLM_PORT (4010),
// MOCKLLM_MODEL (mock-gpt), MOCKLLM_CHUNK_DELAY_MS (60).
import http from "node:http";

const HOST = process.env.MOCKLLM_HOST || "127.0.0.1";
const PORT = Number(process.env.MOCKLLM_PORT || 4010);
const MODEL = process.env.MOCKLLM_MODEL || "mock-gpt";
const DELAY_MS = Number(process.env.MOCKLLM_CHUNK_DELAY_MS ?? 60);
const STARTED = Math.floor(Date.now() / 1000);

let counter = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tokens = (s) => Math.max(1, Math.ceil(String(s).length / 4));

// Message content may be a string, an array of parts, or null.
function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function buildReply(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m && m.role === "user");
  let said = lastUser ? textOf(lastUser.content).replace(/\s+/g, " ").trim() : "";
  if (said.length > 200) said = said.slice(0, 200) + "...";
  const tools = Array.isArray(body.tools) ? body.tools.length : 0;
  return (
    (said ? `You said: "${said}". ` : "Hello! ") +
    `This reply comes from mockllm (model ${MODEL}). ` +
    `I saw ${messages.length} message(s) and ${tools} tool definition(s). ` +
    `No real model was called; everything stayed on loopback.`
  );
}

// Split into small word groups so streaming is visible.
function chunksOf(text) {
  const words = text.split(/(?<= )/);
  const out = [];
  for (let i = 0; i < words.length; i += 2) out.push(words.slice(i, i + 2).join(""));
  return out;
}

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

async function chatCompletions(req, res, body) {
  const id = `chatcmpl-mock-${++counter}`;
  const created = Math.floor(Date.now() / 1000);
  const model = MODEL;
  const reply = buildReply(body);
  const promptTokens = tokens(JSON.stringify(body.messages || []));
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: tokens(reply),
    total_tokens: promptTokens + tokens(reply),
  };

  if (!body.stream) {
    return sendJson(res, 200, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: reply }, logprobs: null, finish_reason: "stop" }],
      usage,
    });
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const base = { id, object: "chat.completion.chunk", created, model };
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  let closed = false;
  res.on("close", () => (closed = true));

  send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, logprobs: null, finish_reason: null }] });
  for (const piece of chunksOf(reply)) {
    if (closed) return;
    if (DELAY_MS > 0) await sleep(DELAY_MS);
    send({ ...base, choices: [{ index: 0, delta: { content: piece }, logprobs: null, finish_reason: null }] });
  }
  send({ ...base, choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: "stop" }] });
  if (body.stream_options && body.stream_options.include_usage) send({ ...base, choices: [], usage });
  res.write("data: [DONE]\n\n");
  res.end();
}

const server = http.createServer((req, res) => {
  const url = (req.url || "/").split("?")[0].replace(/\/+$/, "");
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    let body = {};
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { error: { message: "invalid JSON body", type: "invalid_request_error" } });
      }
    }
    const n = Array.isArray(body.messages) ? body.messages.length : 0;
    console.log(
      `${new Date().toISOString()} ${req.method} ${req.url} model=${body.model ?? "-"} stream=${!!body.stream}` +
        ` include_usage=${!!(body.stream_options && body.stream_options.include_usage)} messages=${n}` +
        ` tools=${Array.isArray(body.tools) ? body.tools.length : 0}`,
    );
    try {
      if (req.method === "POST" && url.endsWith("/chat/completions")) return await chatCompletions(req, res, body);
      if (req.method === "GET" && url.endsWith("/models")) {
        return sendJson(res, 200, { object: "list", data: [{ id: MODEL, object: "model", created: STARTED, owned_by: "mockllm" }] });
      }
      if (req.method === "GET" && (url === "" || url === "/health")) return sendJson(res, 200, { status: "ok" });
      sendJson(res, 404, { error: { message: `mockllm: no route for ${req.method} ${req.url}`, type: "not_found" } });
    } catch (e) {
      console.error(e);
      if (!res.headersSent) sendJson(res, 500, { error: { message: String(e), type: "server_error" } });
      else res.end();
    }
  });
});

server.listen(PORT, HOST, () => console.log(`mockllm listening on http://${HOST}:${PORT} (model ${MODEL})`));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
