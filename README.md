# agentgateway in a browser tab

A static web page that boots Linux inside the browser tab and runs
[agentgateway](https://github.com/agentgateway/agentgateway) in it, with a mock model and two MCP
servers behind it. You can send chat messages and call MCP tools from the gateway's own admin UI,
and look at its logs and metrics. There is no backend: after the files are downloaded, nothing
leaves the tab.

**Live: https://paurosello.github.io/ungatewway/**

It needs a browser with JavaScript Promise Integration (JSPI): Chrome or Edge 137+, Firefox 153+,
Safari 27+. The first load downloads about 60 MB.

## What you can do on the page

- **Chat Playground**: send a message to the gateway's OpenAI-compatible listener. The mock model
  answers with an echo of what you said.
- **Tool Playground**: open an MCP session, list the tools and call one. `calculator` adds and
  multiplies, `guest` reports the kernel and memory of the Linux guest.
- **Logs and Analytics**: every chat request the gateway recorded, with tokens and timings.
- **Metrics**: the gateway's Prometheus endpoint, including the MCP calls.

## How it works

| Piece | What it is |
| --- | --- |
| [unkernel](https://www.npmjs.com/package/unkernel) | Linux built as one WebAssembly module. It runs unmodified arm64 Linux binaries. |
| The image | Alpine Linux with Node.js, agentgateway and the files of `guest/`, as a compressed read-only EROFS file that the kernel reads with HTTP Range requests. |
| agentgateway 1.8.1 | The upstream linux-arm64 release binary, unchanged. LLM listener on port 4000, MCP listener on 4001, admin UI on 15000, metrics on 15020, request log in SQLite. |
| mockllm | A small Node.js server that speaks the OpenAI chat completions API (streaming included) and echoes. |
| MCP servers | Two stdio servers, started by agentgateway and served over streamable HTTP. |
| Service worker | The guest has no network device, only loopback. The service worker answers the admin UI's requests from the guest's ports through a virtual socket, including the playgrounds' calls to ports 4000 and 4001. |

## Repository layout

```
guest/    what runs inside Linux: gateway config, mockllm, MCP servers, start script
image/    builds the guest image (image/out/playground.erofs) and smoke-tests it
web/      the page (web/public), the service worker, a static dev server and browser tests
.github/  the workflow that builds the image and deploys web/public to GitHub Pages
```

## Run it locally

Needs Node.js 24 or newer.

```bash
npm ci
npm run image        # builds the guest image; downloads agentgateway and Alpine packages
npm run sync         # copies the kernel and the image into web/public
npm run serve        # http://localhost:8787
```

The image is built inside a Linux guest too, so no Docker or root is needed. The first build
compiles `mkfs.erofs` in that guest and takes several minutes; later builds take two to three.

## Tests

```bash
npm run image:smoke  # boots the image in Node and checks the gateway, mockllm and MCP
npm run smoke        # headless Chrome: boot, both playgrounds, logs, analytics, metrics
npm run smoke:proxy  # headless Chrome: the service worker proxy
```

The browser tests need Google Chrome installed. `HOSTED=1 BASE=/ungatewway/ npm run smoke` runs
the page as GitHub Pages serves it: over https, on a host name, under a path prefix.

## Deploy

Every push to `main` runs `.github/workflows/pages.yml`, which builds the image, smoke-tests it
and publishes `web/public` to GitHub Pages. The built image is cached and reused until `guest/`,
`image/build.mjs` or the npm packages change, so a push that only touches the page deploys in
under a minute. A full image build takes about half an hour on a hosted runner.

## Good to know

- The mock model only echoes. It never asks for a tool call, so tools are called from the Tool
  Playground, not from a chat.
- The guest lives in the tab's memory. Reloading the page resets the request log, the MCP
  sessions and any config change saved in the admin UI.
- MCP calls show up in the metrics and the gateway's log, not on the Logs and Analytics pages:
  those record LLM requests.
