// The Vercel function. vercel.json sends /mcp here, so the server answers at
// https://mcp.pincast.fm/mcp once the project and its DNS record exist.
import { createHandler } from '../src/handler.js'

export default createHandler()
