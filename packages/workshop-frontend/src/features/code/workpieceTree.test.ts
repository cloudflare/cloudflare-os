import { describe, expect, it } from 'vitest'
import type { TreeNode } from '@gadgets/workshop-shared/api'
import {
  ancestorDirs, browserTreePaths, buildBrowserTree, deriveChanges, fileChangeStatus,
  mergedPathStatuses, resolveRenamePath, type BrowserNode,
} from './workpieceTree'

const BASE: TreeNode[] = [
  { name: 'README.md', kind: 'file' },
  { name: 'bin', kind: 'dir', children: [{ name: 'run', kind: 'executable' }] },
  { name: 'src', kind: 'dir', children: [
    { name: 'a.ts', kind: 'file' },
    { name: 'lib', kind: 'dir', children: [{ name: 'util.ts', kind: 'file' }] },
    { name: 'link', kind: 'symlink' },
  ] },
  { name: 'vendor', kind: 'submodule' },
]

// A compact rendering of the tree for assertions: directories end in '/', children indented.
function render(nodes: readonly BrowserNode[], depth = 0): string[] {
  const out: string[] = []
  for (const node of nodes) {
    const indent = '  '.repeat(depth)
    if (node.kind === 'dir') {
      out.push(`${indent}${node.name}/`)
      out.push(...render(node.children, depth + 1))
    } else {
      out.push(`${indent}${node.name}${node.kind === 'file' ? '' : ` (${node.kind})`}`)
    }
  }
  return out
}

describe('buildBrowserTree', () => {
  it('lists the base with directories first, then leaves, each by name', () => {
    const tree = buildBrowserTree(BASE, [], new Set())
    expect(render(tree.roots)).toEqual([
      'bin/',
      '  run (executable)',
      'src/',
      '  lib/',
      '    util.ts',
      '  a.ts',
      '  link (symlink)',
      'README.md',
      'vendor (submodule)',
    ])
    expect(tree.leaves.get('bin/run')).toBe('executable')
    expect(tree.leaves.get('src/link')).toBe('symlink')
    expect(tree.leaves.get('vendor')).toBe('submodule')
    expect(tree.leaves.get('README.md')).toBe('file')
  })

  it('removes tombstoned leaves and drops directories left empty', () => {
    const tree = buildBrowserTree(BASE, [], new Set(['src/lib/util.ts', 'bin/run']))
    expect(render(tree.roots)).toEqual([
      'src/',
      '  a.ts',
      '  link (symlink)',
      'README.md',
      'vendor (submodule)',
    ])
    expect(tree.leaves.has('src/lib/util.ts')).toBe(false)
  })

  it('inserts overlay paths the base lacks, with virtual ancestors', () => {
    const tree = buildBrowserTree(BASE, ['docs/guide/intro.md', 'src/b.ts', 'zzz'], new Set())
    expect(render(tree.roots)).toEqual([
      'bin/',
      '  run (executable)',
      'docs/',
      '  guide/',
      '    intro.md',
      'src/',
      '  lib/',
      '    util.ts',
      '  a.ts',
      '  b.ts',
      '  link (symlink)',
      'README.md',
      'vendor (submodule)',
      'zzz',
    ])
    expect(tree.leaves.get('docs/guide/intro.md')).toBe('file')
  })

  it('keeps the base kind of a present path that names an existing leaf', () => {
    const tree = buildBrowserTree(BASE, ['bin/run'], new Set())
    expect(tree.leaves.get('bin/run')).toBe('executable')
  })

  it('follows the chat across a submodule: a gitlink it set, and a file that replaced one', () => {
    const tree = buildBrowserTree(
      BASE, ['README.md', 'deps/lib', 'vendor'], new Set(), new Set(['README.md', 'deps/lib']))
    expect(tree.leaves.get('README.md')).toBe('submodule')
    expect(tree.leaves.get('deps/lib')).toBe('submodule')
    expect(tree.leaves.get('vendor')).toBe('file')
  })

  it('a present path wins over a removal of the same path', () => {
    // The caller keeps these disjoint, but a set beats a tombstone if they ever overlap.
    const tree = buildBrowserTree(BASE, ['README.md'], new Set(['README.md']))
    expect(tree.leaves.has('README.md')).toBe(true)
  })

  it('is the overlay alone with no base', () => {
    const tree = buildBrowserTree(null, ['client.js', 'server.js'], new Set())
    expect(render(tree.roots)).toEqual(['client.js', 'server.js'])
  })

  it('ignores removals of paths the base lacks', () => {
    const tree = buildBrowserTree(BASE, [], new Set(['nope', 'src/nope/x']))
    expect(browserTreePaths(tree.roots)).toEqual(browserTreePaths(buildBrowserTree(BASE, [], new Set()).roots))
  })
})

