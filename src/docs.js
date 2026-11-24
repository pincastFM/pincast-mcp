// The docs index: the published docs as one Markdown file (docs/llms-full.txt, fetched by
// npm run docs), cut into pages and their sections, with a small scored keyword search over them.
// No search dependency and no network: everything here reads the copy in the repo.
import { readFileSync } from 'node:fs'

export const DOCS_FILE = new URL('../docs/llms-full.txt', import.meta.url)
export const SOURCE_FILE = new URL('../docs/source.json', import.meta.url)

const STOP = new Set(('a an and are as at be by can do does for from has have how i if in into is it its me my of on or ' +
  'so that the their them then there this to was what when where which who why will with you your').split(' '))

// Words of a text, lowercased and folded (below). A word with an underscore (an error code)
// is kept whole, unfolded, and also split, so key_missing matches "key missing" and the reverse.
export function words(text) {
  const out = []
  for (const raw of String(text).toLowerCase().split(/[^a-z0-9_]+/)) {
    if (!raw) continue
    if (raw.includes('_')) out.push(raw)
    for (const w of raw.includes('_') ? raw.split('_') : [raw]) {
      if (w.length < 2 || STOP.has(w)) continue
      out.push(fold(w))
    }
  }
  return out
}

// A light fold, the same for the docs and the query: plurals, and -ed and -ing endings
// (collected and collecting both read as collect).
function fold(w) {
  if (/^\d/.test(w)) return w
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) w = w.slice(0, -1)
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3)
  if (w.length > 4 && w.endsWith('ed') && !w.endsWith('eed')) return w.slice(0, -2)
  return w
}

// Mintlify's heading anchors: lowercase, punctuation dropped, spaces to hyphens.
export function anchor(heading) {
  return heading.toLowerCase().replace(/[^a-z0-9 _-]/g, '').trim().replace(/\s+/g, '-')
}

const clean = (text) => text.replace(/ theme=\{null\}/g, '').replace(/[ \t]+$/gm, '')
const plainHeading = (h) => h.replace(/`/g, '').replace(/\*\*/g, '').trim()

// Pages and sections. A page starts with "# Title" and, on the next line, "Source: <address>".
// Its sections start at ## and ### headings outside fenced code; the text before the first
// heading is the page's own first section.
export function parseDocs(text) {
  const lines = clean(String(text)).split('\n')
  const pages = []
  let page = null
  let section = null
  let h2 = null
  let fence = false
  const close = () => {
    if (section) { section.text = section.lines.join('\n').trim(); delete section.lines; if (section.text || section.heading) page.sections.push(section) }
    section = null
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const src = /^Source: (https?:\/\/\S+)\s*$/.exec(lines[i + 1] || '')
    if (!fence && /^# \S/.test(line) && src) {
      close()
      page = { title: plainHeading(line.slice(2)), url: src[1], sections: [] }
      pages.push(page)
      section = { heading: null, anchor: null, lines: [] }
      h2 = null
      i++
      continue
    }
    if (!page) continue
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    const h = !fence && /^(#{2,3}) (.+)$/.exec(line)
    if (h) {
      close()
      const heading = plainHeading(h[2])
      if (h[1] === '##') h2 = heading
      section = { heading: h[1] === '###' && h2 ? `${h2} > ${heading}` : heading, anchor: anchor(heading), lines: [] }
      continue
    }
    section.lines.push(line)
  }
  close()
  return pages
}

export function buildIndex(text, source = null) {
  const pages = parseDocs(text)
  const sections = []
  for (const page of pages) {
    for (const s of page.sections) {
      const body = words(s.text)
      const tf = new Map()
      for (const w of body) tf.set(w, (tf.get(w) || 0) + 1)
      sections.push({
        page: page.title,
        heading: s.heading,
        title: s.heading ? `${page.title} > ${s.heading}` : page.title,
        url: s.anchor ? `${page.url}#${s.anchor}` : page.url,
        pageUrl: page.url,
        text: s.text,
        flat: s.text.replace(/\s+/g, ' ').trim(),
        tf,
        length: body.length,
        headingWords: new Set(words(s.heading || '')),
        titleWords: new Set(words(page.title)),
      })
    }
  }
  const df = new Map()
  for (const s of sections) for (const w of new Set([...s.tf.keys(), ...s.headingWords, ...s.titleWords])) df.set(w, (df.get(w) || 0) + 1)
  const avg = sections.reduce((n, s) => n + s.length, 0) / Math.max(1, sections.length)
  return { pages, sections, df, avg, source }
}

