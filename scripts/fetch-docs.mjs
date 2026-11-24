// npm run docs: fetch the published docs once and keep them as the search index's source.
// One GET of https://docs.pincast.fm/llms-full.txt (every docs page as Markdown, in one file),
// saved to docs/llms-full.txt, with docs/source.json noting where and when it came from.
// No retries: if the fetch fails, nothing is changed and the script exits 1.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { parseDocs } from '../src/docs.js'

const URL_FULL = process.env.PINCAST_DOCS_URL || 'https://docs.pincast.fm/llms-full.txt'
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const userAgent = `pincast-mcp-build/${pkg.version}`

const res = await fetch(URL_FULL, { headers: { 'user-agent': userAgent, accept: 'text/plain' }, signal: AbortSignal.timeout(30_000) })
  .catch((error) => { console.error(`docs: no answer from ${URL_FULL} (${error?.message || error})`); process.exit(1) })
if (!res.ok) { console.error(`docs: ${URL_FULL} answered ${res.status}`); process.exit(1) }
const text = await res.text()
const pages = parseDocs(text)
if (!pages.length) { console.error(`docs: ${URL_FULL} has no pages this script can read; nothing changed`); process.exit(1) }

writeFileSync(new URL('../docs/llms-full.txt', import.meta.url), text)
const source = {
  url: URL_FULL,
  fetchedAt: new Date().toISOString(),
  bytes: Buffer.byteLength(text),
  sha256: createHash('sha256').update(text).digest('hex'),
  userAgent,
  pages: pages.length,
  sections: pages.reduce((n, p) => n + p.sections.length, 0),
}
writeFileSync(new URL('../docs/source.json', import.meta.url), `${JSON.stringify(source, null, 2)}\n`)
console.log(`docs: ${source.pages} pages, ${source.sections} sections, ${source.bytes} bytes, sha256 ${source.sha256.slice(0, 12)}, fetched ${source.fetchedAt}`)