describe('browserTreePaths', () => {
  it('flattens leaves in display order', () => {
    const tree = buildBrowserTree(BASE, [], new Set())
    expect(browserTreePaths(tree.roots)).toEqual([
      'bin/run', 'src/lib/util.ts', 'src/a.ts', 'src/link', 'README.md', 'vendor',
    ])
  })
})

describe('ancestorDirs', () => {
  it('names each directory above the path', () => {
    expect(ancestorDirs('a/b/c.ts')).toEqual(['a', 'a/b'])
    expect(ancestorDirs('top.ts')).toEqual([])
  })
})

describe('resolveRenamePath', () => {
  it('resolves the typed name against the file\'s own directory', () => {
    expect(resolveRenamePath('src/a.ts', 'b.ts')).toBe('src/b.ts')
    expect(resolveRenamePath('src/a.ts', 'sub/b.ts')).toBe('src/sub/b.ts')
    expect(resolveRenamePath('top.ts', 'b.ts')).toBe('b.ts')
  })

  it('moves up with `..` and anywhere with a leading slash', () => {
    expect(resolveRenamePath('src/a.ts', '../a.ts')).toBe('a.ts')
    expect(resolveRenamePath('src/deep/a.ts', '../other/./a.ts')).toBe('src/other/a.ts')
    expect(resolveRenamePath('src/deep/a.ts', '/lib/a.ts')).toBe('lib/a.ts')
  })

  it('rejects a destination above the root or with an empty segment', () => {
    expect(resolveRenamePath('src/a.ts', '../../a.ts')).toBeNull()
    expect(resolveRenamePath('top.ts', '..')).toBeNull()
    expect(resolveRenamePath('src/a.ts', 'sub//a.ts')).toBeNull()
    expect(resolveRenamePath('src/a.ts', 'dir/')).toBeNull()
  })
})

describe('fileChangeStatus', () => {
  it('is unknown while the review base read is in flight', () => {
    expect(fileChangeStatus('x', undefined, true)).toBeUndefined()
  })

  it('treats every displayed file as added when there is no review base', () => {
    expect(fileChangeStatus('x', undefined, false)).toBe('added')
    expect(fileChangeStatus(null, undefined, false)).toBe('unchanged')
  })

  it('compares against the review base', () => {
    expect(fileChangeStatus({oid: '1'.repeat(40), byteLength: 3}, {kind: 'absent'}, true)).toBe('added')
    expect(fileChangeStatus({oid: '1'.repeat(40), byteLength: 3}, {kind: 'text', text: 'old'}, true)).toBe('modified')
    const blob = { kind: 'blob' as const, blob: {oid: '1'.repeat(40), byteLength: 3} }
    expect(fileChangeStatus({oid: '1'.repeat(40), byteLength: 3}, blob, true)).toBe('unchanged')
    expect(fileChangeStatus({oid: '2'.repeat(40), byteLength: 3}, blob, true)).toBe('modified')
    expect(fileChangeStatus('text', blob, true)).toBe('modified')
    expect(fileChangeStatus('x', { kind: 'absent' }, true)).toBe('added')
    expect(fileChangeStatus(null, { kind: 'absent' }, true)).toBe('unchanged')
    expect(fileChangeStatus(null, { kind: 'text', text: 'x' }, true)).toBe('deleted')
    expect(fileChangeStatus('y', { kind: 'text', text: 'x' }, true)).toBe('modified')
    expect(fileChangeStatus('x', { kind: 'text', text: 'x' }, true)).toBe('unchanged')
    expect(fileChangeStatus('x', { kind: 'unreadable', message: 'binary' }, true)).toBe('modified')
  })

  it('compares a submodule by the commit it pins', () => {
    const pinned = { kind: 'unreadable' as const, message: 'vendor is a submodule', commitId: '1'.repeat(40) }
    expect(fileChangeStatus({ commitId: '1'.repeat(40) }, pinned, true)).toBe('unchanged')
    expect(fileChangeStatus({ commitId: '2'.repeat(40) }, pinned, true)).toBe('modified')
    expect(fileChangeStatus('x', pinned, true)).toBe('modified')
    // A symlink names no commit, so no submodule set over it is unchanged.
    expect(fileChangeStatus({ commitId: '1'.repeat(40) }, { kind: 'unreadable', message: 'vendor is a symlink' }, true))
      .toBe('modified')
  })
})

