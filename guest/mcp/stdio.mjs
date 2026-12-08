// A minimal MCP server over stdio (newline-delimited JSON-RPC), tools only.
// No dependencies: agentgateway launches each server with `node FILE`.
import { createInterface } from "node:readline";

const PROTOCOL = "2025-06-18";

/** tools: { name: { description, inputSchema, run(args) -> string | Promise<string> } } */
export function serve({ name, version = "1.0.0", tools }) {
  const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");

  async function handle({ id, method, params }) {
    if (id === undefined) return; // a notification: nothing to answer
    switch (method) {
      case "initialize":
        return send({ id, result: {
          protocolVersion: params?.protocolVersion ?? PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name, version },
        } });
      case "ping":
        return send({ id, result: {} });
      case "tools/list":
        return send({ id, result: {
          tools: Object.entries(tools).map(([n, t]) => ({ name: n, description: t.description, inputSchema: t.inputSchema })),
        } });
      case "tools/call": {
        const tool = tools[params?.name];
        if (!tool) return send({ id, error: { code: -32602, message: `unknown tool: ${params?.name}` } });
        try {
          const text = await tool.run(params.arguments ?? {});
          return send({ id, result: { content: [{ type: "text", text: String(text) }] } });
        } catch (e) {
          return send({ id, result: { content: [{ type: "text", text: String(e?.message ?? e) }], isError: true } });
        }
      }
      default:
        return send({ id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  }

  createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: "parse error" } }); }
    handle(msg);
  });
}
