// The docs copy, its index and search, and the error table built from it. No network.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { errorCodes } from '@pincast/api'
import { DOCS_FILE, SOURCE_FILE, anchor, buildIndex, errorTable, loadIndex, parseDocs, search, words } from '../src/docs.js'
import { FIXES, lookupError } from '../src/errors.js'

const SAMPLE = [
  '# Site name',
  '',
  '> A blurb before the first page.',
  '',
  '# First page',
  'Source: https://docs.example/first',
  '',
  'The first page opens here.',
  '',
  '```bash theme={null}',
  '# not a page',
  'Source: https://docs.example/fake',
  '## not a heading',
  '```',
  '',
  '## Make a `thing`',
  'Things are made with care.',
  '',
  '### 1. The small step',
  'Small steps count.',
  '',
  '# Second page',
  'Source: https://docs.example/second',
  'Only an opening.',
].join('\n')

test('parseDocs cuts pages at "# Title" plus "Source:", and sections at headings outside code', () => {
  const pages = parseDocs(SAMPLE)
  assert.deepEqual(pages.map((p) => [p.title, p.url, p.sections.length]), [
    ['First page', 'https://docs.example/first', 3],
    ['Second page', 'https://docs.example/second', 1],
  ])
  const [intro, make, step] = pages[0].sections
  assert.equal(intro.heading, null)
  assert.match(intro.text, /# not a page\nSource: https:\/\/docs\.example\/fake\n## not a heading/)
  assert.ok(!intro.text.includes('theme={null}'))
  assert.equal(make.heading, 'Make a thing')
  assert.equal(make.anchor, 'make-a-thing')
  assert.equal(step.heading, 'Make a thing > 1. The small step')
  assert.equal(step.anchor, '1-the-small-step')
})

test('words folds plurals and endings, and keeps an error code whole and split', () => {
  assert.deepEqual(words('The Collects of sets'), ['collect', 'set'])
  assert.deepEqual(words('key_missing'), ['key_missing', 'key', 'miss'])
  assert.deepEqual(words('Collected, collecting'), ['collect', 'collect'])
  assert.equal(anchor('4. Claim your app'), '4-claim-your-app')
})

test('search ranks, bounds excerpts and answers nothing for no match', () => {
  const index = buildIndex(SAMPLE)
  const r = search(index, 'small steps')
  assert.equal(r[0].title, 'First page > Make a thing > 1. The small step')
  assert.equal(r[0].url, 'https://docs.example/first#1-the-small-step')
  assert.deepEqual(search(index, 'qqq zzkw'), [])
  assert.deepEqual(search(index, 'the of'), [])
  assert.equal(search(index, 'page', 1).length, 1)
})

test('the docs copy in the repo matches its source note', () => {
  const text = readFileSync(DOCS_FILE, 'utf8')
  const source = JSON.parse(readFileSync(SOURCE_FILE, 'utf8'))
  assert.equal(source.url, 'https://docs.pincast.fm/llms-full.txt')
  assert.equal(source.bytes, Buffer.byteLength(text))
  assert.equal(source.sha256, createHash('sha256').update(text).digest('hex'))
  assert.match(source.fetchedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/)
  const index = loadIndex()
  assert.equal(index.pages.length, source.pages)
  assert.equal(index.sections.length, source.sections)
  for (const p of index.pages) assert.match(p.url, /^https:\/\/docs\.pincast\.fm\//)
})

test('the real docs answer the questions an agent asks first', () => {
  const index = loadIndex()
  const top = (q) => search(index, q, 3).map((r) => r.url)
  assert.ok(top('claim link').some((u) => u.startsWith('https://docs.pincast.fm/quickstart')))
  assert.ok(top('make a test app').some((u) => /test-apps|test-and-live|quickstart/.test(u)))
  assert.ok(top('sign a person in').some((u) => u.startsWith('https://docs.pincast.fm/guides/sign-in')))
  assert.ok(top('key_missing').some((u) => u.startsWith('https://docs.pincast.fm/api-reference/errors')))
})

test('every code on the errors page has a fix, covering every code the typed package knows', () => {
  const table = errorTable(loadIndex())
  assert.equal(table.url, 'https://docs.pincast.fm/api-reference/errors')
  for (const code of errorCodes) {
    assert.ok(Object.hasOwn(table.codes, code), `missing from errors page: ${code}`)
    assert.ok(Object.hasOwn(FIXES, code), `missing from FIXES: ${code}`)
  }
  assert.deepEqual(Object.keys(table.codes).sort(), Object.keys(FIXES).sort())
  for (const [code, row] of Object.entries(table.codes)) {
    assert.ok(row.status >= 400 && row.status < 600, code)
    assert.ok(row.when.length > 10, code)
    assert.ok(!row.when.includes('`'), code)
  }
})

test('lookupError answers a code with its row, fix and other mentions, and null for others', () => {
  const index = loadIndex()
  const a = lookupError(index, ' KEY_EXPIRED ')
  assert.equal(a.code, 'key_expired')
  assert.equal(a.status, 403)
  assert.equal(a.fix, FIXES.key_expired)
  const b = lookupError(index, 'token_other_app')
  assert.ok(b.mentions.some((m) => m.url.startsWith('https://docs.pincast.fm/guides/sign-in') && /PINCAST_SIGNIN_CLIENT_ID/.test(m.says)))
  const c = lookupError(index, 'origin_refused')
  assert.equal(c.code, 'origin_refused')
  assert.equal(c.status, 403)
  assert.equal(c.fix, FIXES.origin_refused)
  assert.equal(lookupError(index, 'not_a_code'), null)
})
