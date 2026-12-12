// The MCP server: nine tools, five that read, two that write to a test app, and two that answer
// from what this server knows (the command that makes a test app, where its claim link went). With
// sign-in on there is a tenth, list_my_apps, for the signed-in person's own apps. A fresh server is
// made for every request (the server keeps no sessions), with the X-Pincast-Key header of that
// request, if any, the person the handler checked, and the API's base address. Every keyed call to
// Pincast goes through @pincast/api; list_my_apps calls the developer API with this server's own
// token (src/auth.js). Errors reach the agent as code, message and fix only; nothing here logs.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { DEFAULT_BASE_URL, Pincast, PincastError, TEST_PERSON_RE, isTestPerson, keyInfo } from '@pincast/api'
import { z } from 'zod'
import { loadIndex, search } from './docs.js'
import { FIXES, knownCodes, lookupError } from './errors.js'
import { APPS_READ, ON_BEHALF_HEADER } from './auth.js'
import { chooseKey } from './keys.js'
import { NAME, VERSION } from './version.js'

// The tools that need sign-in, and the permission each needs. The handler refuses a tools/call of
// one without a token holding it (401 or 403), before the tool runs.
export const SIGNED_IN_TOOLS = Object.freeze({ list_my_apps: APPS_READ })

const SET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const CARD_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/
const CARD_TYPE_RE = /^[a-z][a-z0-9_-]{0,31}$/
const FOLDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const WEB_RE = /^https?:\/\//

export const INSTRUCTIONS = [
  'Pincast is a platform for real-world play: apps register card sets on the Placecard registry and record a collect each time a person collects a card.',
  'Use these tools while building an app on Pincast.',
  'search_docs searches the developer docs at docs.pincast.fm, and is the place to start for any how-to question.',
  'get_error explains an API error code (the data.code of a refused call) and its fix.',
  'list_apps lists the apps in Pincast\'s public directory.',
  'start_test_app hands back the one command that makes a test app and its key on your own machine; this server never makes a test app itself.',
  'put_set registers or updates a test app\'s set and its cards, record_collect records a collect for a test person (an id that starts test_), and get_set and get_collects read them back.',
  'get_claim_link says where the link that claims a test app was printed and what claiming does.',
  'Every tool that takes a key needs a test key (pck_test-...), sent in the X-Pincast-Key header or as the key argument.',
  'This server refuses live keys and holds no key of its own, so nothing it writes is live data.',
].join(' ')

const ENV_INSTRUCTIONS = INSTRUCTIONS.replace(
  'sent in the X-Pincast-Key header or as the key argument.',
  'set in the PINCAST_KEY environment variable or sent as the key argument.',
)

// Added to INSTRUCTIONS when sign-in is on
export const SIGNED_IN_INSTRUCTIONS = 'list_my_apps lists the apps you own on Pincast, test and live. It needs you signed in with your Pincast account: the first call makes your MCP client sign you in at id.pincast.fm. It only reads, and it never uses a key.'

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
const keyArgFor = (envKey) => z.string().max(512).optional()
  .describe(envKey
    ? 'Your test app\'s key, which starts pck_test-. Leave it out when PINCAST_KEY is already set in the environment. Live keys are refused.'
    : 'Your test app\'s key, which starts pck_test-. Leave it out when the client already sends it in the X-Pincast-Key header. Live keys are refused.')
const setArg = z.string().regex(SET_ID_RE, 'Send a set id of up to 64 characters, each a lowercase letter, a digit, _ or -, starting with a letter or digit.')
  .describe('The set id your app chose, such as central-park-trees.')
const cardKey = z.string().regex(CARD_KEY_RE, 'Send a card key of up to 128 characters: letters, digits and : _ . or -, starting with a letter or digit.')