let loaded = null
export function loadIndex() {
  if (!loaded) {
    let source = null
    try { source = JSON.parse(readFileSync(SOURCE_FILE, 'utf8')) } catch { source = null }
    loaded = buildIndex(readFileSync(DOCS_FILE, 'utf8'), source)
  }
  return loaded
}

// The best sections for a query: titles, addresses and short excerpts. BM25 on the section's text,
// plus weight for a word in the section's heading or page title, plus a bonus when the whole
// query appears as written, scaled by how many of the query's words the section has.
export function search(index, query, limit = 5) {
  const q = [...new Set(words(query))]
  if (!q.length) return []
  const N = index.sections.length
  const idf = (w) => Math.log(1 + (N - (index.df.get(w) || 0) + 0.5) / ((index.df.get(w) || 0) + 0.5))
  const phrase = String(query).toLowerCase().replace(/\s+/g, ' ').trim()
  const k1 = 1.2
  const b = 0.75
  const scored = []
  for (const s of index.sections) {
    let score = 0
    let matched = 0
    for (const w of q) {
      const tf = s.tf.get(w) || 0
      const inHeading = s.headingWords.has(w)
      const inTitle = s.titleWords.has(w)
      if (!tf && !inHeading && !inTitle) continue
      matched++
      const body = tf ? (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * s.length) / index.avg)) : 0
      score += idf(w) * (body + (inHeading ? 2 : 0) + (inTitle ? 1 : 0))
    }
    if (!matched) continue
    if (phrase.length > 3 && s.flat.toLowerCase().includes(phrase)) score += 3
    score *= 0.5 + (0.5 * matched) / q.length
    scored.push({ s, score })
  }
  scored.sort((x, y) => y.score - x.score || x.s.title.localeCompare(y.s.title))
  return scored.slice(0, limit).map(({ s, score }) => ({
    title: s.title,
    url: s.url,
    excerpt: excerpt(s, q, idf),
    score: Math.round(score * 100) / 100,
  }))
}

// About 280 characters of the section around its rarest matching word.
function excerpt(s, q, idf, size = 280) {
  const flat = s.flat
  if (flat.length <= size) return flat
  const lower = flat.toLowerCase()
  let at = -1
  for (const w of [...q].sort((x, y) => idf(y) - idf(x))) {
    const re = new RegExp(`\\b${w.replace(/[^a-z0-9_]/g, '')}`)
    const m = re.exec(lower)
    if (m) { at = m.index; break }
  }
  let start = at < 0 ? 0 : Math.max(0, at - Math.floor(size / 3))
  if (start > 0) { const sp = flat.indexOf(' ', start); start = sp < 0 ? start : sp + 1 }
  let end = Math.min(flat.length, start + size)
  if (end < flat.length) { const sp = flat.lastIndexOf(' ', end); end = sp > start ? sp : end }
  return `${start > 0 ? '... ' : ''}${flat.slice(start, end)}${end < flat.length ? ' ...' : ''}`
}

// The errors page's Codes table: { code: { status, when } }.
export function errorTable(index) {
  const page = index.pages.find((p) => /\/api-reference\/errors$/.test(p.url))
  if (!page) return { url: null, codes: {} }
  const codes = {}
  for (const s of page.sections) {
    for (const line of s.text.split('\n')) {
      const m = /^\|\s*`([a-z_]+)`\s*\|\s*(\d{3})\s*\|\s*(.+?)\s*\|\s*$/.exec(line)
      if (m) codes[m[1]] = { status: Number(m[2]), when: m[3].replace(/`/g, '') }
    }
  }
  return { url: page.url, codes }
}
