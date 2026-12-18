/**
 * Regression tests for the inline message editor sizing, auto-grow bounds,
 * manual vertical resize preservation, and bubble attribution helpers.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { CSS } from '../lib/client-css.js'

function loadBundle () {
  const code = readFileSync(new URL('../lib/client.bundle.js', import.meta.url), 'utf8')
  let desc = null
  const win = { __ModuleLoader__: { load (d) { desc = d } } }
  const reactStub = new Proxy({ __esModule: true }, {
    get (t, p) {
      if (p in t) return t[p]
      if (p === 'default') return reactStub
      return function stub () { return { $$typeof: Symbol.for('react.element'), props: {}, key: null, ref: null } }
    },
  })
  const sandbox = {
    window: win,
    console,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    fetch: () => Promise.reject(new Error('no network in unit test')),
    crypto,
    performance,
  }
  sandbox.require = (id) => {
    if (id === 'react' || id === 'react-dom') return reactStub
    return {}
  }
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: 'client.bundle.js' })
  assert.ok(desc, 'window.__ModuleLoader__.load was never called')
  return desc.factory(sandbox.require)
}

test('computeEditorTextareaLayout enforces >= 4-line comfort floor even for 1-line or unmeasured messages', () => {
  const { computeEditorTextareaLayout } = loadBundle()

  // Unmeasured / empty fallback (e.g. bubbleSurface === null)
  const fallback = computeEditorTextareaLayout({})
  assert.equal(fallback.minHeight, 88)
  assert.equal(fallback.height, 88)
  assert.equal(fallback.overflowY, 'hidden')

  // 1-line bubble (22px content height): never collapses to 22px or 34px
  const oneLine = computeEditorTextareaLayout({ scrollHeight: 22, lineHeight: 22, viewportHeight: 900 })
  assert.equal(oneLine.height, 88)
  assert.equal(oneLine.overflowY, 'hidden')

  // Enlarged host font (e.g. --dsh-content-font-delta: +4px => lineHeight 26px => 4 rows = 104px)
  const scaled = computeEditorTextareaLayout({ scrollHeight: 30, lineHeight: 26, viewportHeight: 900 })
  assert.equal(scaled.minHeight, 104)
  assert.equal(scaled.height, 104)
})

test('computeEditorTextareaLayout auto-grows up to viewport cap and scrolls internally above cap', () => {
  const { computeEditorTextareaLayout } = loadBundle()

  // 7-line draft (154px) fits comfortably without internal scrollbar
  const medium = computeEditorTextareaLayout({ scrollHeight: 154, lineHeight: 22, viewportHeight: 900 })
  assert.equal(medium.height, 154)
  assert.equal(medium.overflowY, 'hidden')

  // Long draft (700px) caps at 420px on a 900px viewport and enables internal scrolling
  const longDraft = computeEditorTextareaLayout({ scrollHeight: 700, lineHeight: 22, viewportHeight: 900 })
  assert.equal(longDraft.maxAutoHeight, 420)
  assert.equal(longDraft.height, 420)
  assert.equal(longDraft.overflowY, 'auto')

  // Compact viewport (500px * 0.55 = 275px cap)
  const compactViewport = computeEditorTextareaLayout({ scrollHeight: 360, lineHeight: 22, viewportHeight: 500 })
  assert.equal(compactViewport.maxAutoHeight, 275)
  assert.equal(compactViewport.height, 275)
  assert.equal(compactViewport.overflowY, 'auto')
})

test('computeEditorTextareaLayout preserves user manual vertical resize height', () => {
  const { computeEditorTextareaLayout } = loadBundle()

  // User dragged the textarea taller than the 420px auto cap (e.g. 540px)
  const stretched = computeEditorTextareaLayout({
    scrollHeight: 200,
    lineHeight: 22,
    viewportHeight: 900,
    manualHeight: 540,
  })
  assert.equal(stretched.height, 540)
  assert.equal(stretched.overflowY, 'hidden')

  // User resized to 140px while draft is 300px tall => stays 140px and scrolls internally
  const shortened = computeEditorTextareaLayout({
    scrollHeight: 300,
    lineHeight: 22,
    viewportHeight: 900,
    manualHeight: 140,
  })
  assert.equal(shortened.height, 140)
  assert.equal(shortened.overflowY, 'auto')
})

test('measureBubbleSurface extracts pure contentHeight excluding padding and border', () => {
  const { measureBubbleSurface } = loadBundle()

  const fakeBubble = {
    getBoundingClientRect: () => ({ width: 240, height: 110 }),
    ownerDocument: {
      defaultView: {
        getComputedStyle: () => ({
          paddingTop: '10px',
          paddingRight: '16px',
          paddingBottom: '10px',
          paddingLeft: '16px',
          borderTopWidth: '1px',
          borderBottomWidth: '1px',
          borderTopStyle: 'solid',
          borderTopColor: 'rgb(0, 0, 0)',
          borderTopLeftRadius: '16px',
          fontWeight: '400',
          fontSize: '14px',
          lineHeight: '22px',
          fontFamily: 'sans-serif',
          backgroundColor: 'rgb(48, 48, 52)',
        }),
      },
    },
  }

  const surface = measureBubbleSurface(fakeBubble)
  assert.ok(surface)
  assert.equal(surface.width, '240px')
  assert.equal(surface.height, '110px')
  // 110 - (10 + 10 + 1 + 1) = 88px pure text content height (4 lines * 22px)
  assert.equal(surface.contentHeight, 88)
  assert.equal(surface.lineHeight, 22)
})

test('findBubbleForTrigger attributes by official node key and does not misattribute attachment-only rows', () => {
  const { findBubbleForTrigger } = loadBundle()

  const neighbourShortBubble = {
    id: 'short-neighbour',
    textContent: 'ok',
    getBoundingClientRect: () => ({ top: 10, bottom: 52, width: 48, height: 42 }),
  }
  const ownMentionBubble = {
    id: 'own-mention',
    // Rendered chip text differs from wire `@[Session](dsh-session:abc)` prefix
    textContent: '@Session please explain this architecture in detail',
    getBoundingClientRect: () => ({ top: 80, bottom: 168, width: 525, height: 88 }),
  }

  const docWithOwnBubble = {
    querySelector (sel) {
      if (sel.includes('"13:input-message:2"')) {
        return {
          matches: () => false,
          querySelector: (s) => (s === '[data-message-bubble]' ? ownMentionBubble : null),
          getBoundingClientRect: () => ({ width: 748, height: 116 }),
        }
      }
      return null
    },
    querySelectorAll () {
      return [neighbourShortBubble, ownMentionBubble]
    },
  }
  const trigger1 = {
    ownerDocument: docWithOwnBubble,
    closest: () => null,
    compareDocumentPosition: () => 2,
  }
  assert.equal(
    findBubbleForTrigger(trigger1, '@[Session](dsh-session:abc) please explain this architecture in detail', ['13:input-message:2']),
    ownMentionBubble,
  )

  // Attachment-only row: host row exists in DOM and has height > 0, but contains NO [data-message-bubble].
  // Must return null rather than falling back to neighbourShortBubble!
  const docAttachmentOnly = {
    querySelector (sel) {
      if (sel.includes('"13:input-message:3"')) {
        return {
          matches: () => false,
          querySelector: () => null,
          getBoundingClientRect: () => ({ width: 748, height: 140 }),
        }
      }
      return null
    },
    querySelectorAll () {
      return [neighbourShortBubble]
    },
  }
  const trigger2 = {
    ownerDocument: docAttachmentOnly,
    closest: () => null,
    compareDocumentPosition: () => 2,
  }
  assert.equal(
    findBubbleForTrigger(trigger2, '', ['13:input-message:3']),
    null,
  )
})

test('client stylesheet enables vertical resize, 4-row min-height floor, and scroll-anchor isolation', () => {
  assert.match(CSS, /\.dsh-rt-editor\{[^}]*min-width:208px/)
  assert.match(CSS, /\.dsh-rt-editor\{[^}]*overflow-anchor:none/)
  assert.match(CSS, /\.dsh-rt-textarea\{[^}]*resize:vertical/)
  assert.match(CSS, /\.dsh-rt-textarea\{[^}]*min-height:calc\(4 \* \(22px \+ var\(--dsh-content-font-delta,0px\)\)\)/)
})
