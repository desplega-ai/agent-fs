import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { fetchWithTrace, getStoredConfig, VERSION } from "@/core";

// Bun also loads a .env from the directory the MCP host spawns us in, so env
// overrides may not come from the user. The stored key only goes to the server
// stored next to it; an env URL needs an env key, and PORT/HOST (server-side
// settings) never pick the target.
const config = getStoredConfig();
const envUrl = process.env.AGENT_FS_API_URL || undefined;
const envKey = process.env.AGENT_FS_API_KEY || undefined;

if (envUrl && !envKey) {
  console.error(
    "Error: AGENT_FS_API_URL is set without AGENT_FS_API_KEY. Set both, or save the URL with `agent-fs config set apiUrl <url>`."
  );
  process.exit(1);
}

const apiUrl = envUrl ?? config.apiUrl ?? `http://${config.server.host}:${config.server.port}`;
const apiKey = envKey ?? config.apiKey ?? config.auth?.apiKey;

if (!apiKey) {
  console.error("Error: No API key. Register with `agent-fs auth register` or set AGENT_FS_API_KEY.");
  process.exit(1);
}

// HTTP client → daemon's /mcp endpoint
const httpTransport = new StreamableHTTPClientTransport(
  new URL(`${apiUrl}/mcp`),
  { requestInit: { headers: { Authorization: `Bearer ${apiKey}` } }, fetch: fetchWithTrace }
);

const client = new Client({ name: "agent-fs-proxy", version: VERSION });

try {
  await client.connect(httpTransport);
} catch (err) {
  console.error(
    `Cannot connect to agent-fs at ${apiUrl}.\n` +
    `Start a daemon with \`agent-fs daemon start\` or set AGENT_FS_API_URL and AGENT_FS_API_KEY to connect to a remote server.`
  );
  process.exit(1);
}

// stdio server → Claude Code
const server = new Server(
  { name: "agent-fs", version: VERSION },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return await client.listTools();
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  return await client.callTool(request.params);
});

const stdioTransport = new StdioServerTransport();
await server.connect(stdioTransport);

console.error("[agent-fs] MCP proxy connected to " + apiUrl);
