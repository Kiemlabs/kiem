import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../bin/kiem.mjs', import.meta.url))
function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'kiem-seo-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  function write(file, source) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), source)
  }
  function report(status, ...args) {
    const result = spawnSync(process.execPath, [bin, 'check', ...args, '--json'], {
      cwd: root, encoding: 'utf8', timeout: 20000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, status, result.stderr + result.stdout)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, status === 0)
    return report
  }
  return { write, report, check: (...args) => report(...args).diagnostics }
}

function document(head) {
  return `<!doctype html><html lang="en"><head>
    ${head}
  </head><body><h1>Example</h1></body></html>`
}

function metadata(title, path, socialPath = path) {
  return `<title>${title}</title>
    <meta name="description" content="Read ${title}">
    <link rel="canonical" href="https://example.test${path}">
    <meta property="og:url" content="https://example.test${socialPath}">
    <meta property="og:title" content="${title}">
    <meta property="og:type" content="website">
    <meta property="og:image" content="https://example.test/share.png">`
}

test('the SEO warning budget excludes unrelated form warnings', t => {
  const { write, check } = project(t)
  const form = `<form data-state='{"n":1}'><button data-on-click="n++">+</button></form>`
  write('src/pages/index.kiem', document(metadata('Home', '/')).replace('</body>', form + '</body>'))
  assert.deepEqual(check(0, '--seo', '--deny-warnings').map(d => d.code), ['IMPLICIT_FORM_SUBMIT'])
})

test('SEO warnings are opt-in, grouped for social previews and enforceable in CI', t => {
  const { write, check } = project(t)
  write('src/pages/index.kiem', document('<script type="application/ld+json">{"name":}</script>'))
  assert.deepEqual(check(0), [])
  const warnings = check(0, '--seo')
  assert.deepEqual(warnings.map(d => d.code).sort(), [
    'SEO_INVALID_JSON_LD', 'SEO_MISSING_CANONICAL', 'SEO_MISSING_DESCRIPTION', 'SEO_MISSING_OG', 'SEO_MISSING_TITLE',
  ])
  for (const d of warnings) {
    assert.equal(d.phase, 'check')
    assert.equal(d.severity, 'warning')
    assert.equal(d.origin, 'generated')
    assert.equal(d.route, '/')
    assert.equal(d.file, 'src/pages/index.kiem')
    assert.ok(d.line > 0 && d.hint)
  }
  const og = warnings.find(d => d.code === 'SEO_MISSING_OG')
  for (const tag of ['og:url', 'og:title', 'og:type', 'og:image'])
    assert.ok((og.message + og.hint).includes(tag))
  assert.deepEqual(check(1, '--seo', '--deny-warnings'), warnings)
})

test('a targeted SEO check compares the rendered title with other generated paths', t => {
  const { write, check } = project(t)
  write('src/pages/posts/[slug].kiem', document('<title>{{ title }}</title>'))
  write('src/pages/posts/[slug].page.ts', `
    export const paths = () => [{ slug: 'first' }, { slug: 'second' }]
    export const load = () => ({ title: 'News & updates' })
  `)
  for (const slug of ['first', 'second']) {
    const route = '/posts/' + slug
    const warnings = check(0, route, '--seo')
    assert.ok(warnings.every(d => d.route === route))
    const duplicate = warnings.find(d => d.code === 'SEO_DUPLICATE_TITLE')
    const other = slug === 'first' ? 'second' : 'first'
    assert.ok(duplicate.related[0].message.includes('/posts/' + other))
  }
})

test('distinguish conflicting canonical tags, invalid URLs, social URL mismatches and aliases', t => {
  const { write, check } = project(t)
  const canonical = href => `<link rel="canonical" href="${href}">`
  write('src/pages/multiple.kiem', document(metadata('Multiple', '/multiple/') + canonical('https://example.test/other/')))
  write('src/pages/fragment.kiem', document(canonical('https://example.test/fragment/#part')))
  write('src/pages/invalid.kiem', document(canonical('https://[bad')))
  write('src/pages/social.kiem', document(metadata('Social', '/social/', '/other/')))
  write('src/pages/index.kiem', document(metadata('Home', '/')))
  write('src/pages/alias.kiem', document(metadata('Alias', '/')))
  const warnings = check(0, '--seo')
  const has = (route, code) => warnings.some(d => d.route === route && d.code === code)
  assert.ok(has('/multiple', 'SEO_MULTIPLE_CANONICAL'))
  assert.ok(has('/fragment', 'SEO_INVALID_CANONICAL'))
  assert.ok(has('/invalid', 'SEO_INVALID_CANONICAL'))
  assert.ok(has('/social', 'SEO_OG_URL_MISMATCH'))
  assert.ok(has('/alias', 'SEO_DUPLICATE_CANONICAL') || has('/', 'SEO_DUPLICATE_CANONICAL'))
})

