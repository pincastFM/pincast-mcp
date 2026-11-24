#!/usr/bin/env node
// Serves the handler on this machine: node server.js, then http://127.0.0.1:3333/mcp.
// PORT and HOST change where it listens; PINCAST_API points it at another copy of the API.
// It logs one line per request (method, path, status, time) and nothing else about it.
// With PINCAST_MCP_CLIENT_ID and PINCAST_MCP_CLIENT_SECRET set, sign-in is on (src/auth.js) and the
// protected resource metadata answers at /.well-known/oauth-protected-resource and .../mcp.
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { METADATA_PATHS } from './src/auth.js'
import { apiBase, createHandler, createMetadataHandler } from './src/handler.js'

const LOCAL = ['127.0.0.1', 'localhost', '[::1]']

export async function startServer({ port = 3333, host = '127.0.0.1', baseUrl, log, fetch, signIn, developerApi, env, now } = {}) {
  const loopback = LOCAL.includes(host) || host === '::1'
  const options = { baseUrl, log, fetch, signIn, developerApi, env, now, allowedHosts: loopback ? LOCAL : null }
  const handler = createHandler(options)
  const metadata = createMetadataHandler(options)
  const server = createServer((req, res) => {
    const path = String(req.url || '/').split('?')[0]
    if (path === '/mcp') return handler(req, res)
    if (METADATA_PATHS.includes(path)) return metadata(req, res)
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not found. The MCP endpoint is POST /mcp.' }))
  })
  await new Promise((done, fail) => { server.once('error', fail); server.listen(port, host, done) })
  const shown = host.includes(':') ? `[${host}]` : host
  return {
    url: `http://${shown}:${server.address().port}/mcp`,
    close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()) }),
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const baseUrl = apiBase()
  const log = (line) => console.log(line)
  const { url } = await startServer({ port: Number(process.env.PORT || 3333), host: process.env.HOST || '127.0.0.1', baseUrl, log })
  console.log(`Pincast MCP server at ${url}, calling the API at ${baseUrl}`)
}
