// MCP server "calculator": add and multiply two numbers.
import { serve } from "./stdio.mjs";

const two = {
  type: "object",
  properties: { a: { type: "number" }, b: { type: "number" } },
  required: ["a", "b"],
};
const num = (v, name) => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${name} must be a number`);
  return v;
};

serve({
  name: "calculator",
  tools: {
    add: { description: "Add two numbers.", inputSchema: two, run: ({ a, b }) => num(a, "a") + num(b, "b") },
    multiply: { description: "Multiply two numbers.", inputSchema: two, run: ({ a, b }) => num(a, "a") * num(b, "b") },
  },
});
