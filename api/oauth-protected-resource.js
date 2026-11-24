// The protected resource metadata (RFC 9728) as a Vercel function. vercel.json sends
// /.well-known/oauth-protected-resource and /.well-known/oauth-protected-resource/mcp here. It
// answers 404 until sign-in is switched on (PINCAST_MCP_CLIENT_ID and PINCAST_MCP_CLIENT_SECRET).
import { createMetadataHandler } from '../src/handler.js'

export default createMetadataHandler()
