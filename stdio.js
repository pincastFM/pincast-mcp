#!/usr/bin/env node
// Runs the Pincast MCP server over stdio, for local MCP clients and directory checks.
// Reads the test app's key from PINCAST_KEY (optional: unkeyed tools work without it) and the
// API's base address from PINCAST_API. No sign-in over stdio: list_my_apps needs the hosted
// HTTP server. Nothing here writes to stdout; the transport owns stdout alone.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { apiBase } from './src/handler.js'
import { createMcpServer } from './src/tools.js'

export async function startStdio({
  baseUrl,
  key,
  fetch,
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  const api = apiBase(baseUrl ?? env.PINCAST_API)
  const rawKey = key !== undefined ? key : env.PINCAST_KEY
  const server = createMcpServer({
    baseUrl: api,
    headerKey: typeof rawKey === 'string' ? rawKey : null,
    keySource: 'env',
    fetch,
    signedIn: null,
    upstream: null,
  })
  const transport = new StdioServerTransport(stdin, stdout)
  await server.connect(transport)
  return {
    server,
    transport,
    close: async () => {
      await transport.close().catch(() => {})
      await server.close().catch(() => {})
    },
  }
}

function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return false
  }
}

if (isMain()) {
  await startStdio()
}
