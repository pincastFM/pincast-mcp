// Error codes: the list is the typed package's errorCodes (from the API file); what each means is
// the errors page's Codes table, read from the docs copy; the fix is one sentence per code below,
// taken from the docs' own words where a page gives one. Other doc pages that name the code are
// added, with their table line when the mention is one.
import { errorCodes } from '@pincast/api'
import { errorTable } from './docs.js'

export const FIXES = Object.freeze({
  key_missing: 'Send your app key in the X-Pincast-Key header, from your server.',
  key_invalid: 'Send a key your app holds, copied whole from your dashboard or .env, that has not been revoked.',
  key_expired: "Send your app's newer key.",
  key_conflict: 'Send one key header, X-Pincast-Key.',
  key_ability_missing: 'Send a restricted or browser key that names the ability this call needs, or your secret key from your server.',
  key_kind_refused: 'Send your secret or restricted key, from your server.',
  origin_refused: 'Send an Origin header matching one of the web addresses listed on this browser key, or call from your server with a secret or restricted key.',
  rate_limited: 'Wait the seconds in Retry-After, then send the call again.',
  quota_exceeded: 'Wait the seconds in Retry-After (the quota counts each UTC day), then send the call again.',
  test_person_required: 'Under a test key, name only test people, whose ids start test_ (such as test_demo), and send no sign-in token.',
  test_limit_reached: 'The test app is full: claim it with its claim link, or take it live, for more room. Nothing was written.',
  test_apps_limit: 'Wait the seconds in Retry-After, then make the test app again.',
  browser_not_allowed: 'Call POST /test-apps from your server or the command line, not from a web page.',
  set_id_invalid: 'Send a set id of up to 64 characters, each a lowercase letter, a digit, _ or -, starting with a letter or digit.',
  idempotency_key_invalid: 'Send an Idempotency-Key of 1 to 255 visible ASCII characters with no spaces, such as a UUID.',
  body_not_json: 'Send the body as a JSON object, with Content-Type: application/json.',
  field_required: 'Send the field that data.field names, and not blank.',
  field_invalid: "Send the field that data.field names with the type, shape, length or range the API reference gives; the answer's fix says which.",
  too_many_cards: 'Send at most 5,000 cards in one call and the rest in later calls: a card left out of a call is kept.',
  duplicate_card_key: 'Send each card key once in a call. data.field names the second card with it.',
  parent_not_registered: "Send the parent card in the same call, or register it first. data.field names the first card whose parent is missing.",
  too_many_actors: 'Send at most three actor ids, all for the same person.',
  same_player: "Send a claim whose from (this device's guest token) and to (the person who signed in) are different ids.",
  set_not_registered: 'Register the set with PUT /sets/{set} first, or check the set id: an app reads only its own sets.',
  card_not_registered: 'Register the card with PUT /sets/{set}, or send the whole card in the collect.',
  card_retired: 'Collect a card that is not retired. A retired card stays with the people who hold it.',
  actor_signed_in: "Send this person's collects under the id they signed in with, not a guest token.",
  idempotency_key_reused: 'Send a new Idempotency-Key for a new request.',
  token_invalid: "Send the id_token unchanged. The answer's data.fix names the check that failed.",
  token_expired: 'Have the person sign in again, and send the fresh token.',
  token_other_app: "Send a token made for your own app's sign-in client, and check PINCAST_SIGNIN_CLIENT_ID against your app's Sign-in tab.",
  person_not_signed_in: 'Send the person\'s sign-in token with POST /people, then send the call again.',
  signin_check_unavailable: 'Wait the seconds in Retry-After, then send the same call again.',
})

const ALL_CODES = Object.freeze([...new Set([...errorCodes, ...Object.keys(FIXES)])])

export const knownCodes = () => [...ALL_CODES]

// The answer for one code, or null when it isn't a Pincast error code.
export function lookupError(index, code) {
  const c = String(code ?? '').trim().toLowerCase()
  if (!ALL_CODES.includes(c)) return null
  const table = errorTable(index)
  const row = table.codes[c] || null
  const mentions = []
  const tick = `\`${c}\``
  for (const s of index.sections) {
    if (s.url === `${table.url}#codes` || !s.text.includes(tick)) continue
    const line = s.text.split('\n').find((l) => l.includes(tick))
    const said = line && /^\|.*\|\s*$/.test(line.trim())
      ? line.trim().replace(/^\|\s*|\s*\|$/g, '').split(/\s*\|\s*/).slice(1).join(': ').replace(/`/g, '')
      : null
    mentions.push({ title: s.title, url: s.url, ...(said ? { says: said } : {}) })
    if (mentions.length >= 4) break
  }
  return {
    code: c,
    status: row?.status ?? null,
    meaning: row?.when ?? null,
    fix: FIXES[c] ?? null,
    page: table.url ? `${table.url}#codes` : null,
    mentions,
  }
}
