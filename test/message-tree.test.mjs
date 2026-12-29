import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

globalThis.__mtSqlite = await import('node:sqlite')
const { MessageTreeStore, buildOutline, handleOp, parseBlocks } = await import('../index.js')

const MD = `# 标题一
引言段落。

## 小节
- 要点甲
  - 子要点甲一
  - 子要点甲二
- 要点乙
1. 编号一
2. 编号二
`

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'mtree-'))
  const store = new MessageTreeStore(path.join(dir, 'tree.sqlite'))
  store.open()
  const ctx = {
    get: (key) => key === 'sessions' ? {
      get: (sessionId) => ({
        snapshotEvents: () => sessionId === 's1' ? [
          { type: 'assistant/message', data: { message: { id: 'm1', content: [{ type: 'text', text: MD }] } } },
          { type: 'user/message', data: { message: { id: 'u1', content: [{ type: 'text', text: '用户问题原文' }] } } },
        ] : [],
      }),
    } : undefined,
  }
  return { dir, store, ctx }
}

test('parseBlocks extracts headings, nested lists and paragraphs', () => {
  const blocks = parseBlocks(MD)
  const kinds = blocks.map(b => `${b.kind}:${b.level}:${b.title}`)
  assert.ok(kinds.includes('heading:1:标题一'))
  assert.ok(kinds.includes('heading:2:小节'))
  assert.ok(kinds.some(k => k.startsWith('para:0:引言段落')))
  assert.ok(kinds.includes('item:10:要点甲'))
  assert.ok(kinds.includes('item:11:子要点甲一'))
  assert.ok(kinds.includes('item:10:编号一'))
})

test('buildOutline nests lists under their heading', () => {
  const outline = buildOutline(MD, 'root')
  const h1 = outline.children[0]
  assert.equal(h1.title, '标题一')
  const para = h1.children.find(b => b.title.startsWith('引言段落'))
  assert.ok(para)
  const h2 = h1.children.find(b => b.title === '小节')
  assert.ok(h2)
  const item = h2.children.find(b => b.title === '要点甲')
  assert.ok(item)
  assert.deepEqual(item.children.map(c => c.title), ['子要点甲一', '子要点甲二'])
})

test('tree ops: folder, add, move, rename, duplicate, delete, session isolation', () => {
  const { dir, store, ctx } = setup()
  try {
    const a = 's1'; const b = 's2'
    const folder = handleOp(store, ctx, { op: 'createFolder', sessionId: a, title: '主题' }).node
    const msg = handleOp(store, ctx, { op: 'addMessage', sessionId: a, messageId: 'm1', role: 'assistant', parentId: folder.id }).node
    assert.ok(msg.title.length <= 61 && msg.title.startsWith('标题一'))
    assert.equal(msg.anchor.length > 0, true)
    assert.equal(handleOp(store, ctx, { op: 'list', sessionId: b }).nodes.length, 0)

    handleOp(store, ctx, { op: 'rename', sessionId: a, id: msg.id, title: '改名消息' })
    assert.equal(store.get(a, msg.id).title, '改名消息')

    // move to root before folder
    handleOp(store, ctx, { op: 'move', sessionId: a, id: msg.id, parentId: null, beforeId: folder.id })
    const roots = store.list(a).filter(n => !n.parentId).sort((x, y) => x.sortOrder - y.sortOrder)
    assert.deepEqual(roots.map(n => n.id), [msg.id, folder.id])

    // move after a sibling
    handleOp(store, ctx, { op: 'move', sessionId: a, id: msg.id, parentId: null, afterId: folder.id })
    const roots2 = store.list(a).filter(n => !n.parentId).sort((x, y) => x.sortOrder - y.sortOrder)
    assert.deepEqual(roots2.map(n => n.id), [folder.id, msg.id])

    // cycle guard
    assert.throws(() => handleOp(store, ctx, { op: 'move', sessionId: a, id: folder.id, parentId: folder.id }))

    // duplicate subtree keeps references, new ids
    const dup = handleOp(store, ctx, { op: 'duplicate', sessionId: a, id: folder.id, parentId: null }).node
    assert.notEqual(dup.id, folder.id)
    assert.equal(dup.title, '主题')

    // delete folder only removes the reference
    const del = handleOp(store, ctx, { op: 'delete', sessionId: a, id: folder.id })
    assert.equal(del.deleted, 1)
    assert.equal(store.get(a, msg.id).title, '改名消息')

    // persistence across reopen
    const reopened = new MessageTreeStore(store.dbPath); reopened.open()
    assert.equal(handleOp(reopened, ctx, { op: 'list', sessionId: a }).nodes.length >= 2, true)
    reopened.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('parseMessage: insert, exists, append, update keeps root', () => {
  const { dir, store, ctx } = setup()
  try {
    const a = 's1'
    const first = handleOp(store, ctx, { op: 'parseMessage', sessionId: a, messageId: 'm1', mode: 'auto' })
    assert.equal(first.exists, false)
    assert.ok(first.count >= 5)
    const root = store.get(a, first.rootId)
    assert.equal(root.type, 'section')
    assert.equal(root.parseMessageId, 'm1')
    const all = store.list(a)
    assert.ok(all.some(n => n.title === '要点甲' && n.messageId === 'm1'))

    const again = handleOp(store, ctx, { op: 'parseMessage', sessionId: a, messageId: 'm1', mode: 'auto' })
    assert.equal(again.exists, true)
    assert.deepEqual(again.rootIds, [first.rootId])

    // rename root, then update: root id + title survive, children rebuilt
    handleOp(store, ctx, { op: 'rename', sessionId: a, id: first.rootId, title: '我的解析' })
    const upd = handleOp(store, ctx, { op: 'parseMessage', sessionId: a, messageId: 'm1', mode: 'update' })
    assert.equal(upd.rootId, first.rootId)
    assert.equal(store.get(a, first.rootId).title, '我的解析')
    assert.ok(store.list(a).some(n => n.title === '要点甲'))

    const appended = handleOp(store, ctx, { op: 'parseMessage', sessionId: a, messageId: 'm1', mode: 'append' })
    assert.notEqual(appended.rootId, first.rootId)
    assert.equal(store.get(a, appended.rootId).parseMessageId, 'm1')

    const mermaid = handleOp(store, ctx, { op: 'exportMermaid', sessionId: a }).mermaid
    assert.match(mermaid, /^mindmap/)
    assert.match(mermaid, /我的解析/)

    const beforeClear = store.list(a).length
    const cleared = handleOp(store, ctx, { op: 'clearTree', sessionId: a })
    assert.equal(cleared.cleared, beforeClear)
    assert.equal(store.list(a).length, 0)
    assert.equal(handleOp(store, ctx, { op: 'clearTree', sessionId: a }).cleared, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('collapsed state persists per session', () => {
  const { dir, store, ctx } = setup()
  try {
    const folder = handleOp(store, ctx, { op: 'createFolder', sessionId: 's1', title: 'x' }).node
    handleOp(store, ctx, { op: 'setCollapsed', sessionId: 's1', id: folder.id, collapsed: true })
    assert.equal(store.get('s1', folder.id).collapsed, true)
    assert.equal(store.get('s2', folder.id), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