// One card as the API file's Card schema has it. Fields left out are left out of the call.
const cardSchema = z.object({
  key: cardKey.describe('Your app\'s own id for the card, unique in the set, such as tree:2614648.'),
  type: z.string().regex(CARD_TYPE_RE, 'Send a card type that is one lowercase word of up to 32 characters, such as species.')
    .describe('Your app\'s word for the kind of card, such as species or tree.'),
  title: z.string().min(1).max(200).describe('The title printed on the card.'),
  parent: cardKey.optional().describe('The key of the card this one belongs to (a tree card\'s species card). It has to be in the same call or already registered.'),
  subtitle: z.string().max(200).optional().describe('A second line under the title.'),
  fact: z.string().max(300).optional().describe('One short fact for the card\'s face.'),
  rarity: z.string().max(32).optional().describe('Your app\'s own word for how rare it is, printed as given.'),
  foil: z.boolean().optional().describe('Only true makes a foil card.'),
  image: z.object({
    url: z.string().max(1000).regex(WEB_RE, 'Send an http or https address.').optional().describe('The picture\'s address.'),
    credit: z.string().max(300).optional().describe('Who made the picture.'),
    license: z.string().max(100).optional().describe('Its license, such as CC BY-SA 4.0.'),
  }).strict().optional().describe('The card\'s picture.'),
  url: z.string().max(1000).regex(WEB_RE, 'Send an http or https address.').optional().describe('Where your app plays this card.'),
  lat: z.number().min(-90).max(90).optional().describe('Where the card is, sent with lng.'),
  lng: z.number().min(-180).max(180).optional().describe('Sent with lat.'),
  data: z.record(z.string(), z.unknown()).optional().describe('Anything else the card\'s face needs, under 8000 characters as JSON.'),
  status: z.enum(['active', 'retired']).optional().describe('retired keeps the card with the people who hold it and takes no new collects. Default active.'),
}).strict()

const text = (value) => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) })
const ok = (lines, structured) => ({ content: [text(lines)], ...(structured ? { structuredContent: structured } : {}) })
const counts = (obj) => Object.entries(obj || {}).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'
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

// After init, the agent sends and reads data with the pincast command, which reads the key from .env,
// so the key never passes through the conversation (adoption lane CR-10).
const COMMAND_GUIDE = 'https://docs.pincast.fm/guides/pincast-command'
const PINCAST_COMMANDS = [
  'npx @pincast/cli sets put <file> --set <set>',
  'npx @pincast/cli sets get <set>',
  'npx @pincast/cli collect <set> <card>',
  'npx @pincast/cli collects <set>',
]

// What start_test_app answers. Design 6.1: the no-account route is limited per source address,
// so the agent makes its test app from its own machine and this server never calls the route.
export function testAppAnswer(baseUrl, folder, keySource = 'header') {
  const envKey = keySource === 'env'
  const dir = folder || 'pincast-app'
  const command = `npx @pincast/cli init${folder ? ` ${folder}` : ''} --json`
  const curl = `curl -X POST ${baseUrl}/test-apps`
  const elsewhere = baseUrl !== DEFAULT_BASE_URL
  const lines = [
    'Run this one command on your own machine, in the folder where the app should go:',
    '',
    `  ${command}`,
    '',
    ...(elsewhere ? [`This server calls the API at ${baseUrl}, not ${DEFAULT_BASE_URL}, so make the test app there too: run the command with PINCAST_API=${baseUrl} set, or add --api ${baseUrl}.`, ''] : []),
    `It needs Node 20.12 or later and no account. It copies a small starter app into ./${dir} (a new or empty folder), asks Pincast for one test app, writes the app's test key to ${dir}/.env, and sends the starter's set (old-town-lanterns) and one test collect for test_demo.`,
    '',
    'It prints one JSON object: ok, app.id (test- and 10 letters or digits), folder, env (the path of .env), keyIn ({ file, name: "PINCAST_KEY" }), actor (test_demo), claimUrl (the link that claims the app), api, firstRun and next.',
    `It never prints the key. It saves it in ${dir}/.env as PINCAST_KEY, and the claim link there too, as PINCAST_CLAIM_URL.`,
    '',
    `Then send and read data with the pincast command, run in ${dir}:`,
    '',
    ...PINCAST_COMMANDS.map((c) => `  ${c}`),
    '',
    `Each reads the key from .env itself, so the key never enters this conversation. Guide: ${COMMAND_GUIDE}`,
    envKey
      ? 'In a client without a shell, the developer sets the key once in the PINCAST_KEY environment variable in the client\'s settings for this server, and this server\'s key tools use it: put_set, record_collect, get_set, get_collects and get_claim_link.'
      : 'In a client without a shell, the developer sets the key once as the X-Pincast-Key header in the client\'s settings for this server, and this server\'s key tools use it: put_set, record_collect, get_set, get_collects and get_claim_link.',
    '',
    `A second way, without Node: ${curl}`,
    'Its JSON answer holds the key itself (key) and the claim link (claim.url). Each appears only in that answer, so save both.',
    '',
    'Each run makes a new test app, so run it once, and again only after a failure. One source can make 2 test apps every 10 minutes. A test app holds 3 sets, 200 cards and 1,000 collects, writes only for test people (ids that start test_), and ends after 7 days unless it is claimed (get_claim_link says how).',
    'Why on your machine: Pincast counts test apps by the address that asks, so if this server made them, every agent would share its 2 every 10 minutes.',
  ]
  return ok(lines.join('\n'), {
    command,
    folder: dir,
    env: `${dir}/.env`,
    keyIn: { file: `${dir}/.env`, name: 'PINCAST_KEY' },
    claimLinkIn: { printedAs: 'claimUrl', file: `${dir}/.env`, name: 'PINCAST_CLAIM_URL' },
    prints: ['ok', 'app', 'folder', 'env', 'keyIn', 'actor', 'claimUrl', 'api', 'firstRun', 'next'],
    passKey: envKey ? { argument: 'key', env: 'PINCAST_KEY' } : { argument: 'key', header: 'X-Pincast-Key' },
    then: { folder: dir, commands: PINCAST_COMMANDS, keyFrom: `${dir}/.env`, guide: COMMAND_GUIDE },
    curl,
    api: baseUrl,
  })
}

