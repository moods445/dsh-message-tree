/**
 * DSH Message Tree — Host half.
 *
 * A per-Session, persistent, editable tree of references to chat messages.
 * The tree only *references* original messages (by Session id + message id +
 * an anchor snippet); it never modifies, moves or deletes chat content.
 *
 * Storage: one SQLite database owned by this plugin (`node:sqlite`,
 * DatabaseSync), defaulting to `<DSH_PROFILE_DIR>/message-tree/message-tree.sqlite`.
 * Every operation is synchronously durable (WAL + synchronous=FULL) before it
 * resolves, so create/delete/move/copy/rename are saved immediately.
 *
 * Client channel: the UI calls `handleOp` through the dynamic host harness
 * (`host.call('message-tree/op', args)`) when present, otherwise through the
 * `/message-tree` hidden command (`ctx.remote.commands.execute`). The agent
 * tool `message_tree` calls the very same function.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = '@local/dsh-message-tree'

const COMMAND_NAME = 'message-tree'
const HOST_CHANNEL = 'message-tree/op'
const now = () => new Date().toISOString()
const uid = () => randomUUID()
const TITLE_MAX = 120

/**
 * Append-only file logger next to the SQLite database (`message-tree.log`,
 * rotated to `.1` once past ~1 MiB at startup). Every write is guarded:
 * logging must never break plugin operation.
 */
function createFileLogger(logPath) {
  let ensured = false
  const write = (level, msg) => {
    try {
      if (!ensured) {
        ensured = true
        mkdirSync(path.dirname(logPath), { recursive: true })
        try {
          if (statSync(logPath).size > 1024 * 1024) renameSync(logPath, `${logPath}.1`)
        } catch { /* no existing log yet */ }
      }
      appendFileSync(logPath, `${now()} [${level}] ${msg}\n`, 'utf8')
    } catch { /* logging is best-effort */ }
  }
  return {
    info: (msg) => write('INFO', msg),
    warn: (msg) => write('WARN', msg),
    error: (msg) => write('ERROR', msg),
  }
}

function cleanTitle(value, fallback) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return (text || fallback || '未命名').slice(0, TITLE_MAX)
}

function truncate(text, max) {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim().replace(/^[#>\-•\s]+/, '')
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine
}

/** Extract readable text from a message content payload of unknown shape. */
export function blocksToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (!block || typeof block !== 'object') continue
    if (typeof block.text === 'string') parts.push(block.text)
    else if (typeof block.content === 'string') parts.push(block.content)
    else if (Array.isArray(block.content)) parts.push(blocksToText(block.content))
  }
  return parts.join('')
}

/**
 * Parse one reply's Markdown into a flat block list.
 * @returns {{kind:'heading'|'item'|'para', level:number, title:string}[]}
 *   heading levels are 1..6; item levels are >= 10 (10 + nesting depth).
 */
