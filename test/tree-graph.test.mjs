/**
 * Pure unit tests for the tree-branch graph builders (buildTreeGraph /
 * layoutTreeGraph / treeEdgePath) exported from lib/client.js. Follows the
 * client-bundle.test.mjs harness: evaluates the built bundle in a vm with
 * React stubs — no host, no DOM. Rebuild first (`npm run build`) when
 * lib/client*.js changed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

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
    fetch: () => Promise.reject(new Error('no network in smoke test')),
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

/**
 * Five records: a 1→2→3 chain (3 = delete), a host `replace` record (4) that
 * must be skipped like the list does, and seq 5 whose tree parent (99) is not
 * loaded ⇒ it must become its own root. Times 100/200/300/250/50.
 */
function fixture () {
  const records = [
    { boundarySeq: 1, kind: 'edit', createdAt: 100, turn: 1 },
    { boundarySeq: 2, kind: 'edit', createdAt: 200, turn: 2 },
    { boundarySeq: 3, kind: 'delete', createdAt: 300 },
    { boundarySeq: 4, kind: 'replace', createdAt: 250 },
    { boundarySeq: 5, kind: 'edit', createdAt: 50 },
  ]
  const tree = new Map([
    [1, { parent: null, children: [2] }],
    [2, { parent: 1, children: [3] }],
    [3, { parent: 2, children: [] }],
    [5, { parent: 99, children: [] }],
  ])
  const digests = new Map([
    [1, { what: { at: 100, new: { excerpt: 'hello' } }, turn: 1 }],
    [2, { what: { at: 200, new: { excerpt: 'edited' } }, turn: 2 }],
  ])
  return { records, tree, digests }
}

/**
 * A real fork: one parent (seq 10) with two leaf children (11, 12). Used to
 * exercise horizontal leaf slots + parent centering, independent of the
 * conversation-order spine (none of these nodes is a root-but-unlinked).
 */
function forkFixture () {
  const records = [
    { boundarySeq: 10, kind: 'edit', createdAt: 100, turn: 1 },
    { boundarySeq: 11, kind: 'edit', createdAt: 200, turn: 2 },
    { boundarySeq: 12, kind: 'edit', createdAt: 300, turn: 3 },
  ]
  const tree = new Map([
    [10, { parent: null, children: [11, 12] }],
    [11, { parent: 10, children: [] }],
    [12, { parent: 10, children: [] }],
  ])
  return { records, tree, digests: new Map() }
}

test('buildTreeGraph skips replace records and roots unloaded-parent nodes', () => {
  const { buildTreeGraph } = loadBundle()
  const { records, tree, digests } = fixture()
  const graph = buildTreeGraph({ records, tree, digests })
  // join(), not deepEqual: the bundle's arrays live in the vm realm, so their
  // prototypes differ from this realm's and deepStrictEqual would reject them.
  assert.equal(graph.nodes.map((n) => n.seq).sort((a, b) => a - b).join(','), '1,2,3,5')
  const bySeq = new Map(graph.nodes.map((n) => [n.seq, n]))
  assert.equal(bySeq.get(2).parentId, 1)
  assert.equal(bySeq.get(3).parentId, 2)
  assert.equal(bySeq.get(5).parentId, null, 'unloaded parent (99) must make seq 5 a root')
  assert.equal(bySeq.get(5).nested, true, 'the tree still reports seq 5 as nested')
  assert.equal(bySeq.get(1).current, true, 'a non-nested node is current, like the list')
  assert.equal(bySeq.get(2).current, false)
  assert.equal(bySeq.get(3).deleted, true, 'delete operations render dashed/faded')
})

test('buildTreeGraph highlights the newest chain as the current path', () => {
  const { buildTreeGraph } = loadBundle()
  const { records, tree, digests } = fixture()
  const graph = buildTreeGraph({ records, tree, digests })
  const bySeq = new Map(graph.nodes.map((n) => [n.seq, n]))
  // newest = seq 3 (time 300) ⇒ chain 3 → 2 → 1 is on the current path.
  assert.equal(bySeq.get(3).onCurrentPath, true)
  assert.equal(bySeq.get(2).onCurrentPath, true)
  assert.equal(bySeq.get(1).onCurrentPath, true)
  assert.equal(bySeq.get(5).onCurrentPath, false)
})

test('layoutTreeGraph gives leaves horizontal slots and centers parents', () => {
  const { buildTreeGraph, layoutTreeGraph } = loadBundle()
  const { records, tree, digests } = forkFixture()
  const layout = layoutTreeGraph(buildTreeGraph({ records, tree, digests }).nodes)
  // Two leaf children of s10 claim slots 0 and 1; the parent centers over them.
  assert.equal(layout.pos.get('s11').x, 0)
  assert.equal(layout.pos.get('s11').y, 132)
  assert.equal(layout.pos.get('s12').x, 206)
  assert.equal(layout.pos.get('s12').y, 132)
  assert.equal(layout.pos.get('s10').x, 103)
  assert.equal(layout.pos.get('s10').y, 0)
  const edges = layout.edges.map((e) => `${e.from}>${e.to}${e.onPath ? '*' : ''}`).sort().join(',')
  // newest = s12 (t=300) ⇒ chain s12→s10 on the current path; s11 is a side leaf.
  assert.equal(edges, 's10>s11,s10>s12*')
  assert.ok(layout.bounds.hi - layout.bounds.lo >= 176, 'bounds must cover the widest card row')
})