test('shared images are valid and excluded pages cannot trigger duplicate titles', t => {
  const { write, check } = project(t)
  write('kiem.config.json', '{"site":"https://example.test","node":true}')
  write('src/pages/index.kiem', document(metadata('Home', '/') + '<script type="application/ld+json">{"@type":"WebSite"}</script>'))
  write('src/pages/about.kiem', document(metadata('About', '/about/')))
  write('src/pages/private.kiem', document('<title>Home</title><meta name="robots" content="NOINDEX, follow">'))
  for (const name of ['404', '500', 'account']) write('src/pages/' + name + '.kiem', document('<title>Home</title>'))
  write('src/pages/account.page.ts', "export const render = 'request'; export function load() { throw Error('unexpected request') }")
  write('src/pages/api/status.ts', "export function GET() { throw Error('unexpected request') }")
  assert.deepEqual(check(0, '--seo', '--deny-warnings'), [])
})

test('distinguish robots directives from values and report missing tags at the rendered head', t => {
  const { write, report } = project(t)
  write('src/pages/hidden.kiem', document('<meta name="robots" content="none">'))
  write('src/pages/index.kiem', document('<meta name="robots" content="index, max-image-preview: none">'))
  write('src/pages/empty.kiem', '<!doctype html>\n<html>\n<head></head><body><svg><title>Icon</title></svg></body></html>')
  write('src/pages/ok.kiem', document(metadata('Okay', '/ok/').replace('og:image', 'og:image:url')))
  const result = report(0, '--seo')
  assert.deepEqual(result.seo, { checked: 3, skipped: 1 })
  const titles = result.diagnostics.filter(d => d.code === 'SEO_MISSING_TITLE')
  assert.equal(titles.length, 2)
  assert.equal(titles.find(d => d.route === '/empty').line, 3)
  assert.ok(titles.some(d => d.route === '/'))
  assert.ok(!result.diagnostics.some(d => d.route === '/ok'))
})

test('keep link errors and SEO warnings together without leaking metadata values', t => {
  const { write, report } = project(t)
  const head = metadata('About', '/about/')
    .replace('https://example.test/about/', 'https:example.test/about/')
    .replace('https://example.test/share.png', 'https://user:seo-test-value@example.test/image?x=confidential')
    .replace('https://example.test/about/', '/about/')
  write('src/pages/index.kiem', document(head).replace('</body>', '<a href="/missing/">Lost</a></body>'))
  const result = report(1, '--links', '--seo', '--deny-warnings')
  assert.equal(result.error.code, 'CONSTRAINT')
  assert.deepEqual(result.diagnostics.map(d => d.code).sort(), [
    'BROKEN_LINK', 'SEO_INVALID_CANONICAL', 'SEO_INVALID_OG_IMAGE', 'SEO_INVALID_OG_URL',
  ])
  assert.doesNotMatch(JSON.stringify(result), /seo-test-value|confidential/)
  assert.equal(report(1, '--deny-warnings').error.code, 'USAGE')
})

test('check every Open Graph image including alternate og:image:url values', t => {
  const { write, check } = project(t)
  write('src/pages/index.kiem', document(metadata('Home', '/') + `
    <meta property="og:image:url" content="/second.png">
    <meta property="og:image" content="https://example.test/third.png">
    <meta property="og:image" content="/fourth.png">`))
  const warnings = check(0, '--seo')
  assert.deepEqual(warnings.map(d => d.code), ['SEO_INVALID_OG_IMAGE', 'SEO_INVALID_OG_IMAGE'])
  assert.ok(warnings[0].line < warnings[1].line)
})

test('trace local Open Graph aliases, responsive image preloads and video posters', t => {
  const { write, check } = project(t)
  write('kiem.config.json', '{"site":"https://example.test"}')
  const head = metadata('Film', '/').replace('og:image', 'og:image:url') + `
    <link rel="preload" as="image" imagesrcset="/a.webp 640w, /b.webp 1280w, https://cdn.test/c.webp 1920w">
    <link rel="preload" as="font" href="/font.woff2" imagesrcset="/unused.webp 1x">`
  write('src/pages/index.kiem', document(head).replace('</body>', '<video src="/film.mp4" poster="/cover.jpg"></video></body>'))
  write('public/font.woff2', '')
  write('public/film.mp4', '')
  const args = ['--links', '--seo', '--deny-warnings']
  const missing = ['share.png', 'a.webp', 'b.webp', 'cover.jpg']
  const errors = check(1, ...args)
  assert.equal(errors.length, missing.length)
  for (const name of missing) {
    assert.ok(errors.some(d => d.code === 'BROKEN_LINK' && d.message.includes('/' + name)))
    write('public/' + name, '')
  }
  assert.deepEqual(check(0, ...args), [])
})