// What get_claim_link answers. The link holds a one-time code that exists whole only in the answer
// that made the app (Pincast keeps its hash), so the tool says where that answer went.
export function claimLinkAnswer(app) {
  const lines = [
    `Your test app ${app} has one claim link, and it was shown only in the answer that made the app. Pincast keeps only a hash of its code, so neither Pincast nor this server can fetch the link again. This tool sent nothing to Pincast.`,
    '',
    'Where it was printed:',
    '1. npx @pincast/cli init --json printed it as claimUrl, and saved it in the app folder\'s .env as PINCAST_CLAIM_URL.',
    '2. npm create pincast printed it once, and saved it in .env as PINCAST_CLAIM_URL.',
    '3. POST /test-apps answered it as claim.url.',
    '',
    'What claiming does: open the link in a browser while signed in to Pincast and tap Claim this app (signed out, the page offers Sign in to claim and brings you back). The app joins your account and opens on the dashboard. The app and its key stop expiring, so .env keeps working. Its room grows from 3 sets, 200 cards and 1,000 collects to 20 sets, 2,000 cards and 20,000 collects. And you can take it live.',
    '',
    'The link works once, and it ends with its test app, 7 days after the app was made, unless the app is claimed. One account holds up to 10 apps. If the link is lost along with .env, this app can\'t be claimed: make a new one with start_test_app, or make an app on the dashboard, which has no claim step.',
  ]
  return ok(lines.join('\n'), {
    app,
    fetchable: false,
    printedIn: [
      { by: 'npx @pincast/cli init --json', as: 'claimUrl', savedIn: '.env', name: 'PINCAST_CLAIM_URL' },
      { by: 'npm create pincast', as: 'printed once', savedIn: '.env', name: 'PINCAST_CLAIM_URL' },
      { by: 'POST /test-apps', as: 'claim.url' },
    ],
    claiming: { worksOnce: true, endsAfterDays: 7, roomBefore: { sets: 3, cards: 200, collects: 1000 }, roomAfter: { sets: 20, cards: 2000, collects: 20000 } },
  })
}

// The signed-in person's apps from GET /developer/apps, asked with this server's own token and the
// person named in Pincast-On-Behalf-Of. The person's own token is never sent. A 401 from the API on a
// token this server kept makes it get a new one and ask once more.
async function myApps({ upstream, person, fetch: fetchImpl = globalThis.fetch }) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let token
    try {
      token = await upstream.token()
    } catch {
      return refused({ code: 'signin_service_unavailable', message: 'This server could not get its own token from id.pincast.fm to ask for your apps.', fix: 'Try again in a minute. Your sign-in is fine.' })
    }
    let res
    try {
      res = await fetchImpl(`${upstream.api}/developer/apps`, {
        headers: { authorization: `Bearer ${token}`, [ON_BEHALF_HEADER.toLowerCase()]: person, accept: 'application/json', 'user-agent': `pincast-mcp/${VERSION}` },
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      })
    } catch {
      return refused({ code: 'no_answer', message: 'Pincast did not answer.', fix: 'Pincast did not answer. Try again in a minute.' })
    }
    let data = null
    try { data = await res.json() } catch { data = null }
    if (res.ok && Array.isArray(data?.apps)) return { apps: data.apps }
    if (res.status === 401 && attempt === 0) { upstream.drop(); continue }
    const code = typeof data?.data?.code === 'string' ? data.data.code : `http_${res.status}`
    return refused({
      code,
      message: typeof data?.message === 'string' ? data.message : `Pincast answered ${res.status}.`,
      fix: typeof data?.data?.fix === 'string' ? data.data.fix : FIXES[code] || 'Try again in a minute.',
    })
  }
}