describe('deriveChanges', () => {
  const display = new Map<string, string | null>([
    ['kept.ts', 'same'], ['edited.ts', 'new'], ['new.ts', 'x'], ['gone.ts', null], ['never.ts', null],
  ])
  const displayed = (path: string) => display.get(path)

  it('lists every status but unchanged, in path order', () => {
    const originals = new Map([
      ['kept.ts', { kind: 'text', text: 'same' }], ['edited.ts', { kind: 'text', text: 'old' }],
      ['new.ts', { kind: 'absent' }], ['gone.ts', { kind: 'text', text: 'was' }],
      ['never.ts', { kind: 'absent' }],
    ] as const)
    const { statuses, changes } = deriveChanges([...display.keys()], displayed, originals, true)
    expect(changes).toEqual([
      { path: 'edited.ts', status: 'modified' },
      { path: 'new.ts', status: 'added' },
      { path: 'gone.ts', status: 'deleted' },
    ])
    expect(statuses.get('kept.ts')).toBe('unchanged')
    expect(statuses.get('never.ts')).toBe('unchanged')
  })

  it('keeps an unresolved removal listed as pending, and nothing else unresolved', () => {
    // Nothing has loaded from the review base yet: a removed path is listed nowhere else, so
    // it must stay selectable here; present paths are in the tree and can wait for a status.
    const { statuses, changes } = deriveChanges([...display.keys()], displayed, new Map(), true)
    expect(changes).toEqual([
      { path: 'gone.ts', status: 'pending' },
      { path: 'never.ts', status: 'pending' },
    ])
    expect(statuses.size).toBe(0)
  })

  it('needs no review base for a pending gadget', () => {
    const { changes } = deriveChanges([...display.keys()], displayed, new Map(), false)
    expect(changes).toEqual([
      { path: 'kept.ts', status: 'added' },
      { path: 'edited.ts', status: 'added' },
      { path: 'new.ts', status: 'added' },
    ])
  })
})

// A merge commit the chat is pinned at changed files that the chat's content never touched.
// They differ from the review base all the same, and accepting the chat would apply them.
describe('merged paths', () => {
  const contentTree: TreeNode[] = [
    { name: 'both.ts', kind: 'file' },
    { name: 'added.ts', kind: 'file' },
    { name: 'lib', kind: 'dir', children: [{ name: 'deep.ts', kind: 'file' }] },
  ]
  const reviewTree: TreeNode[] = [
    { name: 'both.ts', kind: 'file' },
    { name: 'deleted.ts', kind: 'file' },
    { name: 'lib', kind: 'dir', children: [{ name: 'deep.ts', kind: 'executable' }] },
  ]

  it('takes each status from the two trees', () => {
    const statuses = mergedPathStatuses(
      ['added.ts', 'both.ts', 'deleted.ts', 'lib/deep.ts', 'lib/nowhere.ts'],
      contentTree, reviewTree)
    expect(statuses).toEqual(new Map([
      ['added.ts', 'added'], ['both.ts', 'modified'], ['deleted.ts', 'deleted'],
      ['lib/deep.ts', 'modified'],
    ]))
  })

  it('lists a path only the merge changed, behind whatever the chat did to it since', () => {
    const merged = mergedPathStatuses(['both.ts', 'deleted.ts'], contentTree, reviewTree)
    // The chat has since put both.ts back as the review base has it.
    const display = new Map<string, string | null>([['both.ts', 'same'], ['edited.ts', 'new']])
    const originals = new Map([
      ['both.ts', { kind: 'text', text: 'same' }], ['edited.ts', { kind: 'text', text: 'old' }],
    ] as const)
    const { statuses, changes } = deriveChanges(
      ['both.ts', 'edited.ts'], path => display.get(path), originals, true, merged)
    expect(changes).toEqual([
      { path: 'deleted.ts', status: 'deleted' },
      { path: 'edited.ts', status: 'modified' },
    ])
    expect(statuses.get('both.ts')).toBe('unchanged')
  })
})
