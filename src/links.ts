import { decodePathname } from './path-segments.js'
import { parse, type DefaultTreeAdapterTypes as DOM } from 'parse5'
import { match, type ProjectConfig } from './route.js'
import { flatPagePaths, pageURL, type RedirectPlan } from './redirects.js'
import type { Report } from './build.js'

export interface LocalLink {
  target: string
  line: number
  kind: 'page' | 'file' | 'request' | 'host' | 'broken'
  method?: 'POST'
  problem?: string
  source?: { file: string; line: number; column: number }
}

interface Reference { value: string; line: number; offset: number; method?: 'POST' }

function attribute(el: DOM.Element, name: string) {
  return el.attrs.find(a => a.name === name)?.value
}

function position(el: DOM.Element, name?: string) {
  const source = el.sourceCodeLocation
  const location = name ? source?.attrs?.[name] ?? source : source
  return { line: location?.startLine ?? 1, offset: location?.startOffset ?? 0 }
}

export function describeLink(link: LocalLink) {
  const target = link.method ? link.method + ' ' + link.target : link.target
  return target + ' · ' + (link.kind === 'host' ? 'host-managed (unverified)' : link.problem ?? link.kind)
}

// A srcset URL runs to ASCII whitespace. Interior commas belong to the
// URL (including data URLs). Ignore descriptor text, not its candidate.
function* candidates(input: string) {
  const space = /[\t\n\f\r ]/
  let i = 0
  while (i < input.length) {
    if (space.test(input[i]) || input[i] === ',') { i++; continue }
    const start = i
    while (i < input.length && !space.test(input[i])) i++
    const token = input.slice(start, i)
    yield token.replace(/,+$/, '')
    if (token.endsWith(',')) continue
    let parens = false
    while (i < input.length) {
      const char = input[i++]
      if (char === ',' && !parens) break
      if (char === '(') parens = true
      if (char === ')') parens = false
    }
  }
}

