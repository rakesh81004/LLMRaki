// "Scrape content": copies the active tab's text, links and page structure to the clipboard as
// Markdown — title and address first, then the visible content (headings, lists, tables, code,
// inline links and images), then every link on the page, de-duplicated.
import { friendlyScriptError, getTargetTab } from './pageContext'

export interface CollectedFrame {
  url: string
  title: string
  description: string
  content: string
  links: { text: string; href: string }[]
  images: number
}

export interface ScrapeResult {
  markdown: string
  title: string
  url: string
  chars: number
  links: number
  frames: number
}

// Frames under this much text (ads, trackers, empty embeds) are left out.
const MIN_FRAME_CHARS = 200

// Runs inside the page (one call per frame). It is serialised by Chrome, so it must not use
// anything from outside its own body.
export function collectPage(): CollectedFrame {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'HEAD', 'SELECT', 'INPUT', 'TEXTAREA', 'DATALIST', 'MAP'])
  const BLOCK = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BODY', 'CAPTION', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE',
    'FOOTER', 'FORM', 'HEADER', 'HGROUP', 'LEGEND', 'MAIN', 'NAV', 'P', 'SECTION', 'SUMMARY', 'TD', 'TH', 'TR'
  ])
  const PARAGRAPH = new Set(['P', 'FIGURE', 'DETAILS', 'ARTICLE', 'SECTION'])
  const STRUCTURE = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'TABLE', 'HR', 'UL', 'OL', 'MENU', 'LI', 'BLOCKQUOTE'])

  const out: string[] = []
  const links = new Map<string, string>()
  let line = ''
  let images = 0
  let quoteDepth = 0
  // Lists being walked, innermost last; `pending` is the marker for the next line written.
  const lists: { ordered: boolean; n: number }[] = []
  let pending = ''

  const clean = (s: string): string => s.replace(/[\s ]+/g, ' ').trim()
  // Inline pieces (links, images, code) get a space before them only when they'd otherwise run into
  // the previous word, e.g. two links side by side; the page's own spacing is kept otherwise.
  const append = (piece: string): void => {
    line += line && !/[\s([{"'“‘]$/.test(line) ? ` ${piece}` : piece
  }
  const indent = (): string => '  '.repeat(Math.max(0, lists.length - 1))
  const quote = (): string => '> '.repeat(quoteDepth)

  // Above zero while collecting a link's or heading's text: block boundaries inside it become spaces,
  // so a link that wraps a <div> (a table-of-contents entry, a card) stays one link.
  let inlineDepth = 0

  const flush = (): void => {
    if (inlineDepth > 0) {
      line += ' '
      return
    }
    const text = clean(line)
    line = ''
    if (!text) return
    out.push(quote() + (pending || (lists.length ? indent() + '  ' : '')) + text)
    pending = ''
  }
  const gap = (): void => {
    flush()
    if (inlineDepth > 0) return
    if (out.length && out[out.length - 1] !== '') out.push('')
  }

  const linkable = (href: string): boolean => /^(https?:|mailto:|tel:)/i.test(href)
  const remember = (href: string, text: string): void => {
    if (!linkable(href)) return
    const key = href.replace(/#$/, '')
    if (!links.has(key) || (!links.get(key) && text)) links.set(key, text)
  }

  // checkVisibility() is false for display:contents wrappers (they have no box of their own),
  // so those are walked into rather than skipped.
  const visible = (el: Element): boolean => {
    const check = (el as Element & { checkVisibility?: (o?: object) => boolean }).checkVisibility
    if (typeof check !== 'function' || check.call(el, { checkVisibilityCSS: true })) return true
    return getComputedStyle(el).display === 'contents'
  }

  // Walks children into a separate buffer and returns their text (used for headings and links).
  const inner = (el: Element): string => {
    const saved = line
    line = ''
    inlineDepth++
    walkChildren(el)
    inlineDepth--
    const text = clean(line)
    line = saved
    return text
  }

  const walkChildren = (el: Element): void => {
    const root: ParentNode = el.shadowRoot ?? el
    for (const child of Array.from(root.childNodes)) walk(child)
  }

  const table = (el: HTMLTableElement): void => {
    const rows = Array.from(el.rows)
      .map((row) => Array.from(row.cells).map((cell) => clean((cell as HTMLElement).innerText).replace(/\|/g, '\\|')))
      .filter((cells) => cells.some(Boolean))
    if (!rows.length) return
    const width = Math.max(...rows.map((r) => r.length))
    const pad = (r: string[]): string[] => [...r, ...Array(width - r.length).fill('')]
    out.push(quote() + `| ${pad(rows[0]).join(' | ')} |`)
    out.push(quote() + `| ${Array(width).fill('---').join(' | ')} |`)
    for (const r of rows.slice(1)) out.push(quote() + `| ${pad(r).join(' | ')} |`)
    for (const a of Array.from(el.querySelectorAll('a[href]'))) remember((a as HTMLAnchorElement).href, clean(a.textContent ?? ''))
  }

  function walk(node: Node): void {
    if (node.nodeType === Node.TEXT_NODE) {
      line += node.nodeValue ?? ''
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as HTMLElement
    const tag = el.tagName.toUpperCase()
    if (SKIP.has(tag) || !visible(el)) return

    if (tag === 'SLOT') {
      const assigned = (el as HTMLSlotElement).assignedNodes({ flatten: true })
      if (assigned.length) assigned.forEach(walk)
      else walkChildren(el)
      return
    }
    // Inside a link or heading, structure (lists, tables, nested headings) is read as plain words.
    if (inlineDepth > 0 && STRUCTURE.has(tag)) {
      line += ' '
      walkChildren(el)
      line += ' '
      return
    }
    if (tag === 'BR') return flush()
    if (tag === 'HR') {
      gap()
      out.push('---', '')
      return
    }
    if (tag === 'IMG') {
      images++
      const img = el as HTMLImageElement
      const alt = clean(img.alt || '')
      const src = img.currentSrc || img.src
      if (src && !src.startsWith('data:')) append(`![${alt}](${src})`)
      else if (alt) append(alt)
      return
    }
    if (/^H[1-6]$/.test(tag)) {
      gap()
      const text = inner(el)
      if (text) out.push(quote() + '#'.repeat(Number(tag[1])) + ' ' + text, '')
      return
    }
    if (tag === 'A') {
      const href = (el as HTMLAnchorElement).href
      const text = inner(el) || clean(el.getAttribute('aria-label') ?? el.title ?? '')
      if (href) remember(href, text)
      if (!text) return
      append(href && linkable(href) ? `[${text}](${href})` : text)
      return
    }
    if (tag === 'PRE') {
      gap()
      const code = (el.innerText || el.textContent || '').replace(/\n+$/, '')
      if (code.trim()) out.push(quote() + '```', ...code.split('\n').map((l) => quote() + l), quote() + '```', '')
      return
    }
    if (tag === 'CODE') {
      const text = el.textContent ?? ''
      if (text.trim()) append(`\`${text.trim()}\``)
      return
    }
    if (tag === 'TABLE') {
      gap()
      table(el as HTMLTableElement)
      out.push('')
      return
    }
    if (tag === 'UL' || tag === 'OL' || tag === 'MENU') {
      flush()
      lists.push({ ordered: tag === 'OL', n: Number(el.getAttribute('start') ?? 1) || 1 })
      walkChildren(el)
      flush()
      lists.pop()
      if (!lists.length) gap()
      return
    }
    if (tag === 'LI') {
      flush()
      const list = lists[lists.length - 1]
      pending = indent() + (list?.ordered ? `${list.n++}. ` : '- ')
      walkChildren(el)
      flush()
      pending = ''
      return
    }
    if (tag === 'BLOCKQUOTE') {
      gap()
      quoteDepth++
      walkChildren(el)
      flush()
      quoteDepth--
      out.push('')
      return
    }

    const block = BLOCK.has(tag)
    if (block) flush()
    walkChildren(el)
    if (block) (PARAGRAPH.has(tag) ? gap : flush)()
  }

  if (document.body) walk(document.body)
  flush()

  // Links that aren't visible (collapsed menus, footers behind a toggle) still count as links on the page.
  for (const a of Array.from(document.querySelectorAll('a[href]'))) {
    const anchor = a as HTMLAnchorElement
    remember(anchor.href, clean(anchor.textContent ?? '') || clean(anchor.getAttribute('aria-label') ?? anchor.title ?? ''))
  }

  const content = out
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const description = document.querySelector('meta[name="description"], meta[property="og:description"]')?.getAttribute('content') ?? ''
  return {
    url: location.href,
    title: document.title,
    description: description.trim(),
    content,
    links: Array.from(links, ([href, text]) => ({ href, text })),
    images
  }
}

// Builds the Markdown that goes to the clipboard from what each frame returned (main frame first).
export function formatScrape(frames: CollectedFrame[], title: string, url: string, at = new Date()): ScrapeResult {
  const main = frames[0]
  const extra = frames.slice(1).filter((f) => f.content.length >= MIN_FRAME_CHARS && !/^about:/.test(f.url))
  const links = new Map<string, string>()
  for (const f of [main, ...extra]) for (const l of f.links) if (!links.has(l.href) || (!links.get(l.href) && l.text)) links.set(l.href, l.text)

  const parts = [
    `# ${main.title || title}`,
    '',
    `URL: ${main.url || url}`,
    `Scraped: ${at.toLocaleString()}`,
    ...(main.description ? [`Description: ${main.description}`] : []),
    '',
    '## Page content',
    '',
    main.content || '_No visible text on this page._'
  ]
  for (const f of extra) parts.push('', `## Embedded frame: ${f.title || f.url}`, '', `URL: ${f.url}`, '', f.content)
  parts.push('', `## Links (${links.size})`, '')
  for (const [href, text] of links) parts.push(`- ${text ? `[${text.replace(/[[\]]/g, '')}](${href})` : `<${href}>`}`)

  const markdown = parts.join('\n').trim() + '\n'
  return { markdown, title: main.title || title, url: main.url || url, chars: markdown.length, links: links.size, frames: 1 + extra.length }
}

export async function scrapeActiveTab(): Promise<ScrapeResult> {
  const target = await getTargetTab()
  if (target.problem || !target.tabId || !target.url) throw new Error(target.problem ?? 'There is no page to scrape in this tab.')
  const tabId = target.tabId
  // Every frame first; if one of them can't be read (a blocked cross-site frame), the main page alone.
  const results = await chrome.scripting
    .executeScript({ target: { tabId, allFrames: true }, func: collectPage })
    .catch(() => chrome.scripting.executeScript({ target: { tabId }, func: collectPage }))
    .catch((err) => {
      throw friendlyScriptError(err)
    })
  // The top frame is always frameId 0; frames that couldn't be read come back without a result.
  const frames = results
    .filter((r) => r.result)
    .sort((a, b) => (a.frameId === 0 ? -1 : b.frameId === 0 ? 1 : 0))
    .map((r) => r.result as CollectedFrame)
  if (!frames.length || results.find((r) => r.frameId === 0)?.result === undefined) throw new Error('Could not read this page.')
  return formatScrape(frames, target.title, target.url)
}

// Copies text from the side panel. navigator.clipboard is tried first; the older copy command is the
// fallback for when the panel has lost focus during the scrape.
export async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    if (!ok) throw new Error('The browser blocked clipboard access. Click inside the LLMRaki panel and press Scrape content again.')
  }
}
