// "Scrape content": copies the readable text of the active tab to the clipboard as Markdown — the
// title and address, then the page's main content (headings, paragraphs, lists, tables, code), then
// a short list of the links that matter most. Menus, headers, footers, sidebars, cookie banners,
// ads and share buttons are left out, links in the text become plain words, and images are skipped.
// The result goes only to the clipboard: nothing here is ever sent to an AI.
import { friendlyScriptError, getTargetTab } from './pageContext'
import { findSensitive, type Findings } from './privacy'

export interface KeyLink {
  text: string
  href: string
  // Higher is more important: a download, a link in a heading or in the text, descriptive words…
  score: number
  // Position on the page, to list the chosen links in reading order.
  order: number
}

export interface CollectedFrame {
  url: string
  title: string
  description: string
  content: string
  links: KeyLink[]
}

export interface ScrapeResult {
  markdown: string
  title: string
  url: string
  chars: number
  links: number
  frames: number
  // Sensitive data in what was copied (card numbers, passwords…), so the user can be warned.
  sensitive: Findings
}

// Frames under this much text (ads, trackers, empty embeds) are left out.
const MIN_FRAME_CHARS = 200
// The most links listed under "Key links".
const MAX_KEY_LINKS = 15

// Runs inside the page (one call per frame). It is serialised by Chrome, so it must not use
// anything from outside its own body.
export function collectPage(): CollectedFrame {
  const SKIP = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'HEAD', 'SELECT', 'INPUT',
    'TEXTAREA', 'DATALIST', 'MAP', 'IMG', 'PICTURE', 'VIDEO', 'AUDIO'
  ])
  const BLOCK = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BODY', 'CAPTION', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE',
    'FOOTER', 'FORM', 'HEADER', 'HGROUP', 'LEGEND', 'MAIN', 'NAV', 'P', 'SECTION', 'SUMMARY', 'TD', 'TH', 'TR'
  ])
  const PARAGRAPH = new Set(['P', 'FIGURE', 'DETAILS', 'ARTICLE', 'SECTION'])
  const STRUCTURE = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'TABLE', 'HR', 'UL', 'OL', 'MENU', 'LI', 'BLOCKQUOTE'])

  // Page furniture rather than content.
  const FURNITURE_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'search', 'menu', 'menubar', 'toolbar'])
  const FURNITURE_NAMES =
    /(?:^|[\s_-])(?:cookies?|consent|gdpr|ads?|advert|advertisement|adsbygoogle|sponsored|newsletter|social-share|social-links|social-icons|share-buttons|share-bar|sharing|breadcrumbs?|skip-link|skiplink|sr-only|visually-hidden|screen-reader-text|navbar|sidebar|masthead|site-header|site-footer|global-header|global-footer)(?:$|[\s_-])/i
  // A banner, bar or pop-up has little text; a page section that happens to match is bigger than this.
  const FURNITURE_MAX_CHARS = 2000

  // Links that are never worth listing: sharing, sign-in, cart, legal, ads, paging.
  const JUNK_URL =
    /(?:facebook\.com\/(?:sharer|share)|twitter\.com\/(?:intent|share)|x\.com\/intent|linkedin\.com\/(?:sharing|shareArticle)|pinterest\.[a-z.]+\/pin\/create|reddit\.com\/submit|api\.whatsapp\.com\/send|wa\.me\/|t\.me\/share|doubleclick\.net|googleadservices|googlesyndication|adservice\.|\/(?:login|log-in|signin|sign-in|signup|sign-up|logout|log-out|cart|basket|checkout)(?:[/?#.]|$))/i
  const JUNK_TEXT =
    /^(?:log ?in|sign ?in|sign ?up|log ?out|sign ?out|register|cart|basket|(?:my )?account|privacy(?: policy)?|terms(?: (?:of (?:use|service)|and conditions))?|cookies?(?: policy| settings)?|accessibility|sitemap|skip to (?:main )?content|back to top|top|home|next|previous|prev|more|menu|close|share|tweet|copy link|[\d\s|·•›»«‹<>←→-]+)$/i
  const GENERIC_TEXT = /^(?:read more|learn more|see more|view more|more info|click here|here|this|link|details|continue reading|view all|see all)$/i
  const IMPORTANT_TEXT =
    /\b(?:download|apply|documentation|docs|guide|tutorial|manual|source code|github|pricing|report|whitepaper|paper|release notes|changelog|install|get started|specification|datasheet|brochure|syllabus|schedule|application form|register for)\b/i
  const DOWNLOAD = /\.(?:pdf|docx?|xlsx?|pptx?|csv|zip|rar|7z|tar|gz|dmg|exe|msi|apk|epub)(?:[?#]|$)/i

  const clean = (s: string): string => s.replace(/[\s ]+/g, ' ').trim()
  const pageKey = location.href.split('#')[0].replace(/\/$/, '')

  // checkVisibility() is false for display:contents wrappers (they have no box of their own),
  // so those are walked into rather than skipped.
  const visible = (el: Element): boolean => {
    const check = (el as Element & { checkVisibility?: (o?: object) => boolean }).checkVisibility
    if (typeof check !== 'function' || check.call(el, { checkVisibilityCSS: true })) return true
    return getComputedStyle(el).display === 'contents'
  }

  const isFurniture = (el: HTMLElement, tag: string): boolean => {
    if (tag === 'NAV') return true
    // A <header> or <footer> of the whole site — not one that belongs to an article or section.
    if (tag === 'HEADER' || tag === 'FOOTER') return !el.parentElement?.closest('article, main, section, [role="main"], [role="article"]')
    // A sidebar — not a note inside an article.
    if (tag === 'ASIDE') return !el.parentElement?.closest('article, [role="article"]')
    const role = el.getAttribute('role')
    if (role && FURNITURE_ROLES.has(role)) return true
    const small = (): boolean => (el.textContent ?? '').length < FURNITURE_MAX_CHARS
    if (FURNITURE_NAMES.test(`${el.id} ${el.getAttribute('class') ?? ''}`) && small()) return true
    // Sticky headers, cookie bars, chat bubbles and pop-ups stay on screen while the page scrolls.
    const position = getComputedStyle(el).position
    return (position === 'fixed' || position === 'sticky') && small()
  }

  // A menu or "related links" list: mostly link text, outside any article. With `menusOnly`, just
  // lists of short labels ("Home", "Shop", "About") — a list of headlines is the content of an index page.
  const isLinkList = (el: HTMLElement, menusOnly: boolean): boolean => {
    if (el.closest('article, [role="article"]')) return false
    const anchors = el.querySelectorAll('a[href]')
    if (anchors.length < 4) return false
    const total = clean(el.textContent ?? '').length
    if (!total) return true
    let linked = 0
    anchors.forEach((a) => (linked += clean(a.textContent ?? '').length))
    if (linked / total < 0.75) return false
    return !menusOnly || linked / anchors.length < 20
  }

  // The page's main area, when it marks one and it has real text.
  const mainArea = (): Element | null => {
    let best: Element | null = null
    let bestLength = 0
    for (const m of Array.from(document.querySelectorAll('main, [role="main"]'))) {
      if (!visible(m)) continue
      const length = clean((m as HTMLElement).innerText ?? '').length
      if (length > bestLength) {
        best = m
        bestLength = length
      }
    }
    return bestLength >= 200 ? best : null
  }

  // Walks the page and returns its text as Markdown, with the links worth listing.
  // level 2: the main area without furniture or link lists; 1: lists of headlines kept, menus still
  // dropped (for pages that are mostly links, like a news index); 0: everything visible (when the
  // rest found nothing).
  const extract = (level: number): { content: string; links: KeyLink[] } => {
    const root: Element | null = level > 0 ? (mainArea() ?? document.body) : document.body
    const out: string[] = []
    const candidates = new Map<string, KeyLink>()
    let order = 0
    let line = ''
    let quoteDepth = 0
    // Lists being walked, innermost last; `pending` is the marker for the next line written.
    const lists: { ordered: boolean; n: number }[] = []
    let pending = ''
    // Above zero while collecting a link's or heading's text: block boundaries inside it become
    // spaces, so a link that wraps a <div> (a table-of-contents entry, a card) stays one phrase.
    let inlineDepth = 0

    // Inline pieces get a space before them only when they'd otherwise run into the previous word,
    // e.g. two links side by side; the page's own spacing is kept otherwise.
    const append = (piece: string): void => {
      line += line && !/[\s([{"'“‘]$/.test(line) ? ` ${piece}` : piece
    }
    const indent = (): string => '  '.repeat(Math.max(0, lists.length - 1))
    const quote = (): string => '> '.repeat(quoteDepth)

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

    // A link becomes a candidate for "Key links", scored by where it sits and what it says.
    const consider = (anchor: HTMLAnchorElement, text: string, context: number): void => {
      const href = anchor.href
      if (!/^https?:/i.test(href)) return
      const key = href.split('#')[0].replace(/\/$/, '')
      if (key === pageKey) return
      const label = clean(text).slice(0, 150)
      if (label.length < 3 || JUNK_TEXT.test(label) || JUNK_URL.test(href)) return
      let score = context
      if (DOWNLOAD.test(href) || anchor.hasAttribute('download')) score += 3
      if (IMPORTANT_TEXT.test(label)) score += 2
      if (GENERIC_TEXT.test(label)) score -= 2
      else if (label.split(' ').length >= 3 || label.length >= 15) score += 1
      try {
        if (new URL(href).hostname !== location.hostname) score += 1
      } catch {}
      const seen = candidates.get(key)
      if (!seen) candidates.set(key, { text: label, href: href.replace(/#$/, ''), score, order: order++ })
      else if (score > seen.score) Object.assign(seen, { text: label, score })
    }
    // In a heading: 3. In a sentence: 2. Alone in a list item or cell: 1.
    const linkContext = (anchor: HTMLAnchorElement, text: string): number => {
      if (anchor.closest('h1, h2, h3, h4, h5, h6')) return 3
      const block = anchor.parentElement?.closest('p, li, dd, blockquote, td, th, figcaption')
      if (!block) return 0
      return clean(block.textContent ?? '').length > text.length + 20 ? 2 : 1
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
      for (const a of Array.from(el.querySelectorAll('a[href]'))) consider(a as HTMLAnchorElement, a.textContent ?? '', 1)
    }

    function walk(node: Node): void {
      if (node.nodeType === Node.TEXT_NODE) {
        line += node.nodeValue ?? ''
        return
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return
      const el = node as HTMLElement
      const tag = el.tagName.toUpperCase()
      if (SKIP.has(tag) || el.getAttribute('aria-hidden') === 'true' || !visible(el)) return
      // (The starting point itself is never furniture: <body class="has-sidebar">, a scroll-locked body…)
      if (level > 0 && el !== root && isFurniture(el, tag)) return
      if (level > 0 && (tag === 'UL' || tag === 'OL' || tag === 'MENU' || tag === 'DL') && isLinkList(el, level === 1)) return
      // Buttons are controls ("Share", "Add to cart"), except the long ones that open an FAQ answer.
      if (tag === 'BUTTON' && !el.hasAttribute('aria-expanded') && clean(el.textContent ?? '').length < 40) return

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
      if (/^H[1-6]$/.test(tag)) {
        gap()
        const text = inner(el)
        if (text) out.push(quote() + '#'.repeat(Number(tag[1])) + ' ' + text, '')
        return
      }
      if (tag === 'A') {
        // The words only: the address is listed under "Key links" if the link is one that matters.
        const anchor = el as HTMLAnchorElement
        const text = inner(el)
        if (anchor.href) consider(anchor, text || clean(el.getAttribute('aria-label') ?? el.title ?? ''), linkContext(anchor, text))
        if (text) append(text)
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

    if (root) walk(root)
    flush()

    // A heading whose section was all furniture ("Related posts" over a list of links) is dropped:
    // one followed only by a heading of the same or a higher level, or by nothing.
    const kept: string[] = []
    let inCode = false
    for (let i = 0; i < out.length; i++) {
      if (/^(?:> )*```/.test(out[i])) inCode = !inCode
      const heading = inCode ? null : /^(?:> )*(#{1,6}) /.exec(out[i])
      if (heading) {
        let j = i + 1
        while (j < out.length && !out[j].trim()) j++
        const next = j < out.length ? /^(?:> )*(#{1,6}) /.exec(out[j]) : null
        if (j >= out.length || (next && next[1].length <= heading[1].length)) continue
      }
      kept.push(out[i])
    }

    const content = kept
      .join('\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    // Only links that scored — a link alone in a list item needs more than that (descriptive words,
    // a download, "Docs"…) — best first, at most 50 per frame.
    const links = Array.from(candidates.values())
      .filter((l) => l.score >= 2)
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .slice(0, 50)
    return { content, links }
  }

  // The strictest reading unless it lost most of the page (a page that is mostly links); the plain
  // one only when neither found any text.
  const strict = extract(2)
  const relaxed = extract(1)
  let chosen = strict.content.length >= 400 && strict.content.length >= relaxed.content.length * 0.25 ? strict : relaxed
  if (chosen.content.length < 200) {
    const plain = extract(0)
    if (plain.content.length > chosen.content.length) chosen = plain
  }

  const description = document.querySelector('meta[name="description"], meta[property="og:description"]')?.getAttribute('content') ?? ''
  return {
    url: location.href,
    title: document.title,
    description: description.trim(),
    content: chosen.content,
    links: chosen.links
  }
}

// The site a URL belongs to, roughly (its last two host labels), to tell a page's own frames from embeds.
function siteOf(url: string): string {
  try {
    return new URL(url).hostname.split('.').slice(-2).join('.')
  } catch {
    return ''
  }
}

// Builds the Markdown that goes to the clipboard from what each frame returned (main frame first).
// Embedded frames from other sites (ads, videos, widgets) are left out.
export function formatScrape(frames: CollectedFrame[], title: string, url: string, at = new Date()): ScrapeResult {
  const main = frames[0]
  const site = siteOf(main.url || url)
  const extra = frames.slice(1).filter((f) => f.content.length >= MIN_FRAME_CHARS && !/^about:/.test(f.url) && siteOf(f.url) === site)

  // The best-scoring links across the page and its frames, listed in reading order.
  const best = new Map<string, KeyLink & { rank: number }>()
  ;[main, ...extra].forEach((f, i) => {
    for (const l of f.links) {
      const key = l.href.split('#')[0].replace(/\/$/, '')
      const seen = best.get(key)
      if (!seen || l.score > seen.score) best.set(key, { ...l, rank: i * 1_000_000 + l.order })
    }
  })
  const links = Array.from(best.values())
    .sort((a, b) => b.score - a.score || a.rank - b.rank)
    .slice(0, MAX_KEY_LINKS)
    .sort((a, b) => a.rank - b.rank)

  const parts = [
    `# ${main.title || title}`,
    '',
    `URL: ${main.url || url}`,
    `Scraped: ${at.toLocaleString()}`,
    ...(main.description ? [`Description: ${main.description}`] : []),
    '',
    '## Page content',
    '',
    main.content || '_No readable text on this page._'
  ]
  for (const f of extra) parts.push('', `## Embedded frame: ${f.title || f.url}`, '', f.content)
  if (links.length) {
    parts.push('', '## Key links', '')
    for (const l of links) parts.push(`- [${l.text.replace(/[[\]]/g, '')}](${l.href.replace(/\)/g, '%29').replace(/ /g, '%20')})`)
  }

  const markdown = parts.join('\n').trim() + '\n'
  return {
    markdown,
    title: main.title || title,
    url: main.url || url,
    chars: markdown.length,
    links: links.length,
    frames: 1 + extra.length,
    sensitive: findSensitive(markdown)
  }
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