const appLine = (a) => {
  const live = a.live ? `, live as ${a.live.id}${a.live.listed ? ', listed' : ''}${a.live.reviewState ? `, review ${a.live.reviewState}` : ''}` : ''
  return `${a.id}: ${a.name} (${a.state}${live})`
}

// signedIn: { person, clientId, scopes } from the handler's check, or null. upstream: this server's
// own token for the developer API and its address, or null when sign-in is off. keySource is
// 'header' (HTTP default) or 'env' (stdio, where the configured key comes from PINCAST_KEY).
export function createMcpServer({ baseUrl, headerKey = null, keySource = 'header', fetch, signedIn = null, upstream = null } = {}) {
  const envKey = keySource === 'env'
  const keyPlace = envKey ? 'the PINCAST_KEY environment variable' : 'the X-Pincast-Key header'
  const keyArg = keyArgFor(envKey)
  const baseInstructions = envKey ? ENV_INSTRUCTIONS : INSTRUCTIONS
  const instructions = upstream ? `${baseInstructions} ${SIGNED_IN_INSTRUCTIONS}` : baseInstructions
  const server = new McpServer({ name: NAME, title: 'Pincast', version: VERSION }, { instructions })
  const client = (key) => new Pincast({ key: key ?? null, baseUrl, fetch, timeoutMs: 8000, retries: 1, maxRetryWait: 5 })
  const api = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  // Each tool's title also goes in its annotations, where Claude's connector directory reads it (CR-15).
  const registerTool = server.registerTool.bind(server)
  server.registerTool = (name, config, handler) =>
    registerTool(name, { ...config, annotations: { title: config.title, ...config.annotations } }, handler)

  server.registerTool('search_docs', {
    title: 'Search the Pincast docs',
    description: 'Use when you need to know how to do something with Pincast or its Placecard API, before you write the code. Search the Pincast developer docs (docs.pincast.fm): the quickstart, the guides, the concepts and the API reference for building card apps on the Placecard registry. Start here for any how-to question: making a test app, writing sets and cards, recording collects, signing people in, test and live keys, limits, going live. Answers the best matching sections with their titles, page addresses and short excerpts. Add .md to a page address for the whole page as Markdown. No key needed.',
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
    description: 'Use when a Pincast API call was refused and you have its error code or message. Look up a Pincast API error code, the data.code of a refused call (such as key_missing, set_not_registered or test_limit_reached): its HTTP status, what it means, how to fix it, and the doc pages that mention it. A whole error message works too: the first code in it is looked up. An unknown code answers with every known code. No key needed.',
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
    description: `Read one of your test app's card sets back from Pincast: its name and meta, its active cards counted by type, how many collects it has and how many people made them, and whether it lists (and why not). Needs a test key (pck_test-...), in ${keyPlace} or the key argument; this server refuses live keys. Calls GET /v1/sets/{set}.`,
    inputSchema: {
      set: setArg,
      key: keyArg,
    },
    annotations: { ...READ, openWorldHint: true },
  }, async ({ set, key }) => {
    const chosen = chooseKey('get_set', { header: headerKey, argument: key, source: keySource })
    if (chosen.refusal) return refused(chosen.refusal)
    try {
      const data = await client(chosen.key).getSet(set)
      return { content: [text(data)], structuredContent: data }
    } catch (error) { return fromClientError(error) }
  })

  server.registerTool('get_collects', {
    title: "Read a test person's cards",
    description: `Read the cards one test person holds in a set of your test app: each card's key, type, parent, first and last collect time and count, and the counts by card type. Name the person by their test id, which starts test_ (such as test_demo); send up to three ids of the same person. Needs a test key (pck_test-...), in ${keyPlace} or the key argument; this server refuses live keys. For a set's totals (collects and players), use get_set. Calls GET /v1/sets/{set}/collects.`,
    inputSchema: {
      set: setArg,
      actor: z.union([z.string().max(255), z.array(z.string().max(255)).min(1).max(3)])
        .describe('The test person\'s id, which starts test_ (such as test_demo), or a list of up to three ids of the same person.'),
      key: keyArg,
    },
    annotations: { ...READ, openWorldHint: true },
  }, async ({ set, actor, key }) => {
    const chosen = chooseKey('get_collects', { header: headerKey, argument: key, source: keySource })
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

  server.registerTool('start_test_app', {
    title: 'Make a test app (the command to run)',
    description: `Use when you need a Pincast key to build or try something and have none yet. How to make a Pincast test app and its test key, with no account: answers the one command to run on your own machine, npx @pincast/cli init --json, and the curl call that does the same. Says what the command prints, where it saves the key (.env, as PINCAST_KEY) and the claim link, and how to send and read data next with the pincast command, which reads the key from .env, so the key never enters the conversation (a client without a shell sets ${keyPlace} for this server's key tools). This tool makes no app itself and calls nothing: Pincast limits test apps by the address that asks, so each agent makes its own. No key needed.`,
    inputSchema: {
      folder: z.string().regex(FOLDER_RE, 'Send a folder name of up to 64 letters, digits, dots, _ or -, starting with a letter or digit.').optional()
        .describe('The folder the command makes the app in, new or empty, such as my-app. Default pincast-app.'),
    },
    annotations: { ...READ, openWorldHint: false },
  }, async ({ folder }) => testAppAnswer(api, folder, keySource))

  server.registerTool('put_set', {
    title: "Register or update a test app's set",
    description: `Register a card set in your test app, or update it and its cards: the set's name and meta, and any cards to add or change. Cards are matched by key: a new key adds a card, a known key updates it, and a card left out is kept as it is (send it with status retired to retire it). A card's parent may be in the same call or already registered. One bad card fails the whole call and nothing is written. Safe to send again: an unchanged card stays unchanged. A test app holds 3 sets and 200 cards until it is claimed. Needs a test key (pck_test-...), in ${keyPlace} or the key argument; this server refuses live keys. Calls PUT /v1/sets/{set}.`,
    inputSchema: {
      set: setArg,
      name: z.string().min(1).max(120).describe('The set\'s name, such as Central Park Trees.'),
      meta: z.record(z.string(), z.unknown()).optional()
        .describe('Anything about the set your app wants kept, under 8000 characters as JSON, such as { "city": "New York" }. listed: false keeps the set off public pages.'),
      cards: z.array(cardSchema).max(5000).optional()
        .describe('The cards to add or update. Each needs key, type and title. Leave it out to change only the name and meta.'),
      key: keyArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ set, name, meta, cards, key }) => {
    const chosen = chooseKey('put_set', { header: headerKey, argument: key, source: keySource })
    if (chosen.refusal) return refused(chosen.refusal)
    const body = { name, ...(meta ? { meta } : {}), ...(cards ? { cards } : {}) }
    try {
      const data = await client(chosen.key).putSet(set, body)
      const n = cards?.length ?? 0
      const c = data?.cards || {}
      const said = `Set ${data.set} ${data.setCreated ? 'is registered' : 'is updated'}: ${data.name}. ${n} card${n === 1 ? '' : 's'} sent: ${c.created ?? 0} new, ${c.updated ?? 0} updated, ${c.unchanged ?? 0} unchanged. Active cards: ${counts(data.active)}.`
      return { content: [text(said), text(data)], structuredContent: data }
    } catch (error) { return fromClientError(error) }
  })

  server.registerTool('record_collect', {
    title: 'Record a collect for a test person',
    description: `Record that a test person collected a card in your test app. Name the card by its key (register it first with put_set), or send the whole card to register it in the same call. The person is a test id that starts test_ (such as test_demo); any other id is refused before anything is sent. A card's parent is held through it and recorded with it. Each call without at counts one more collect, so send at to make a resend safe. A test app holds 1,000 collects until it is claimed. Needs a test key (pck_test-...), in ${keyPlace} or the key argument; this server refuses live keys. Calls POST /v1/sets/{set}/collects. Read it back with get_collects.`,
    inputSchema: {
      set: setArg,
      card: z.union([cardKey, cardSchema])
        .describe('The card\'s key, such as tree:2614648, or the whole card (key, type, title and the rest) to register or update it first.'),
      actor: z.string().max(255)
        .describe('The test person who collected it: an id that starts test_, such as test_demo or test_ana-lee.'),
      at: z.string().min(1).max(64).optional()
        .describe('When it was collected, as an ISO time such as 2026-11-24T15:04:05Z: not in the future and not before 2015. Leave it out for now.'),
      lat: z.number().min(-90).max(90).optional().describe('Where it was collected, sent with lng.'),
      lng: z.number().min(-180).max(180).optional().describe('Sent with lat.'),
      accuracy: z.number().min(0).optional().describe('How sure the place is, in metres.'),
      key: keyArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ set, card, actor, at, lat, lng, accuracy, key }) => {
    const chosen = chooseKey('record_collect', { header: headerKey, argument: key, source: keySource })
    if (chosen.refusal) return refused(chosen.refusal)
    if (!isTestPerson(actor)) {
      return refused({
        code: 'test_person_required',
        message: `record_collect records collects for test people only, and that actor isn't one: a test person's id starts test_ and fits ${TEST_PERSON_RE}. Nothing was sent to Pincast.`,
        fix: FIXES.test_person_required,
      })
    }
    const body = {
      card,
      actor: { id: actor, source: 'anonymous' },
      ...(at != null ? { at } : {}),
      ...(lat != null ? { lat } : {}),
      ...(lng != null ? { lng } : {}),
      ...(accuracy != null ? { accuracy } : {}),
    }
    try {
      const data = await client(chosen.key).postCollect(set, body)
      const cardKeySent = typeof card === 'string' ? card : card.key
      const said = `Collected ${data?.card?.key ?? cardKeySent} in ${set} for ${actor}: ${data.first ? 'the first time' : `${data.count} times now`}${data.parent ? `, with its parent ${data.parent.key}` : ''}. Read it back with get_collects.`
      return { content: [text(said), text(data)], structuredContent: data }
    } catch (error) { return fromClientError(error) }
  })

  server.registerTool('get_claim_link', {
    title: "Where a test app's claim link is",
    description: `Use when the person you're building for wants the test app in their own Pincast account. Where the link that claims your test app was printed, and what claiming does. The link exists whole only in the answer that made the app (Pincast keeps only a hash of its code), so this tool can't fetch it again; it says where that answer put it: claimUrl in npx @pincast/cli init --json, PINCAST_CLAIM_URL in the app's .env, or claim.url from POST /test-apps. Needs a test key (pck_test-...), in ${keyPlace} or the key argument, to name the app; it sends nothing to Pincast. This server refuses live keys.`,
    inputSchema: {
      key: keyArg,
    },
    annotations: { ...READ, openWorldHint: false },
  }, async ({ key }) => {
    const chosen = chooseKey('get_claim_link', { header: headerKey, argument: key, source: keySource })
    if (chosen.refusal) return refused(chosen.refusal)
    return claimLinkAnswer(keyInfo(chosen.key).app)
  })

  if (upstream) {
    server.registerTool('list_my_apps', {
      title: 'List your own Pincast apps',
      description: "List the apps you own on Pincast, newest first: each app's id (test- and 10 letters or digits), name, home address, state (test, in_review, listed or declined), when it was made, claimed and ends, and once it has gone live its live id, whether it is listed and where its review stands. Needs you signed in with your Pincast account at id.pincast.fm, with the apps:read permission; the first call makes your MCP client sign you in. Takes no key and shows nobody else's apps. Read only. Calls GET /v1/developer/apps for you.",
      inputSchema: {},
      annotations: { ...READ, openWorldHint: true },
    }, async () => {
      if (!signedIn) return refused({ code: 'signin_required', message: 'list_my_apps needs you signed in with your Pincast account.', fix: 'Sign in through your MCP client: it asks id.pincast.fm when this server answers 401.' })
      const got = await myApps({ upstream, person: signedIn.person, fetch })
      if (!got.apps) return got
      const n = got.apps.length
      const said = n
        ? `You own ${n} app${n === 1 ? '' : 's'} on Pincast:\n${got.apps.map(appLine).join('\n')}`
        : 'You own no apps on Pincast yet. start_test_app makes a test app, and claiming it adds it to your account.'
      return { content: [text(said)], structuredContent: { person: signedIn.person, apps: got.apps } }
    })
  }

  return server
}
