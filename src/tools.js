// The MCP server: five read tools. A fresh one is made for every request (the server keeps no
// sessions), with the X-Pincast-Key header of that request, if any, and the API's base address.
// Every call to Pincast goes through @pincast/api. Errors reach the agent as code, message and
// fix only; nothing here logs.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Pincast, PincastError, TEST_PERSON_RE, isTestPerson } from '@pincast/api'
import { z } from 'zod'
import { loadIndex, search } from './docs.js'
import { FIXES, knownCodes, lookupError } from './errors.js'
import { chooseKey } from './keys.js'
import { NAME, VERSION } from './version.js'

const SET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export const INSTRUCTIONS = [
  'Pincast is a platform for real-world play: apps register card sets on the Placecard registry and record a collect each time a person collects a card.',
  'Use these tools while building an app on Pincast.',
  'search_docs searches the developer docs at docs.pincast.fm, and is the place to start for any how-to question.',
  'get_error explains an API error code (the data.code of a refused call) and its fix.',
  'list_apps lists the apps in Pincast\'s public directory.',
  'get_set and get_collects read a test app\'s sets and a test person\'s cards. They need a test key (pck_test-...), sent in the X-Pincast-Key header or as the key argument.',
  'This server refuses live keys, holds no key of its own, and makes no writes.',
].join(' ')

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
const keyArg = z.string().max(512).optional()
  .describe('Your test app\'s key, which starts pck_test-. Leave it out when the client already sends it in the X-Pincast-Key header. Live keys are refused.')

const text = (value) => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) })
const ok = (lines, structured) => ({ content: [text(lines)], ...(structured ? { structuredContent: structured } : {}) })
function refused({ code, message, fix }) {
  return {
    isError: true,
    content: [text(`Refused: ${code}\n${message}${fix ? `\nFix: ${fix}` : ''}`)],
    structuredContent: { error: { code, message, fix: fix ?? null } },
  }
}

// What a failed call tells the agent: the code, the client's message and the fix, nothing else.
function fromClientError(error) {
  if (error instanceof PincastError) {
    const code = error.code || (error.status ? `http_${error.status}` : 'no_answer')
    return refused({ code, message: error.message, fix: error.fix || FIXES[code] || (error.status == null ? 'Pincast did not answer. Try again in a minute.' : null) })
  }
  return refused({ code: 'server_error', message: 'This server could not make the call.', fix: 'Try again. If it keeps failing, search_docs or the API reference has the call to make yourself.' })
}