export function parseBlocks(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/)
  const blocks = []
  let inFence = false
  let paraLines = []
  const flushPara = () => {
    if (!paraLines.length) return
    const text = paraLines.join(' ').trim()
    paraLines = []
    if (text) blocks.push({ kind: 'para', level: 0, title: truncate(text, 80) })
  }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (/^(```|~~~)/.test(trimmed)) {
      flushPara()
      if (!inFence) blocks.push({ kind: 'para', level: 0, title: '代码块' })
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (!trimmed) { flushPara(); continue }
    const heading = trimmed.match(/^(#{1,6})\s+(.*\S)\s*#*\s*$/)
    if (heading) {
      flushPara()
      blocks.push({ kind: 'heading', level: heading[1].length, title: truncate(heading[2], TITLE_MAX) })
      continue
    }
    // Setext heading: a paragraph line followed by === or ---
    if (/^=+\s*$/.test(trimmed) || /^-+\s*$/.test(trimmed)) {
      if (paraLines.length === 1) {
        const level = trimmed.startsWith('=') ? 1 : 2
        blocks.push({ kind: 'heading', level, title: truncate(paraLines[0], TITLE_MAX) })
        paraLines = []
        continue
      }
      flushPara()
      continue
    }
    const item = raw.match(/^(\s*)(?:[-*+•]|\d{1,3}[.)])\s+(.*\S)\s*$/)
    if (item) {
      flushPara()
      const indent = item[1].replace(/\t/g, '  ').length
      const depth = Math.min(6, Math.floor(indent / 2))
      blocks.push({ kind: 'item', level: 10 + depth, title: truncate(item[2], TITLE_MAX) })
      continue
    }
    if (trimmed.startsWith('|')) { flushPara(); continue } // table rows: not structure
    paraLines.push(trimmed.replace(/^>\s?/, ''))
  }
  flushPara()
  return blocks
}

/**
 * Build an outline tree from parsed blocks.
 * Headings nest by level, list items nest by indentation under the current
 * heading/item, paragraphs attach under the innermost open heading/item.
 * @returns {{title:string, children:object[]}} outline root (no id yet)
 */
export function buildOutline(markdown, rootTitle) {
  const root = { kind: 'section', title: rootTitle, children: [] }
  const stack = [{ node: root, level: 0 }]
  for (const block of parseBlocks(markdown)) {
    const node = { kind: 'section', title: block.title, children: [] }
    if (block.kind === 'para') {
      stack[stack.length - 1].node.children.push(node)
      continue
    }
    while (stack.length > 1 && stack[stack.length - 1].level >= block.level) stack.pop()
    stack[stack.length - 1].node.children.push(node)
    stack.push({ node, level: block.level })
  }
  return root
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
  session_id TEXT NOT NULL,
  id TEXT NOT NULL,
  parent_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('folder','message','section')),
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  message_id TEXT,
  role TEXT,
  anchor TEXT,
  parse_message_id TEXT,
  collapsed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, id)
);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(session_id, parent_id, sort_order);
`

/** SQLite-backed node store. All reads/writes are per-Session. */
export class MessageTreeStore {
  constructor(dbPath) {
    this.dbPath = dbPath
    this.db = null
  }

  open() {
    if (this.db) return this.db
    // eslint-disable-next-line no-undef
    const { DatabaseSync } = requireSqlite()
    mkdirSync(path.dirname(this.dbPath), { recursive: true })
    const db = new DatabaseSync(this.dbPath)
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;')
    db.exec(SCHEMA)
    this.db = db
    return db
  }

  close() {
    try { this.db?.close() } catch { /* already closed */ }
    this.db = null
  }

  tx(fn) {
    const db = this.open()
    db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn(db)
      db.exec('COMMIT')
      return out
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  rowToNode(row) {
    if (!row) return null
    return {
      id: row.id,
      parentId: row.parent_id ?? null,
      type: row.type,
      title: row.title,
      sortOrder: row.sort_order,
      messageId: row.message_id ?? null,
      role: row.role ?? null,
      anchor: row.anchor ?? null,
      parseMessageId: row.parse_message_id ?? null,
      collapsed: row.collapsed === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /** Flat node list for one Session, siblings ordered. */
  list(sessionId) {
    const rows = this.open().prepare(
      'SELECT * FROM nodes WHERE session_id = ? ORDER BY parent_id IS NOT NULL, parent_id, sort_order, created_at',
    ).all(sessionId)
    return rows.map(row => this.rowToNode(row))
  }

  get(sessionId, id) {
    return this.rowToNode(this.open().prepare(
      'SELECT * FROM nodes WHERE session_id = ? AND id = ?',
    ).get(sessionId, id))
  }

  siblings(db, sessionId, parentId) {
    const rows = parentId
      ? db.prepare('SELECT * FROM nodes WHERE session_id = ? AND parent_id = ? ORDER BY sort_order, created_at').all(sessionId, parentId)
      : db.prepare('SELECT * FROM nodes WHERE session_id = ? AND parent_id IS NULL ORDER BY sort_order, created_at').all(sessionId)
    return rows.map(row => this.rowToNode(row))
  }

  renumber(db, sessionId, parentId) {
    const list = this.siblings(db, sessionId, parentId)
    const stmt = db.prepare('UPDATE nodes SET sort_order = ? WHERE session_id = ? AND id = ?')
    list.forEach((node, index) => stmt.run(index, sessionId, node.id))
    return list
  }

  insert(db, sessionId, node, sortOrder) {
    const at = sortOrder ?? (this.siblings(db, sessionId, node.parentId).length)
    db.prepare(`INSERT INTO nodes
      (session_id, id, parent_id, type, title, sort_order, message_id, role, anchor, parse_message_id, collapsed, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      sessionId, node.id, node.parentId, node.type, node.title, at,
      node.messageId ?? null, node.role ?? null, node.anchor ?? null,
      node.parseMessageId ?? null, node.collapsed ? 1 : 0, node.createdAt, node.updatedAt,
    )
    return at
  }

  /** Collect a subtree (node first, then descendants depth-first). */
  subtree(sessionId, rootId) {
    const all = this.list(sessionId)
    const byParent = new Map()
    for (const node of all) {
      const key = node.parentId ?? ''
      if (!byParent.has(key)) byParent.set(key, [])
      byParent.get(key).push(node)
    }
    const out = []
    const walk = (id) => {
      const node = all.find(n => n.id === id)
      if (!node) return
      out.push(node)
      for (const child of byParent.get(id) ?? []) walk(child.id)
    }
    walk(rootId)
    return out
  }

  isDescendant(sessionId, ancestorId, candidateId) {
    if (candidateId === null || candidateId === undefined) return false
    let cur = this.get(sessionId, candidateId)
    while (cur) {
      if (cur.id === ancestorId) return true
      cur = cur.parentId ? this.get(sessionId, cur.parentId) : null
    }
    return false
  }

  /** Insert an outline tree under parentId; returns created node ids. */
  insertOutline(sessionId, parentId, outline, messageId) {
    return this.tx((db) => {
      const ids = []
      const insertNode = (node, parent) => {
        const id = uid()
        const stamp = now()
        this.insert(db, sessionId, {
          id, parentId: parent, type: 'section', title: node.title,
          messageId, parseMessageId: undefined, createdAt: stamp, updatedAt: stamp,
        })
        ids.push(id)
        for (const child of node.children) insertNode(child, id)
        return id
      }
      insertNode(outline, parentId)
      return ids
    })
  }
}

let sqliteModule
function requireSqlite() {
  if (!sqliteModule) {
    // node:sqlite is built into modern Node; loaded lazily so a missing
    // runtime fails this plugin loudly instead of at import time elsewhere.
    sqliteModule = globalThis.__mtSqlite ?? null
  }
  if (!sqliteModule) throw new Error('node:sqlite unavailable in this Node runtime')
  return sqliteModule
}

/** Resolve a message's text from a live Session's event log, if attached. */
export function sessionMessageText(ctx, sessionId, messageId) {
  try {
    const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
    const session = sessions?.get?.(sessionId)
    if (!session || typeof session.snapshotEvents !== 'function') return null
    for (const event of session.snapshotEvents()) {
      const data = event?.data ?? {}
      const message = data.message && typeof data.message === 'object' ? data.message : null
      const candidateId = message?.id ?? data.messageId ?? data.id
      if (candidateId !== messageId) continue
      const text = blocksToText(message?.content ?? data.content) || (typeof data.text === 'string' ? data.text : '')
      if (text) return text
    }
  } catch { /* fall through */ }
  return null
}

/**
 * The single operation entry shared by UI channel and agent tool.
 * @param store MessageTreeStore
 * @param ctx host Context (for live Session lookup)
 * @param args {op, sessionId, ...}
 */
export function handleOp(store, ctx, args = {}) {
  const op = String(args.op ?? '')
  const sessionId = String(args.sessionId ?? '')
  if (!sessionId) throw new Error('message-tree: sessionId 必填')
  store.open()
  switch (op) {
    case 'list':
      return { nodes: store.list(sessionId) }
    case 'createFolder': {
      const parentId = args.parentId ?? null
      const node = { id: uid(), parentId, type: 'folder', title: cleanTitle(args.title, '新目录'), createdAt: now(), updatedAt: now() }
      store.tx((db) => { store.insert(db, sessionId, node) })
      return { node: store.get(sessionId, node.id) }
    }
    case 'addMessage': {
      const messageId = String(args.messageId ?? '')
      if (!messageId) throw new Error('message-tree: messageId 必填')
      const text = sessionMessageText(ctx, sessionId, messageId)
      const title = cleanTitle(args.title || (text ? truncate(text, 60) : ''), `消息 ${messageId.slice(0, 8)}`)
      const anchor = truncate(text || args.anchor || '', 120)
      const node = {
        id: uid(), parentId: args.parentId ?? null, type: 'message', title,
        messageId, role: args.role ?? null, anchor: anchor || null,
        createdAt: now(), updatedAt: now(),
      }
      store.tx((db) => { store.insert(db, sessionId, node) })
      return { node: store.get(sessionId, node.id) }
    }
    case 'parseMessage': {
      const messageId = String(args.messageId ?? '')
      if (!messageId) throw new Error('message-tree: messageId 必填')
      const text = sessionMessageText(ctx, sessionId, messageId) ?? String(args.text ?? '')
      if (!text.trim()) throw new Error('message-tree: 未能读取该消息原文（会话未加载时请在消息旁点解析）')
      const existing = store.list(sessionId).filter(n => n.parseMessageId === messageId && n.type === 'section' && n.messageId === messageId)
      const roots = existing.filter(n => {
        const parent = n.parentId ? store.get(sessionId, n.parentId) : null
        return !parent
      })
      const parseRoots = roots.length ? roots : existing.slice(0, 1)
      const mode = String(args.mode ?? 'auto')
      if (mode === 'auto' && parseRoots.length) {
        return { exists: true, rootIds: parseRoots.map(n => n.id), count: 0 }
      }
      const firstTitle = parseBlocks(text).find(b => b.kind === 'heading')?.title
        ?? truncate(text, 40) ?? '回复解析'
      const outline = buildOutline(text, `解析 · ${args.title ? cleanTitle(args.title, '') : firstTitle}`)
      if (mode === 'update' && parseRoots.length) {
        const rootId = parseRoots[0].id
        const descendants = store.subtree(sessionId, rootId).filter(n => n.id !== rootId)
        store.tx((db) => {
          const stmt = db.prepare('DELETE FROM nodes WHERE session_id = ? AND id = ?')
          for (const node of descendants) stmt.run(sessionId, node.id)
        })
        // Rebuild children under the kept root (its id, title and position survive).
        const children = outline.children
        let count = 0
        store.tx((db) => {
          const insertNode = (node, parent) => {
            const id = uid(); const stamp = now(); count++
            store.insert(db, sessionId, {
              id, parentId: parent, type: 'section', title: node.title,
              messageId, createdAt: stamp, updatedAt: stamp,
            })
            for (const child of node.children) insertNode(child, id)
          }
          for (const child of children) insertNode(child, rootId)
          db.prepare('UPDATE nodes SET updated_at = ? WHERE session_id = ? AND id = ?').run(now(), sessionId, rootId)
        })
        return { exists: true, rootId, count, mode: 'update' }
      }
      const firstLine = truncate(args.title || firstTitle, TITLE_MAX)
      const rootOutline = { ...outline, title: `解析 · ${firstLine}` }
      const ids = store.insertOutline(sessionId, args.parentId ?? null, rootOutline, messageId)
      // Stamp the parse root (and only it) with the source message id.
      const rootId = ids[0]
      store.tx((db) => {
        db.prepare('UPDATE nodes SET parse_message_id = ?, anchor = ? WHERE session_id = ? AND id = ?')
          .run(messageId, truncate(text, 120), sessionId, rootId)
      })
      return { exists: false, rootId, count: ids.length - 1, mode: 'append' }
    }
    case 'rename': {
      const id = String(args.id ?? '')
      const title = cleanTitle(args.title, '')
      if (!id || !title) throw new Error('message-tree: 节点与名称必填')
      store.tx((db) => {
        db.prepare('UPDATE nodes SET title = ?, updated_at = ? WHERE session_id = ? AND id = ?')
          .run(title, now(), sessionId, id)
      })
      return { node: store.get(sessionId, id) }
    }
    case 'setCollapsed': {
      const id = String(args.id ?? '')
      store.tx((db) => {
        db.prepare('UPDATE nodes SET collapsed = ?, updated_at = ? WHERE session_id = ? AND id = ?')
          .run(args.collapsed ? 1 : 0, now(), sessionId, id)
      })
      return { node: store.get(sessionId, id) }
    }
    case 'move': {
      const id = String(args.id ?? '')
      const node = store.get(sessionId, id)
      if (!node) throw new Error('message-tree: 节点不存在')
      const parentId = args.parentId ?? null
      if (parentId) {
        const parent = store.get(sessionId, parentId)
        if (!parent) throw new Error('message-tree: 目标目录不存在')
        if (parent.type === 'message') throw new Error('message-tree: 消息节点不能包含子节点')
        if (parentId === id || store.isDescendant(sessionId, id, parentId)) {
          throw new Error('message-tree: 不能移动到自身或其子节点下')
        }
      }
      const oldParentId = node.parentId
      store.tx((db) => {
        db.prepare('UPDATE nodes SET parent_id = ?, updated_at = ? WHERE session_id = ? AND id = ?')
          .run(parentId, now(), sessionId, id)
        let list = store.renumber(db, sessionId, parentId)
        if (args.beforeId) {
          const ids = list.map(n => n.id).filter(x => x !== id)
          const at = ids.indexOf(String(args.beforeId))
          if (at >= 0) {
            ids.splice(at, 0, id)
            const stmt = db.prepare('UPDATE nodes SET sort_order = ? WHERE session_id = ? AND id = ?')
            ids.forEach((x, i) => stmt.run(i, sessionId, x))
            list = store.renumber(db, sessionId, parentId)
          }
        } else if (args.afterId) {
          const ids = list.map(n => n.id).filter(x => x !== id)
          const at = ids.indexOf(String(args.afterId))
          if (at >= 0) {
            ids.splice(at + 1, 0, id)
            const stmt = db.prepare('UPDATE nodes SET sort_order = ? WHERE session_id = ? AND id = ?')
            ids.forEach((x, i) => stmt.run(i, sessionId, x))
          }
        } else if (args.toEnd) {
          const ids = list.map(n => n.id).filter(x => x !== id)
          ids.push(id)
          const stmt = db.prepare('UPDATE nodes SET sort_order = ? WHERE session_id = ? AND id = ?')
          ids.forEach((x, i) => stmt.run(i, sessionId, x))
        }
        if (oldParentId !== parentId) store.renumber(db, sessionId, oldParentId)
      })
      return { nodes: store.list(sessionId) }
    }
    case 'delete': {
      const id = String(args.id ?? '')
      const node = store.get(sessionId, id)
      if (!node) return { deleted: 0 }
      const subtree = store.subtree(sessionId, id)
      store.tx((db) => {
        const stmt = db.prepare('DELETE FROM nodes WHERE session_id = ? AND id = ?')
        for (const n of subtree) stmt.run(sessionId, n.id)
        store.renumber(db, sessionId, node.parentId)
      })
      return { deleted: subtree.length }
    }
    case 'duplicate': {
      const id = String(args.id ?? '')
      const source = store.get(sessionId, id)
      if (!source) throw new Error('message-tree: 节点不存在')
      const parentId = args.parentId !== undefined ? args.parentId : source.parentId
      if (parentId && store.isDescendant(sessionId, id, parentId)) {
        throw new Error('message-tree: 不能复制到自身或其子节点下')
      }
      const subtree = store.subtree(sessionId, id)
      const idMap = new Map()
      for (const n of subtree) idMap.set(n.id, uid())
      const stamp = now()
      store.tx((db) => {
        for (const n of subtree) {
          store.insert(db, sessionId, {
            id: idMap.get(n.id),
            parentId: n.id === id ? parentId : idMap.get(n.parentId),
            type: n.type, title: n.title, messageId: n.messageId, role: n.role,
            anchor: n.anchor, parseMessageId: n.id === id ? null : n.parseMessageId,
            collapsed: n.collapsed, createdAt: stamp, updatedAt: stamp,
          })
        }
      })
      return { node: store.get(sessionId, idMap.get(id)), count: subtree.length }
    }
    case 'clearTree': {
      const count = store.list(sessionId).length
      if (count) {
        store.tx((db) => {
          db.prepare('DELETE FROM nodes WHERE session_id = ?').run(sessionId)
        })
      }
      return { cleared: count }
    }
    case 'exportMermaid': {
      const nodes = store.list(sessionId)
      const label = (n) => n.title.replace(/["\n]/g, ' ').slice(0, 60)
      const lines = ['mindmap']
      const byId = new Map(nodes.map(n => [n.id, n]))
      const build = (node, depth) => {
        const marker = node.type === 'folder' ? '📁' : node.type === 'message' ? '💬' : '§'
        lines.push(`${'  '.repeat(depth)}${marker} ${label(node)}`)
        for (const child of nodes.filter(n => n.parentId === node.id)) build(child, depth + 1)
      }
      for (const root of nodes.filter(n => !n.parentId || !byId.has(n.parentId))) build(root, 1)
      if (!nodes.length) lines.push('  root((消息树))')
      return { mermaid: lines.join('\n') }
    }
    default:
      throw new Error(`message-tree: 未知操作 ${op}`)
  }
}

function discoverProfileDir() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  const home = homedir()
  if (process.env.DSH_PROFILE) {
    const candidate = path.join(home, '.dsh', 'profiles', process.env.DSH_PROFILE)
    if (existsSync(candidate)) return candidate
  }
  // The Host process may carry neither variable; the profile that installed
  // this bundle names it in its package.json dependencies.
  const profilesRoot = path.join(home, '.dsh', 'profiles')
  try {
    for (const entry of readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(profilesRoot, entry.name)
      try {
        const manifest = readFileSync(path.join(dir, 'package.json'), 'utf8')
        if (manifest.includes('"@local/dsh-message-tree"')) return dir
      } catch { /* keep scanning */ }
    }
  } catch { /* no profiles root */ }
  return undefined
}

function defaultDbPath(config = {}) {
  if (typeof config.dbPath === 'string' && config.dbPath.trim()) return config.dbPath.trim()
  const profileDir = discoverProfileDir()
  if (profileDir) return path.join(profileDir, 'message-tree', 'message-tree.sqlite')
  const packageDir = path.dirname(fileURLToPath(import.meta.url))
  return path.join(packageDir, 'data', 'message-tree.sqlite')
}

/** Cordis plugin entry. */
export async function apply(ctx, config = {}) {
  const dbPath = defaultDbPath(config)
  const log = createFileLogger(path.join(path.dirname(dbPath), 'message-tree.log'))
  log.info('apply start')
  // node:sqlite is built into Node >= 22.5; import dynamically so the plugin
  // still loads (and reports a clear error) on runtimes without it.
  try {
    globalThis.__mtSqlite = await import('node:sqlite')
    sqliteModule = globalThis.__mtSqlite
  } catch (error) {
    log.error(`node:sqlite 不可用: ${error?.message ?? error}`)
    ctx?.logger?.error?.(`message-tree: node:sqlite 不可用: ${error?.message ?? error}`)
    throw error
  }
  const store = new MessageTreeStore(dbPath)
  store.open()
  log.info(`sqlite opened: ${dbPath}`)
  const service = {
    store,
    handle: (args) => handleOp(store, ctx, args),
  }
  ctx.provide('messageTree', service)
  ctx.effect(() => () => store.close(), 'message-tree: close sqlite')

  const handle = (args) => {
    try {
      return handleOp(store, ctx, args ?? {})
    } catch (error) {
      log.error(`op ${args?.op ?? '?'} failed: ${error?.message ?? error}`)
      return { error: String(error?.message ?? error) }
    }
  }

  // Preferred client channel when the dynamic host harness is present.
  try {
    if (typeof harness !== 'undefined' && harness && typeof harness.handle === 'function') {
      harness.handle(HOST_CHANNEL, handle)
      log.info(`host channel registered: ${HOST_CHANNEL}`)
    } else {
      log.warn(`host channel unavailable (typeof harness=${typeof harness}); client will use the slash-command fallback (visible in session log)`)
    }
  } catch (error) {
    log.error(`host channel registration failed: ${error?.message ?? error}; client will use the slash-command fallback`)
  }

  // Fallback client channel: hidden slash command carrying JSON arguments.
  // Optional services are reached via ctx.get(): touching ctx.commands /
  // ctx.tools without an inject declaration throws in Cordis.
  const commands = typeof ctx?.get === 'function' ? ctx.get('commands') : undefined
  if (commands?.register) {
    ctx.effect(() => commands.register({
      name: COMMAND_NAME,
      description: '内部命令：消息树操作（JSON 参数，回复 JSON 结果）',
      // Ops run constantly from the panel; keep their payloads out of the
      // session log so they don't clutter the transcript as command records.
      recordInput: false,
      input: { hint: '<encoded-json>' },
      handler: async (invocation) => {
        try {
          const raw = String(invocation?.rawInput ?? '').trim()
          const args = raw ? JSON.parse(decodeURIComponent(raw)) : {}
          const result = handle(args)
          if (result && typeof result === 'object' && 'error' in result) {
            return { kind: 'error', text: String(result.error) }
          }
          return { kind: 'success', text: JSON.stringify(result ?? {}) }
        } catch (error) {
          log.error(`command channel failed: ${error?.message ?? error}`)
          return { kind: 'error', text: String(error?.message ?? error) }
        }
      },
    }), 'message-tree: command channel')
    log.info('slash-command fallback registered (used only when host channel is unavailable)')
  }

  // Agent tool sharing the same operations. Registered as a raw
  // ToolDefinition ({name, description, parameters JSON schema, output,
  // execute}) so the bundle needs no runtime dependency on dsh-tools.
  try {
    let tools
    try { tools = typeof ctx?.get === 'function' ? ctx.get('tools') : undefined } catch { tools = undefined }
    if (!tools) { try { tools = ctx.tools } catch { tools = undefined } }
    if (!tools?.register) throw new Error('tools service unavailable')
    const strParam = (description) => ({ type: 'string', description })
    ctx.effect(() => tools.register({
      name: 'message_tree',
      description: 'Organize the current conversation into a persistent, editable message tree (folders, message references and parsed reply sections) stored per Session in SQLite. Actions: list, create_folder, add_message, parse_message, rename, move, delete, duplicate, export_mermaid. Original chat messages are never modified. sessionId defaults to the calling agent session.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: strParam('One of: list, create_folder, add_message, parse_message, rename, move, delete, duplicate, export_mermaid'),
          sessionId: strParam('Session id owning the tree. Omit to use the calling agent session.'),
          parentId: strParam('Parent folder/section node id, or empty for root.'),
          nodeId: strParam('Target node id for rename/move/delete/duplicate.'),
          title: strParam('Node title for create_folder/rename.'),
          messageId: strParam('Chat message id for add_message/parse_message.'),
          beforeId: strParam('Sibling node to insert before (move only).'),
          afterId: strParam('Sibling node to insert after (move only).'),
          mode: strParam('parse_message only: auto (ask if exists), update (rebuild under kept root), append (new root).'),
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        // Compact human/model-readable summary instead of a raw JSON dump
        // in the transcript. Node ids stay intact for follow-up calls.
        render: (args, value) => {
          const v = value && typeof value === 'object' ? value : {};
          if (Array.isArray(v.nodes)) {
            const lines = v.nodes.map(n =>
              `- [${n.type}] ${n.title} (id=${n.id}${n.parentId ? `, parent=${n.parentId}` : ', parent=root'}${n.messageId ? `, message=${n.messageId}` : ''})`);
            return [{ type: 'text', text: `消息树共 ${v.nodes.length} 个节点：\n${lines.join('\n')}` }];
          }
          if (v.node) return [{ type: 'text', text: `已完成：${v.node.type}「${v.node.title}」(id=${v.node.id})` }];
          if (v.exists) return [{ type: 'text', text: `该消息已有解析结果，根节点：${(v.rootIds ?? []).join(', ')}（用 mode=update 更新结构，或 mode=append 新增一份）` }];
          if (typeof v.mermaid === 'string') return [{ type: 'text', text: v.mermaid }];
          if (typeof v.text === 'string') return [{ type: 'text', text: v.text }];
          return [{ type: 'text', text: JSON.stringify(v) }];
        },
      },
      async execute(args, exec) {
        const sessionId = args.sessionId || exec?.agent?.session?.id || exec?.agent?.sessionId
        if (!sessionId) throw new Error('message_tree: sessionId unavailable (no calling agent session)')
        const map = {
          list: 'list', create_folder: 'createFolder', add_message: 'addMessage',
          parse_message: 'parseMessage', rename: 'rename', move: 'move',
          delete: 'delete', duplicate: 'duplicate', export_mermaid: 'exportMermaid', clear_tree: 'clearTree',
        }
        const op = map[String(args.action ?? '')]
        if (!op) throw new Error(`message_tree: unknown action ${args.action}`)
        return handleOp(store, ctx, {
          op, sessionId,
          parentId: args.parentId || null,
          id: args.nodeId, title: args.title,
          messageId: args.messageId, beforeId: args.beforeId, afterId: args.afterId, mode: args.mode,
          role: 'assistant',
        })
      },
      presentCall: (args) => {
        const labels = {
          list: '查看目录', create_folder: '新建目录', add_message: '加入节点',
          parse_message: '解析消息', rename: '重命名节点', move: '移动节点',
          delete: '删除节点', duplicate: '复制子树', export_mermaid: '导出 Mermaid', clear_tree: '清空消息树',
        };
        const kinds = {
          list: 'read', export_mermaid: 'read', delete: 'delete', move: 'move', clear_tree: 'delete',
        };
        return {
          card: 'generic',
          title: `消息树 · ${labels[args?.action] ?? args?.action ?? '操作'}`,
          kind: kinds[args?.action] ?? 'edit',
          // Deliberately no rawInput: the full args object rendered as a
          // bare JSON dump in the session transcript.
        };
      },
    }), 'message-tree: agent tool')
    log.info('agent tool registered: message_tree')
  } catch (error) {
    log.error(`agent tool unavailable: ${error?.message ?? error}`)
    ctx?.logger?.warn?.(`message-tree: agent tool unavailable: ${error?.message ?? error}`)
  }
}

export { COMMAND_NAME, HOST_CHANNEL }