test('buildTreeGraph leaves independent roots unlinked (real forest, no artificial spine)', () => {
  const { buildTreeGraph } = loadBundle()
  const { records, tree, digests } = fixture()
  const graph = buildTreeGraph({ records, tree, digests })
  const bySeq = new Map(graph.nodes.map((n) => [n.seq, n]))
  // s5 and s1 are independent roots: neither may be chained to the other.
  assert.equal(bySeq.get(5).layoutParentId, null)
  assert.equal(bySeq.get(1).layoutParentId, null)
  assert.equal(bySeq.get(5).spineFrom, null)
  assert.equal(bySeq.get(1).spineFrom, null)
  // Nodes WITH a true parent keep the fork edge.
  assert.equal(bySeq.get(2).layoutParentId, 1)
  assert.equal(bySeq.get(2).spineFrom, null)
  assert.equal(bySeq.get(3).layoutParentId, 2)
  assert.equal(bySeq.get(3).spineFrom, null)
})

test('layoutTreeGraph lays independent roots side by side, not as a vertical trunk', () => {
  const { buildTreeGraph, layoutTreeGraph } = loadBundle()
  const { records, tree, digests } = fixture()
  const layout = layoutTreeGraph(buildTreeGraph({ records, tree, digests }).nodes)
  // Two independent roots each start their own column at depth 0.
  assert.equal(layout.pos.get('s5').x, 0)
  assert.equal(layout.pos.get('s5').y, 0)
  assert.equal(layout.pos.get('s1').x, 206)
  assert.equal(layout.pos.get('s1').y, 0)
  assert.equal(layout.pos.get('s2').x, 206)
  assert.equal(layout.pos.get('s2').y, 132)
  assert.equal(layout.pos.get('s3').x, 206)
  assert.equal(layout.pos.get('s3').y, 264)
  const edges = layout.edges.map((e) => `${e.from}>${e.to}${e.onPath ? '*' : ''}`).sort().join(',')
  assert.equal(edges, 's1>s2*,s2>s3*', 'no synthetic spine edge between independent roots')
})

test('buildTreeGraph excludes file-change/preimage records from the chat tree', () => {
  const { buildTreeGraph } = loadBundle()
  const records = [
    { boundarySeq: 1, kind: 'edit', createdAt: 100 },
    { boundarySeq: 2, kind: 'edit', createdAt: 200, preimage: true },
    { boundarySeq: 3, kind: 'preimage', createdAt: 300 },
    { boundarySeq: 4, kind: 'file', createdAt: 400 },
  ]
  const graph = buildTreeGraph({ records, tree: new Map(), digests: new Map() })
  assert.equal(graph.nodes.map((n) => n.seq).join(','), '1')
})

test('layoutTreeGraph survives a parent cycle without hanging', () => {
  const { layoutTreeGraph } = loadBundle()
  // layoutParentId cycle (s1↔s2): no root exists, so the defensive seed walk
  // plus the seen-set cycle guard must terminate with both nodes positioned.
  const nodes = [
    { id: 's1', seq: 1, layoutParentId: 2, time: 1, onCurrentPath: false },
    { id: 's2', seq: 2, layoutParentId: 1, time: 2, onCurrentPath: false },
  ]
  const layout = layoutTreeGraph(nodes)
  assert.equal(layout.pos.size, 2)
})

test('REGRESSION root-edit: a root that is the true parent of a later-time node must not cycle/vanish', () => {
  // User scenario: boundaries A(10) and B(20) were independent roots (spine A→B).
  // Then the user edits the ROOT message, adding boundary C(30) whose discarded set
  // contains B's seq ⇒ B becomes nested under C (boundaryTreeOf: parent(B)=C). C is
  // itself a root (nothing discards C). Time order A<B<C.
  // BUG (pre-fix): the spine links root C to its all-node predecessor B (C.layoutParent=B)
  // while B's true parent is C (B.layoutParent=C) ⇒ a 2-cycle disconnected from the only
  // real root A. layoutTreeGraph walks only from roots, so B and C get NO position and
  // "poof" off the canvas.
  const { buildTreeGraph, layoutTreeGraph } = loadBundle()
  const records = [
    { boundarySeq: 10, kind: 'edit', createdAt: 100, turn: 1 },
    { boundarySeq: 20, kind: 'edit', createdAt: 200, turn: 2 },
    { boundarySeq: 30, kind: 'edit', createdAt: 300, turn: 3 },
  ]
  const tree = new Map([
    [10, { parent: null, children: [] }],
    [20, { parent: 30, children: [] }],
    [30, { parent: null, children: [20] }],
  ])
  const graph = buildTreeGraph({ records, tree, digests: new Map() })
  const layout = layoutTreeGraph(graph.nodes)
  // Every node MUST get a position — none may vanish.
  assert.equal(layout.pos.size, 3, `all 3 nodes must be positioned, got ${layout.pos.size}`)
  for (const seq of [10, 20, 30]) {
    assert.ok(layout.pos.has(`s${seq}`), `s${seq} must have a position`)
  }
  // The layout parent graph must be acyclic: no node's layoutParentId may point to a
  // node that is (transitively) its own descendant via the same links.
  const bySeq = new Map(graph.nodes.map((n) => [n.seq, n]))
  const seesCycle = () => {
    for (const n of graph.nodes) {
      const seen = new Set([n.seq])
      let cur = n.layoutParentId
      while (cur !== null && cur !== undefined) {
        if (seen.has(cur)) return true
        seen.add(cur)
        cur = bySeq.get(cur)?.layoutParentId ?? null
      }
    }
    return false
  }
  assert.equal(seesCycle(), false, 'layoutParentId graph must be acyclic')
})

test('treeEdgePath emits a vertical cubic bezier', () => {
  const { treeEdgePath } = loadBundle()
  assert.equal(treeEdgePath(0, 0, 10, 100), 'M0 0 C0 50, 10 50, 10 100')
  // short vertical gap keeps the minimum control offset (26px)
  assert.equal(treeEdgePath(4, 64, 4, 80), 'M4 64 C4 90, 4 54, 4 80')
})