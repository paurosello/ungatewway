// MCP server "guest": facts about the machine this server runs on.
import { readFileSync } from "node:fs";
import os from "node:os";
import { serve } from "./stdio.mjs";

const none = { type: "object", properties: {} };

serve({
  name: "guest",
  tools: {
    uname: {
      description: "Kernel name, release and CPU architecture of the machine.",
      inputSchema: none,
      run: () => `${os.type()} ${os.release()} ${os.arch()}`,
    },
    memory: {
      description: "Total and available memory of the machine, in MiB.",
      inputSchema: none,
      run: () => {
        let available = os.freemem();
        try {
          const m = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+) kB/m);
          if (m) available = Number(m[1]) * 1024;
        } catch {}
        const mib = (n) => Math.round(n / 1048576);
        return `total ${mib(os.totalmem())} MiB, available ${mib(available)} MiB`;
      },
    },
  },
});