export function createMcpServer({ baseUrl, headerKey = null, fetch } = {}) {
  const server = new McpServer({ name: NAME, title: 'Pincast', version: VERSION }, { instructions: INSTRUCTIONS })
  const client = (key) => new Pincast({ key: key ?? null, baseUrl, fetch, timeoutMs: 8000, retries: 1, maxRetryWait: 5 })

  server.registerTool('search_docs', {
    title: 'Search the Pincast docs',
    description: 'Search the Pincast developer docs (docs.pincast.fm): the quickstart, the guides, the concepts and the API reference for building card apps on the Placecard registry. Start here for any how-to question: making a test app, writing sets and cards, recording collects, signing people in, test and live keys, limits, going live. Answers the best matching sections with their titles, page addresses and short excerpts. Add .md to a page address for the whole page as Markdown. No key needed.',
    inputSchema: {
      query: z.string().min(1).max(300).describe('What to look for, in a few words, such as "test limits", "record a collect" or "claim link".'),
      limit: z.number().int().min(1).max(10).optional().describe('How many sections to answer with, 1 to 10. Default 5.'),
    },
    annotations: { ...READ, openWorldHint: false },
  }, async ({ query, limit }) => {
    const index = loadIndex()
    const results = search(index, query, limit ?? 5)
    const asOf = index.source?.fetchedAt ? ` (docs copy of ${index.source.fetchedAt})` : ''
    if (!results.length) {
      return ok(`No section of the Pincast docs matches those words${asOf}. Try other words, or start at https://docs.pincast.fm/quickstart.`, { results: [], docs: index.source ?? null })
    }
    const lines = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.excerpt}`).join('\n\n')
    return ok(`${lines}\n\nFrom the Pincast docs${asOf}. Add .md to a page address for the whole page.`, { results, docs: index.source ?? null })
  })

  server.registerTool('get_error', {
    title: 'Explain a Pincast error code',
    description: 'Look up a Pincast API error code, the data.code of a refused call (such as key_missing, set_not_registered or test_limit_reached): its HTTP status, what it means, how to fix it, and the doc pages that mention it. A whole error message works too: the first code in it is looked up. An unknown code answers with every known code. No key needed.',
    inputSchema: {
      code: z.string().min(1).max(500).describe('The error code, such as test_person_required, or the error message that carries it.'),
    },
    annotations: { ...READ, openWorldHint: false },
  }, async ({ code }) => {
    const index = loadIndex()
    const known = knownCodes()
    const asked = String(code).toLowerCase().match(/[a-z_]+/g) || []
    const found = asked.find((w) => known.includes(w))
    const answer = found ? lookupError(index, found) : null
    if (!answer) {
      return ok(`That isn't one of Pincast's error codes. The known codes are: ${known.join(', ')}.\nThe errors page lists each one: https://docs.pincast.fm/api-reference/errors`, { found: false, known })
    }
    const lines = [
      `${answer.code}${answer.status ? ` (${answer.status})` : ''}`,
      `Means: ${answer.meaning ?? 'The errors page in this docs copy has no line for it.'}`,
      `Fix: ${answer.fix}`,
      ...(answer.page ? [`Docs: ${answer.page}`] : []),
      ...answer.mentions.map((m) => `Also in ${m.title}: ${m.url}${m.says ? `\n   ${m.says}` : ''}`),
    ]
    return ok(lines.join('\n'), { found: true, ...answer })
  })

  server.registerTool('list_apps', {
    title: 'List the apps on Pincast',
    description: "List the apps in Pincast's public directory, the featured app first and then the rest by name: each app's id, name, description, address, icon, color, category, featured slot, whether it has cards on Placecard and how many. Public, so no key is needed or sent. Calls GET /v1/apps.",
    inputSchema: {},
    annotations: { ...READ, openWorldHint: true },
  }, async () => {
    try {
      const data = await client(null).getApps()
      const n = Array.isArray(data?.apps) ? data.apps.length : 0
      return { content: [text(`${n} app${n === 1 ? '' : 's'} listed.`), text(data)], structuredContent: data }
    } catch (error) { return fromClientError(error) }
  })

  server.registerTool('get_set', {
    title: "Read a test app's set",
    description: "Read one of your test app's card sets back from Pincast: its name and meta, its active cards counted by type, how many collects it has and how many people made them, and whether it lists (and why not). Needs a test key (pck_test-...), in the X-Pincast-Key header or the key argument; this server refuses live keys. Calls GET /v1/sets/{set}.",
    inputSchema: {
      set: z.string().regex(SET_ID_RE, 'Send a set id of up to 64 characters, each a lowercase letter, a digit, _ or -, starting with a letter or digit.')
        .describe('The set id your app chose, such as central-park-trees.'),
      key: keyArg,
    },
    annotations: { ...READ, openWorldHint: true },
  }, async ({ set, key }) => {
    const chosen = chooseKey('get_set', { header: headerKey, argument: key })
    if (chosen.refusal) return refused(chosen.refusal)
    try {
      const data = await client(chosen.key).getSet(set)
      return { content: [text(data)], structuredContent: data }
    } catch (error) { return fromClientError(error) }
  })

  server.registerTool('get_collects', {
    title: "Read a test person's cards",
    description: "Read the cards one test person holds in a set of your test app: each card's key, type, parent, first and last collect time and count, and the counts by card type. Name the person by their test id, which starts test_ (such as test_demo); send up to three ids of the same person. Needs a test key (pck_test-...), in the X-Pincast-Key header or the key argument; this server refuses live keys. For a set's totals (collects and players), use get_set. Calls GET /v1/sets/{set}/collects.",
    inputSchema: {
      set: z.string().regex(SET_ID_RE, 'Send a set id of up to 64 characters, each a lowercase letter, a digit, _ or -, starting with a letter or digit.')
        .describe('The set id your app chose, such as central-park-trees.'),
      actor: z.union([z.string().max(255), z.array(z.string().max(255)).min(1).max(3)])
        .describe('The test person\'s id, which starts test_ (such as test_demo), or a list of up to three ids of the same person.'),
      key: keyArg,
    },
    annotations: { ...READ, openWorldHint: true },
  }, async ({ set, actor, key }) => {
    const chosen = chooseKey('get_collects', { header: headerKey, argument: key })
    if (chosen.refusal) return refused(chosen.refusal)
    const actors = Array.isArray(actor) ? actor : [actor]
    if (!actors.every(isTestPerson)) {
      return refused({
        code: 'test_person_required',
        message: `Under a test key, every actor id must start test_ and fit ${TEST_PERSON_RE}. Nothing was sent to Pincast.`,
        fix: FIXES.test_person_required,
      })
    }
    try {
      const data = await client(chosen.key).getCollects(set, { actor: actors })
      return { content: [text(data)], structuredContent: data }
    } catch (error) { return fromClientError(error) }
  })

  return server
}