// Parse generated documents only when requested. A link may point to a later
// route, so collect every anchor before resolving any destination.
export function traceLinks(
  routes: Report[], assets: Map<string, Buffer>, site = 'https://kiem.invalid',
  { hostActions, trailingSlash }: Pick<ProjectConfig, 'hostActions' | 'trailingSlash'> = {},
  redirects?: RedirectPlan,
  documents?: ReadonlyMap<string, import('./document.js').MarkdownDocument>,
) {
  const anchors = new Map<string, Set<string>>()
  const flatPages = flatPagePaths(redirects)
  const published = new Set(assets.keys())
  for (const path of flatPages) {
    published.delete(path + '/index.html')
    published.add(path + '.html')
  }
  const dynamic = routes.filter((r) => r.mode === 'request')
  const pages = new Map<string, Report>()
  const delegated = new Set(hostActions)
  const sources: { route: Report; base: URL; refs: Reference[] }[] = []
  for (const route of routes) {
    if (route.mode !== 'static') continue
    pages.set(route.path, route)
    const path = route.path === '/' ? '/' : route.path + '/'
    const file = route.errorStatus ? route.path + '.html' : path + 'index.html'
    const doc = parse(assets.get(file)!.toString(), { sourceCodeLocationInfo: true })
    const ids = new Set<string>()
    const refs: Reference[] = []
    const forms = new Map<string, DOM.Element>()
    const submitters = new Map<DOM.Element, DOM.Element[]>()
    const controls: { button: DOM.Element; owner: DOM.Element | string }[] = []
    // The browser resolves relative references against the published URL.
    // Resolve links before an adapter projects the in-memory directory indexes onto disk.
    const page = new URL(route.errorStatus ? file : pageURL(route.path, trailingSlash, redirects), site)
    let base: URL | null = null
    function visit(parent: DOM.ParentNode, form?: DOM.Element, disabled = false) {
      // The first legend of a disabled fieldset remains interactive.
      const fieldset = 'tagName' in parent && parent.tagName === 'fieldset' && attribute(parent, 'disabled') !== undefined
      let firstLegend = fieldset
      for (const el of parent.childNodes) {
        if (!('tagName' in el)) continue
        const tag = el.tagName
        const exempt = firstLegend && tag === 'legend'
        if (exempt) firstLegend = false
        const inactive = disabled || (fieldset && !exempt)
        const attr = (name: string) => attribute(el, name)
        const id = attr('id') ?? (tag === 'a' ? attr('name') : undefined)
        if (id) ids.add(id)
        if (tag === 'base' && !base && attr('href')) base = URL.parse(attr('href')!, page)
        const resource = tag === 'link' && /\b(stylesheet|icon|preload|modulepreload|manifest)\b/i.test(attr('rel') ?? '')
        const value = tag === 'a' || tag === 'area' || resource ? attr('href') : attr('src')
        if (tag !== 'form' && value !== undefined) refs.push({ value, ...position(el) })
        if (tag === 'form') {
          submitters.set(el, [])
          if (id && !forms.has(id)) forms.set(id, el)
        } else if ((tag === 'button' || tag === 'input') && !inactive && attr('disabled') === undefined) {
          const type = attr('type')?.toLowerCase()
          const submit = tag === 'button' ? type !== 'button' && type !== 'reset' : type === 'submit' || type === 'image'
          const owner = attr('form') ?? form
          if (owner && submit) controls.push({ button: el, owner })
        }
        const image = tag === 'img' || (tag === 'source' && 'tagName' in parent && parent.tagName === 'picture')
        const preload = tag === 'link' && attr('as')?.toLowerCase() === 'image' &&
          attr('rel')?.toLowerCase().split(/\s+/).includes('preload')
        if (image || preload) {
          const key = image ? 'srcset' : 'imagesrcset'
          for (const candidate of candidates(attr(key) ?? ''))
            refs.push({ value: candidate, ...position(el, key) })
        }
        if (tag === 'video' && attr('poster'))
          refs.push({ value: attr('poster')!, ...position(el, 'poster') })
        if (tag === 'meta' && /^og:image(:url)?$/i.test(attr('property')?.trim() ?? '') && attr('content'))
          refs.push({ value: attr('content')!, ...position(el, 'content') })
        visit(el, tag === 'form' ? el : form, inactive)
      }
    }
    visit(doc)
    // An explicit form owner can come after the button and overrides ancestry.
    for (const { button, owner } of controls) {
      const form = typeof owner === 'string' ? forms.get(owner) : owner
      if (form) submitters.get(form)!.push(button)
    }
    for (const [form, buttons] of submitters) {
      // Without a submit button a form can still be submitted implicitly.
      for (const button of buttons.length ? buttons : [undefined]) {
        const action = button && attribute(button, 'formaction')
        const method = button && attribute(button, 'formmethod')
        const value = action ?? attribute(form, 'action')
        const verb = (method ?? attribute(form, 'method'))?.toLowerCase()
        // An omitted POST action submits to the document, even under a <base>.
        if (verb === 'dialog' || (value === undefined && verb !== 'post')) continue
        const at = button && action !== undefined ? position(button, 'formaction')
          : button && method !== undefined ? position(button, 'formmethod') : position(form, value === undefined ? 'method' : 'action')
        refs.push({ value: value || page.href, ...at, ...(verb === 'post' && { method: 'POST' as const }) })
      }
    }
    if (submitters.size) refs.sort((a, b) => a.offset - b.offset)
    anchors.set(flatPages.has(route.path) ? route.path + '.html' : file, ids)
    sources.push({ route, base: base ?? page, refs })
  }
  for (const { route, base, refs } of sources) {
    const document = documents?.get(route.path)
    const sourceLocations = new Map<string, LocalLink['source']>()
    const repeated = new Set<string>()
    if (document) {
      // Only attribute unique authored destinations to a verified rendered body.
      const file = (route.path === '/' ? '' : route.path) + '/index.html'
      const html = assets.get(file)?.toString() ?? ''
      const start = html.indexOf(document.body.html)
      const end = start + document.body.html.length
      if (start >= 0 && start === html.lastIndexOf(document.body.html)) {
        const offsets = new Map<string, number>()
        for (const ref of refs) {
          if (offsets.has(ref.value)) repeated.add(ref.value)
          offsets.set(ref.value, ref.offset)
        }
        for (const { href, line, column } of [...document.links, ...document.images]) {
          // Markdown encodes punctuation in bare URLs. Match the rendered spelling
          // only when it is unique, including malformed autolinks such as a final ].
          let value = href
          if (!offsets.has(value)) {
            try { value = encodeURI(href) } catch { continue }
          }
          const offset = offsets.get(value)
          if (offset === undefined || offset < start || offset >= end) continue
          if (sourceLocations.has(value)) repeated.add(value)
          sourceLocations.set(value, { file: document.source, line, column })
        }
      }
    }
    const seen = new Set<string>()
    const links: LocalLink[] = []
    for (const { value, line, method } of refs) {
      const url = URL.parse(value, base)
      // No network access. Never put credentials or query values into reports.
      if (url && (url.origin !== site || !['https:', 'http:'].includes(url.protocol))) continue
      const target = url ? url.pathname + (method ? '' : url.hash) : '(invalid URL)'
      const source = repeated.has(value) ? undefined : sourceLocations.get(value)
      const from = source ? { source } : {}
      const key = method ? method + ' ' + target : target
      if (seen.has(key)) continue
      seen.add(key)
      const path = url && decodePathname(url.pathname)
      let hash
      try {
        if (!url || !path) throw new Error()
        hash = method ? '' : decodeURIComponent(url.hash.slice(1))
      } catch {
        links.push({ line, target, method, kind: 'broken', problem: 'invalid URL', ...from })
        continue
      }
      if (method) {
        // A prerendered page shadows dynamic patterns. Its GET asset alone
        // cannot handle a write. Prefer a real Kiem handler over a declaration.
        const receiver = pages.get(path.replace(/\/$/, '') || '/') ?? dynamic.find(r => match(r.path, path))
        if (receiver?.methods?.includes(method)) links.push({ line, target, method, kind: 'request' })
        else if (delegated.has(url.pathname)) links.push({ line, target, method, kind: 'host' })
        else links.push({ line, target, method, kind: 'broken', problem: 'missing POST handler' })
        continue
      }
      const pathname = path.replace(/\/$/, '')
      const file = published.has(path) ? path : pathname + (flatPages.has(pathname) ? '.html' : '/index.html')
      const ids = anchors.get(file)
      if (ids && hash && !ids.has(hash) && hash.toLowerCase() !== 'top')
        links.push({ line, target, kind: 'broken', ...from, problem: 'missing anchor' })
      else if (ids) links.push({ line, target, kind: 'page' })
      else if (published.has(file)) links.push({ line, target, kind: 'file' })
      else {
        const receiver = dynamic.find(r => match(r.path, path))
        if (!receiver) links.push({ line, target, kind: 'broken', ...from, problem: 'missing page or file' })
        else if (receiver.methods && !receiver.methods.includes('GET'))
          links.push({ line, target, kind: 'broken', ...from, problem: 'missing GET handler' })
        else links.push({ line, target, kind: 'request' })
      }
    }
    route.links = links
  }
}
