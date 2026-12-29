window.__ModuleLoader__.load({
  id: '@local/dsh-message-tree',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState, useCallback } = React;

    const ID = '@local/dsh-message-tree';
    const HOST_CHANNEL = 'message-tree/op';
    const MIME = 'application/x-dsh-message-tree';

    let clientCtx = null;
    const busListeners = new Set();
    const pendingAdds = [];
    const pendingParses = [];
    let clipboard = null; // {sessionId, nodeId}
    const flashTimers = new Set();

    // One shared stylesheet for the whole bundle, injected once.
    function ensureStyle() {
      try {
        if (typeof document === 'undefined' || document.getElementById('dsh-message-tree-css')) return;
        const el = document.createElement('style');
        el.id = 'dsh-message-tree-css';
        el.textContent = MT_CSS;
        document.head.appendChild(el);
      } catch { /* buttons/panel still work unstyled */ }
    }

    function emit(type, payload) {
      for (const fn of [...busListeners]) {
        try { fn(type, payload); } catch { /* listener errors stay local */ }
      }
    }
    function queueAdd(item) { pendingAdds.push(item); emit('add', item); }
    function queueParse(item) { pendingParses.push(item); emit('parse', item); }
    function drain(queue, sessionId) {
      const mine = [];
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].sessionId === sessionId) mine.unshift(queue.splice(i, 1)[0]);
      }
      return mine;
    }

    // Optional service access that never throws: touching ctx.<key> or
    // ctx.remote.commands without an inject declaration throws in Cordis,
    // while ctx.get(key) returns undefined when the service is absent.
    function getService(key) {
      try {
        const value = typeof clientCtx?.get === 'function' ? clientCtx.get(key) : undefined;
        if (value !== undefined) return value;
      } catch { /* fall through */ }
      try { return clientCtx ? clientCtx[key] : undefined; } catch { return undefined; }
    }

    async function callOp(sessionId, args) {
      const payload = { sessionId, ...args };
      // Preferred channel: the package-private host builtin (ctx.get('host')).
      // The bare `host` global only exists in some loaders, so try both, and
      // fall back to the command channel if the host half has no handler.
      const hostSvc = getService('host');
      const hostCall = hostSvc && typeof hostSvc.call === 'function'
        ? hostSvc.call.bind(hostSvc)
        : (typeof host !== 'undefined' && host && typeof host.call === 'function' ? host.call.bind(host) : null);
      if (hostCall) {
        try {
          const result = await hostCall(HOST_CHANNEL, payload);
          if (result && typeof result === 'object' && 'error' in result) throw new Error(result.error);
          return result ?? {};
        } catch (error) {
          // No usable host handler in this runtime (the host half returns
          // op failures as {error} values instead of throwing, and wraps
          // mutations in transactions), so retry via the command channel.
          if (!hostFallbackWarned) {
            hostFallbackWarned = true;
            cwarn('host.call failed, falling back to the /message-tree command channel via a carrier session:', String(error?.message ?? error));
          }
        }
      }
      const commands = getService('remote.commands');
      if (!commands?.execute) throw new Error('消息树：远程命令通道不可用');
      // Command executions are recorded in the executing session's log.
      // Run routine ops through a carrier session (any other session) so
      // they don't litter the user's current transcript with records;
      // parseMessage stays in the target session because it reads the
      // message text from that session's agent context.
      const line = `/message-tree ${encodeURIComponent(JSON.stringify(payload))}`;
      let execSessionId = sessionId;
      if (args.op !== 'parseMessage') {
        const carrier = pickCarrierSession(sessionId);
        if (carrier) execSessionId = carrier;
      }
      const runCmd = (sid) => commands.execute(sid, line, []);
      let result;
      try {
        result = await runCmd(execSessionId);
      } catch (error) {
        if (execSessionId === sessionId) throw error;
        result = await runCmd(sessionId);
      }
      if (execSessionId !== sessionId && result && !result.ok) {
        result = await runCmd(sessionId);
      }
      if (!result?.ok) {
        throw new Error(result?.error?.message ?? result?.value?.result?.text ?? '消息树操作失败');
      }
      const text = result.value?.result?.text ?? '{}';
      try { return JSON.parse(text); } catch { return {}; }
    }

    let cachedCarrierId = null;
    function pickCarrierSession(excludeId) {
      try {
        const sessions = getService('sessions');
        const snapshot = sessions?.list?.getSnapshot?.();
        const ids = Object.keys(snapshot?.byId ?? {});
        if (cachedCarrierId && cachedCarrierId !== excludeId && ids.includes(cachedCarrierId)) return cachedCarrierId;
        const found = ids.find(id => id !== excludeId);
        if (found) { cachedCarrierId = found; return found; }
      } catch { /* no carrier available */ }
      return cachedCarrierId && cachedCarrierId !== excludeId ? cachedCarrierId : null;
    }

    function openPanel(sessionId) {
      // Opens the floating message-tree window (see FloatingPanel below).
      emit('open-panel', { sessionId });
    }

    function notifyChanged(sessionId) { emit('changed', { sessionId }); }

    // Lightweight client logging: shows in the browser console with a
    // [message-tree] prefix. Guarded so logging can never break the UI.
    function clog(...args) { try { console.log('[message-tree]', ...args); } catch { /* ignore */ } }
    function cwarn(...args) { try { console.warn('[message-tree]', ...args); } catch { /* ignore */ } }
    let hostFallbackWarned = false;

    // HTML5 drag-and-drop does not exist on touch screens and a draggable
    // row can fight touch scrolling, so only enable it for fine pointers.
    // Touch users reorder with the row's ↑/↓ buttons instead.
    function finePointer() {
      return typeof window === 'undefined' || !window.matchMedia || window.matchMedia('(pointer:fine)').matches;
    }

    /* ---------------- message row actions ---------------- */

    function MessageActions(props) {
      const { sessionId, messageId, role } = props;
      const wrapRef = useRef(null);
      const [busy, setBusy] = useState(false);
      const [notice, setNotice] = useState('');

      // Tag the host chat row so the tree panel can locate it exactly.
      useEffect(() => {
        const row = wrapRef.current?.closest?.('[data-chat-node-key]');
        if (!row || !messageId) return undefined;
        row.setAttribute('data-mt-message-id', String(messageId));
        row.setAttribute('data-mt-role', role);
        return () => {
          if (row.getAttribute('data-mt-message-id') === String(messageId)) {
            row.removeAttribute('data-mt-message-id');
            row.removeAttribute('data-mt-role');
          }
        };
      }, [messageId, role]);

      const addToTree = useCallback(async () => {
        setBusy(true); setNotice('');
        try {
          openPanel(sessionId);
          queueAdd({ sessionId, messageId, role });
        } finally { setBusy(false); }
      }, [sessionId, messageId, role]);

      const parse = useCallback(async () => {
        setBusy(true); setNotice('');
        try {
          const result = await callOp(sessionId, { op: 'parseMessage', messageId, mode: 'auto' });
          openPanel(sessionId);
          if (result?.exists) queueParse({ sessionId, messageId });
          else { notifyChanged(sessionId); setNotice('已解析到消息树'); }
        } catch (error) {
          setNotice(String(error?.message ?? error));
        } finally { setBusy(false); }
      }, [sessionId, messageId]);

      const onDragStart = (event) => {
        try {
          event.dataTransfer.setData(MIME, JSON.stringify({ kind: 'message', sessionId, messageId, role }));
          event.dataTransfer.setData('text/plain', String(messageId));
          event.dataTransfer.effectAllowed = 'copy';
        } catch { /* drag is a shortcut; buttons remain */ }
      };

      const btn = (label, title, onClick) => h('button', {
        type: 'button', className: 'mt-act-btn', title, disabled: busy, onClick,
      }, label);

      return h('span', {
        ref: wrapRef, className: 'mt-act-wrap', draggable: finePointer(), onDragStart,
        'data-mt-actions': role,
      },
        role === 'assistant'
          ? btn('加入消息树', '解析这条回复的层级结构，直接贴进消息树（也可把回复拖到消息树窗口里）', parse)
          : btn('加入消息树', '把这条消息作为一个节点加入消息树（也可拖到消息树窗口里）', addToTree),
        notice ? h('span', { className: 'mt-act-notice', role: 'status' }, notice) : null,
      );
    }

    function AssistantActions(props) { return MessageActions({ ...props, role: 'assistant' }); }
    function UserActions(props) { return MessageActions({ ...props, role: 'user' }); }

    /* ---------------- locate helpers ---------------- */

    function flash(el) {
      if (!el || typeof el.classList?.add !== 'function') return;
      el.classList.add('mt-flash');
      const timer = setTimeout(() => { el.classList.remove('mt-flash'); flashTimers.delete(timer); }, 2000);
      flashTimers.add(timer);
    }

    function normalizeForMatch(s) {
      return String(s ?? '')
        .replace(/\s+/g, ' ')
        .replace(/[*>`#]/g, '') // rendered markdown drops these markers
        .replace(/^[-•\d.)\s]+/, '')
        .trim();
    }

    function findTextElement(text, rootEl) {
      const snippet = normalizeForMatch(text).slice(0, 40);
      if (snippet.length < 2) return null;
      const scope = rootEl ?? document;
      const candidates = scope.querySelectorAll(
        '[data-chat-flow] h1, [data-chat-flow] h2, [data-chat-flow] h3, [data-chat-flow] h4, [data-chat-flow] h5, [data-chat-flow] h6, [data-chat-flow] li, [data-chat-flow] p',
      );
      const texts = [...candidates].map(el => normalizeForMatch(el.textContent));
      // Pass 1 (precise): candidate contains the snippet. Among matches pick
      // the shortest text — the most specific element, not a parent block.
      let best = null;
      let bestLen = Infinity;
      candidates.forEach((el, i) => {
        const t = texts[i];
        if (t && t.includes(snippet) && t.length < bestLen) { best = el; bestLen = t.length; }
      });
      if (best) return best;
      // Pass 2 (loose): candidate is a prefix of the snippet — only when the
      // candidate is long enough to be meaningful, so a 2-char heading like
      // “根因” can no longer false-match a longer section title.
      for (let i = 0; i < candidates.length; i += 1) {
        const t = texts[i];
        if (t.length >= 10 && snippet.startsWith(t.slice(0, 28))) return candidates[i];
      }
      return null;
    }

    function findLocateTarget(node) {
      let row = null;
      if (node.messageId) {
        const tagged = document.querySelectorAll(`[data-mt-message-id="${String(node.messageId).replace(/"/g, '')}"]`);
        row = tagged[0] ?? null;
      }
      // Most precise first: the exact text inside the tagged row, then a
      // document-wide text match (the tagged row can be a tool-call segment
      // of the same turn rather than the text segment), then the row itself.
      if (row && node.type === 'section') {
        const t = findTextElement(node.title, row);
        if (t) return t;
      }
      if (node.anchor) {
        const t = findTextElement(node.anchor);
        if (t) return t;
      }
      const byTitle = findTextElement(node.title);
      if (byTitle) return byTitle;
      return row;
    }

    function findChatScroller() {
      let el = document.querySelector('[data-chat-flow]');
      while (el && el !== document.body) {
        const cs = getComputedStyle(el);
        if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight) return el;
        el = el.parentElement;
      }
      return [...document.querySelectorAll('*')].find(e =>
        String(e.className || '').includes('scrollBody') && e.scrollHeight > e.clientHeight) ?? null;
    }

    const sleepMs = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    let locateToken = 0;

    async function locateNode(node, setNotice) {
      const token = ++locateToken;
      const startedAt = Date.now();
      const focus = (target) => {
        clog(`locate ok: ${node.type}「${node.title}」in ${Date.now() - startedAt}ms`);
        // scrollIntoView loses against the virtualized chat list's own
        // scroll management; compute the offset and set scrollTop directly.
        const scroller = findChatScroller();
        if (scroller) {
          const sr = scroller.getBoundingClientRect();
          const tr = target.getBoundingClientRect();
          const delta = (tr.top - sr.top) - ((scroller.clientHeight - Math.min(tr.height, 120)) / 2);
          scroller.scrollTop += delta;
        } else {
          target.scrollIntoView({ block: 'center' });
        }
        flash(target);
      };
      let target = findLocateTarget(node);
      if (target) { focus(target); return; }

      // The chat list is windowed: messages outside the rendered range are
      // not in the DOM at all. Step the scroller through the transcript to
      // force-render each range, re-checking after every step, until the
      // target's row (or text) mounts.
      const scroller = findChatScroller();
      if (!scroller) {
        setNotice('未在当前聊天视图中找到对应内容（可能不在已加载的轮次范围内）。');
        return;
      }
      const origTop = scroller.scrollTop;
      const pollFor = async (ms) => {
        const endAt = Date.now() + ms;
        while (Date.now() < endAt && !target) {
          await sleepMs(150);
          if (token !== locateToken) return;
          target = findLocateTarget(node);
        }
      };
      // Phase 1: jump to the top and keep triggering “load earlier” until
      // the transcript height stabilizes (older ranges mount on demand).
      let lastHeight = -1;
      for (let round = 0; round < 8 && !target; round += 1) {
        if (token !== locateToken) return;
        scroller.scrollTop = 0;
        await pollFor(900);
        if (target || token !== locateToken) break;
        const loadBtn = [...document.querySelectorAll('button')]
          .find(b => (b.textContent || '').trim() === '加载更早');
        if (loadBtn) loadBtn.click();
        await pollFor(1200);
        if (scroller.scrollHeight === lastHeight && !loadBtn) break;
        lastHeight = scroller.scrollHeight;
      }
      // Phase 2: sweep top-to-bottom in viewport steps; ranges mount as
      // they pass through the viewport.
      if (!target && token === locateToken) {
        const stepPx = Math.max(200, Math.round(scroller.clientHeight * 0.85));
        let pos = 0;
        while (pos <= scroller.scrollHeight && !target) {
          if (token !== locateToken) return;
          scroller.scrollTop = pos;
          await pollFor(700);
          pos += stepPx;
        }
      }
      if (target) {
        focus(target);
        return;
      }
      if (token === locateToken) {
        scroller.scrollTop = origTop;
        cwarn(`locate failed after ${Date.now() - startedAt}ms: ${node.type}「${node.title}」`);
        setNotice('未在当前聊天视图中找到对应内容（可能不在已加载的轮次范围内）。');
      }
    }

    /* ---------------- tree panel ---------------- */

    function Panel(props) {
      const sessionId = props.sessionId ?? props.session?.id ?? props.params?.sessionId ?? '';
      const [nodes, setNodes] = useState(null);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [selectedId, setSelectedId] = useState(null);
      const selectedRef = useRef(null);
      useEffect(() => { selectedRef.current = selectedId; }, [selectedId]);
      const [editingId, setEditingId] = useState(null);
      const [draft, setDraft] = useState('');
      const [query, setQuery] = useState('');
      const [parseDialog, setParseDialog] = useState(null);
      const [mermaid, setMermaid] = useState('');
      const [dropHint, setDropHint] = useState(null); // `${id}|${pos}`
      const [menuFor, setMenuFor] = useState(null); // {nodeId, x, y} node action menu

      const load = useCallback(async () => {
        if (!sessionId) { setNodes([]); return; }
        try {
          const result = await callOp(sessionId, { op: 'list' });
          setNodes(Array.isArray(result?.nodes) ? result.nodes : []);
          setError('');
        } catch (e) { setError(String(e?.message ?? e)); setNodes(nodesPrev => nodesPrev ?? []); }
      }, [sessionId]);

      const run = useCallback(async (args, after) => {
        setError(''); setNotice('');
        try {
          const result = await callOp(sessionId, args);
          if (after) await after(result);
          else await load();
          return result;
        } catch (e) { setError(String(e?.message ?? e)); return null; }
      }, [sessionId, load]);

      // Expand a node's ancestors (persisted), select it and scroll it into view.
      const revealNode = useCallback(async (nodeId) => {
        if (!nodeId || !sessionId) return;
        try {
          const fresh = await callOp(sessionId, { op: 'list' });
          const list = Array.isArray(fresh?.nodes) ? fresh.nodes : [];
          const byIdLocal = new Map(list.map(n => [n.id, n]));
          let cur = byIdLocal.get(nodeId);
          const seen = new Set();
          while (cur?.parentId && byIdLocal.has(cur.parentId) && !seen.has(cur.parentId)) {
            seen.add(cur.parentId);
            const parent = byIdLocal.get(cur.parentId);
            if (parent.collapsed) {
              // eslint-disable-next-line no-await-in-loop
              await callOp(sessionId, { op: 'setCollapsed', id: parent.id, collapsed: false }).catch(() => {});
            }
            cur = parent;
          }
        } catch { /* reveal is best-effort */ }
        await load();
        setSelectedId(nodeId);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            try {
              document.querySelector(`[data-mt-node-id="${String(nodeId).replace(/"/g, '')}"]`)
                ?.scrollIntoView({ block: 'nearest' });
            } catch { /* ignore */ }
          });
        }
      }, [sessionId, load]);

      // Drain queued asks + subscribe to cross-component events.
      useEffect(() => {
        if (!sessionId) return undefined;
        let cancelled = false;
        const processAdd = async (item) => {
          const parent = selectedRef.current;
          const parentNode = parent ? (nodesRef.current ?? []).find(n => n.id === parent) : null;
          const parentId = parentNode && parentNode.type !== 'message' ? parentNode.id : null;
          const result = await run({ op: 'addMessage', messageId: item.messageId, role: item.role, parentId });
          if (!cancelled && result?.node) {
            setNotice(`已加入消息树${parentNode ? `到「${parentNode.title}」` : '到根目录'}（原文不变）。`);
            await revealNode(result.node.id);
          }
        };
        const processParses = () => {
          const queued = drain(pendingParses, sessionId);
          if (queued.length) setParseDialog(queued[queued.length - 1]);
        };
        const onBus = (type, payload) => {
          if (type === 'changed' && payload?.sessionId === sessionId) void load();
          if (type === 'add' && payload?.sessionId === sessionId) {
            const idx = pendingAdds.indexOf(payload);
            if (idx >= 0) pendingAdds.splice(idx, 1);
            void processAdd(payload);
          }
          if (type === 'parse' && payload?.sessionId === sessionId) processParses();
        };
        busListeners.add(onBus);
        void load();
        const queuedAdds = drain(pendingAdds, sessionId);
        for (const item of queuedAdds) void processAdd(item);
        processParses();
        return () => { cancelled = true; busListeners.delete(onBus); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [sessionId]);

      const nodesRef = useRef([]);
      useEffect(() => { nodesRef.current = nodes ?? []; }, [nodes]);

      useEffect(() => () => { for (const t of flashTimers) clearTimeout(t); flashTimers.clear(); }, []);

      // The node action menu closes on outside pointer-down or Escape.
      useEffect(() => {
        if (!menuFor) return undefined;
        const onDown = (e) => {
          if (!e.target.closest?.('.mt-menu, [data-mt-menu-btn]')) setMenuFor(null);
        };
        const onKey = (e) => { if (e.key === 'Escape') setMenuFor(null); };
        window.addEventListener('pointerdown', onDown, true);
        window.addEventListener('keydown', onKey);
        return () => {
          window.removeEventListener('pointerdown', onDown, true);
          window.removeEventListener('keydown', onKey);
        };
      }, [menuFor]);

      // Escape dismisses the repeat-parse dialog.
      useEffect(() => {
        if (!parseDialog) return undefined;
        const onKey = (e) => { if (e.key === 'Escape') setParseDialog(null); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [parseDialog]);

      const clickTimerRef = useRef(null);
      const editCancelledRef = useRef(false);

      const byId = new Map((nodes ?? []).map(n => [n.id, n]));
      const childrenOf = (pid) => (nodes ?? []).filter(n => (n.parentId ?? null) === pid)
        .sort((a, b) => a.sortOrder - b.sortOrder);
      const roots = (() => {
        const list = childrenOf(null);
        const orphans = (nodes ?? []).filter(n => n.parentId && !byId.has(n.parentId));
        return [...list, ...orphans].sort((a, b) => a.sortOrder - b.sortOrder);
      })();
      const hasChildren = (n) => (nodes ?? []).some(c => c.parentId === n.id);
      const matchesQuery = (n) => {
        const q = query.trim().toLowerCase();
        if (!q) return true;
        return n.title.toLowerCase().includes(q);
      };
      const subtreeMatches = (n) => matchesQuery(n) || (nodes ?? []).some(c => c.parentId === n.id && subtreeMatches(c));
      const visibleRoots = query.trim() ? roots.filter(subtreeMatches) : roots;

      const toggleCollapse = async (node) => {
        setNodes(prev => (prev ?? []).map(n => n.id === node.id ? { ...n, collapsed: !n.collapsed } : n));
        const result = await run({ op: 'setCollapsed', id: node.id, collapsed: !node.collapsed }, async () => {});
        if (!result) await load(); // roll back the optimistic flip
      };

      const commitRename = (node) => {
        if (editCancelledRef.current) { editCancelledRef.current = false; setEditingId(null); return; }
        const title = draft.trim();
        setEditingId(null);
        if (!title) { setNotice('名称不能为空，已取消重命名。'); return; }
        if (title === node.title) return;
        void run({ op: 'rename', id: node.id, title });
      };

      const descendantCount = (nodeId) => {
        let count = 0;
        const queue = [nodeId];
        const all = nodesRef.current ?? [];
        while (queue.length) {
          const id = queue.pop();
          for (const child of all.filter(n => n.parentId === id)) { count++; queue.push(child.id); }
        }
        return count;
      };

      const removeNode = (node) => {
        const descendants = descendantCount(node.id);
        const scope = descendants > 0 ? `及其 ${descendants} 个子节点` : '';
        if (!window.confirm(`删除「${node.title}」${scope}？仅删除目录引用，原始聊天不受影响。`)) return;
        if (selectedRef.current === node.id) setSelectedId(null);
        void run({ op: 'delete', id: node.id });
      };

      const pasteAt = (parentId) => {
        if (!clipboard || clipboard.sessionId !== sessionId) { setNotice('剪贴板为空。'); return; }
        void run(
          { op: 'duplicate', id: clipboard.nodeId, parentId },
          async (result) => { if (result?.node) await revealNode(result.node.id); },
        );
      };

      const copyWholeTree = async () => {
        const currentRoots = roots;
        if (!currentRoots.length) { setNotice('消息树为空。'); return; }
        let ok = 0;
        for (const root of currentRoots) {
          // eslint-disable-next-line no-await-in-loop
          const result = await run({ op: 'duplicate', id: root.id, parentId: null }, async () => {});
          if (result) ok++;
        }
        await load();
        setNotice(ok === currentRoots.length
          ? '已复制整棵树（原树不受影响）。'
          : `复制完成 ${ok}/${currentRoots.length} 棵根节点，失败的已在上方报错。`);
      };

      const setAllCollapsed = async (collapsed) => {
        setError('');
        let failed = 0;
        for (const n of nodes ?? []) {
          if (hasChildren(n) || n.type === 'folder' || n.type === 'section') {
            // eslint-disable-next-line no-await-in-loop
            await callOp(sessionId, { op: 'setCollapsed', id: n.id, collapsed }).catch(() => { failed++; });
          }
        }
        await load();
        if (failed) setNotice(`${failed} 个节点折叠状态保存失败，已按服务器状态刷新。`);
      };

      const exportMermaid = async () => {
        const result = await run({ op: 'exportMermaid' }, async () => {});
        if (result?.mermaid) {
          setMermaid(result.mermaid);
          try { await navigator.clipboard.writeText(result.mermaid); setNotice('Mermaid 已复制到剪贴板。'); } catch { setNotice('Mermaid 已生成，见下方文本。'); }
        }
      };

      const resolveParse = (mode) => {
        const messageId = parseDialog?.messageId;
        setParseDialog(null);
        if (!messageId || mode === 'cancel') return;
        void run({ op: 'parseMessage', messageId, mode });
      };

      const dropPosition = (event, node) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const ratio = (event.clientY - rect.top) / Math.max(1, rect.height);
        if (ratio < 0.3) return 'before';
        if (ratio > 0.7) return 'after';
        return node.type !== 'message' ? 'inside' : (ratio < 0.5 ? 'before' : 'after');
      };

      const onRowDragOver = (event, node) => {
        if (!event.dataTransfer?.types?.includes(MIME) && !event.dataTransfer?.types?.includes('text/plain')) return;
        const types = event.dataTransfer.types;
        if (![...types].includes(MIME)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDropHint(`${node.id}|${dropPosition(event, node)}`);
      };

      const onRowDrop = async (event, node) => {
        event.preventDefault();
        event.stopPropagation();
        setDropHint(null);
        const raw = event.dataTransfer.getData(MIME);
        if (!raw) return;
        let payload;
        try { payload = JSON.parse(raw); } catch { return; }
        const pos = dropPosition(event, node);
        const parentId = pos === 'inside' ? node.id : (node.parentId ?? null);
        const beforeId = pos === 'before' ? node.id : null;
        const afterId = pos === 'after' ? node.id : null;
        if (payload.kind === 'message') {
          if (payload.role === 'assistant') {
            const parsed = await run(
              { op: 'parseMessage', messageId: payload.messageId, mode: 'auto', parentId },
              async () => {},
            );
            if (parsed?.exists) {
              setParseDialog({ sessionId, messageId: payload.messageId });
              return;
            }
            if (parsed?.rootId && (beforeId || afterId)) {
              await run({ op: 'move', id: parsed.rootId, parentId, beforeId, afterId });
            }
            return;
          }
          const result = await run({ op: 'addMessage', messageId: payload.messageId, role: payload.role, parentId }, async () => {});
          const createdId = result?.node?.id;
          if (createdId && (beforeId || afterId)) {
            await run({ op: 'move', id: createdId, parentId, beforeId, afterId });
          }
          return;
        }
        if (payload.kind === 'node' && payload.sessionId === sessionId) {
          await run({ op: 'move', id: payload.id, parentId, beforeId, afterId, toEnd: pos === 'inside' });
        }
      };

      const onPanelDrop = async (event) => {
        const raw = event.dataTransfer?.getData(MIME);
        if (!raw) return;
        event.preventDefault();
        let payload; try { payload = JSON.parse(raw); } catch { return; }
        if (payload.kind === 'message') {
          if (payload.role === 'assistant') {
            const parsed = await run(
              { op: 'parseMessage', messageId: payload.messageId, mode: 'auto', parentId: null },
              async () => {},
            );
            if (parsed?.exists) setParseDialog({ sessionId, messageId: payload.messageId });
          } else {
            await run({ op: 'addMessage', messageId: payload.messageId, role: payload.role, parentId: null });
          }
        }
        else if (payload.kind === 'node' && payload.sessionId === sessionId) await run({ op: 'move', id: payload.id, parentId: null, toEnd: true });
      };

      const createChild = async (parent) => {
        const result = await run(
          { op: 'createFolder', parentId: parent.id, title: '新目录' },
          async () => {},
        );
        if (result?.node) {
          await revealNode(result.node.id);
          setEditingId(result.node.id);
          setDraft(result.node.title);
        }
      };

      // One quiet "⋯" per row; everything else lives in the menu so the tree
      // reads like a markdown outline instead of a button strip.
      const rowButtons = (node) => h('span', { className: 'mt-row-actions' },
        h('button', {
          type: 'button', className: 'mt-row-btn', 'data-mt-menu-btn': '',
          title: '更多操作', 'aria-label': '更多操作',
          onClick: (e) => {
            e.stopPropagation();
            setSelectedId(node.id);
            const rect = e.currentTarget.getBoundingClientRect();
            const mw = 176;
            const x = Math.min(Math.max(8, rect.right - mw), Math.max(8, window.innerWidth - mw - 8));
            const estH = 270;
            const y = rect.bottom + 4 + estH > window.innerHeight
              ? Math.max(8, rect.top - estH)
              : rect.bottom + 4;
            setMenuFor({ nodeId: node.id, x, y });
          },
        }, '⋯'),
      );

      const renderMenu = () => {
        if (!menuFor) return null;
        const node = (nodes ?? []).find(n => n.id === menuFor.nodeId);
        if (!node) return null;
        const siblings = (nodes ?? []).filter(n => (n.parentId ?? null) === (node.parentId ?? null))
          .sort((a, b) => a.sortOrder - b.sortOrder);
        const sibIndex = siblings.findIndex(n => n.id === node.id);
        const moveSibling = (dir) => {
          const target = siblings[sibIndex + dir];
          if (!target) return;
          void run({
            op: 'move', id: node.id, parentId: node.parentId ?? null,
            ...(dir < 0 ? { beforeId: target.id } : { afterId: target.id }),
          });
        };
        const canPaste = clipboard && clipboard.sessionId === sessionId && node.type !== 'message';
        const items = [];
        const item = (label, fn, danger) => items.push({ label, fn, danger: !!danger });
        if (node.type !== 'message') item('＋ 新建子目录', () => void createChild(node));
        if (canPaste) item('粘贴到这里', () => pasteAt(node.id));
        if (node.type === 'message' && node.messageId) item('解析成大纲…', () => void (async () => {
          const result = await run(
            { op: 'parseMessage', messageId: node.messageId, mode: 'auto' },
            async () => {},
          );
          if (result?.exists) setParseDialog({ sessionId, messageId: node.messageId });
        })());
        if (sibIndex > 0) item('↑ 上移', () => moveSibling(-1));
        if (sibIndex >= 0 && sibIndex < siblings.length - 1) item('↓ 下移', () => moveSibling(1));
        item('✎ 重命名', () => { setEditingId(node.id); setDraft(node.title); });
        item('⧉ 复制到剪贴板', () => {
          clipboard = { sessionId, nodeId: node.id };
          setNotice(`已复制「${node.title}」到剪贴板，点目录行的 ⋯ →「粘贴到这里」或工具栏粘贴到根。`);
        });
        item('⎘ 复制一份子树', () => void run(
          { op: 'duplicate', id: node.id },
          async (result) => { if (result?.node) await revealNode(result.node.id); },
        ));
        item('✕ 删除', () => removeNode(node), true);
        return h('div', {
          className: 'mt-menu', role: 'menu',
          style: { left: `${menuFor.x}px`, top: `${menuFor.y}px` },
        },
          items.map((it, i) => h('button', {
            key: i, type: 'button', role: 'menuitem',
            className: `mt-menu-item${it.danger ? ' mt-menu-danger' : ''}`,
            onClick: (e) => { e.stopPropagation(); setMenuFor(null); it.fn(); },
          }, it.label)),
        );
      };

      const renderNode = (node, depth) => {
        if (query.trim() && !subtreeMatches(node)) return null;
        const kids = childrenOf(node.id).filter(c => !query.trim() || subtreeMatches(c));
        const expanded = query.trim() ? true : !node.collapsed;
        const hint = dropHint;
        const rowClass = [
          'mt-row',
          selectedId === node.id ? 'mt-row-selected' : '',
          hint === `${node.id}|before` ? 'mt-drop-before' : '',
          hint === `${node.id}|after` ? 'mt-drop-after' : '',
          hint === `${node.id}|inside` ? 'mt-drop-inside' : '',
        ].filter(Boolean).join(' ');
        // Rendered-markdown look instead of literal markers: sections are
        // styled as headings by depth, folders get a list bullet, messages
        // read as blockquotes of the original reply.
        const marker = node.type === 'folder' ? '•' : '';
        const titleStyle = node.type === 'section'
          ? { fontSize: `${15 - Math.min(depth, 4)}px`, fontWeight: depth < 2 ? 700 : 600 }
          : undefined;
        const titleClass = node.type === 'folder'
          ? 'mt-title mt-title-strong'
          : node.type === 'message' ? 'mt-title mt-quote-title' : 'mt-title';
        const hasKids = childrenOf(node.id).length > 0;
        const activate = () => {
          setSelectedId(node.id);
          if (node.type === 'folder') void toggleCollapse(node);
          else void locateNode(node, setNotice);
        };
        return h(React.Fragment, { key: node.id },
          h('div', {
            className: rowClass,
            'data-mt-node-id': node.id,
            tabIndex: 0,
            role: 'treeitem',
            'aria-expanded': hasKids ? expanded : undefined,
            draggable: editingId !== node.id && finePointer(),
            onDragStart: (e) => {
              try {
                e.dataTransfer.setData(MIME, JSON.stringify({ kind: 'node', sessionId, id: node.id }));
                e.dataTransfer.effectAllowed = 'move';
              } catch { /* ignore */ }
            },
            onDragEnd: () => setDropHint(null),
            onDragOver: (e) => onRowDragOver(e, node),
            onDragLeave: () => setDropHint(prev => (prev && prev.startsWith(`${node.id}|`) ? null : prev)),
            onDrop: (e) => void onRowDrop(e, node),
            onClick: () => {
              // Delay so a double-click (rename) does not first locate/toggle.
              if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
              clickTimerRef.current = setTimeout(activate, 240);
            },
            onDoubleClick: (e) => {
              e.stopPropagation();
              if (clickTimerRef.current) { clearTimeout(clickTimerRef.current); clickTimerRef.current = null; }
              setEditingId(node.id); setDraft(node.title);
            },
            onKeyDown: (e) => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); }
            },
            title: node.type === 'folder' ? node.title : `定位到原始消息：${node.title}`,
          },
            hasKids
              ? h('button', {
                type: 'button', className: 'mt-expander',
                'aria-label': expanded ? '折叠' : '展开',
                onClick: (e) => { e.stopPropagation(); setSelectedId(node.id); void toggleCollapse(node); },
              }, expanded ? '▾' : '▸')
              : h('span', { className: 'mt-expander' }),
            marker ? h('span', { className: 'mt-marker', 'aria-hidden': true }, marker) : null,
            editingId === node.id
              ? h('input', {
                className: 'mt-rename',
                value: draft, autoFocus: true,
                onClick: (e) => e.stopPropagation(),
                onChange: (e) => setDraft(e.target.value),
                onBlur: () => commitRename(node),
                onKeyDown: (e) => {
                  if (e.key === 'Enter') commitRename(node);
                  if (e.key === 'Escape') { editCancelledRef.current = true; setEditingId(null); }
                },
              })
              : h('span', { className: titleClass, style: titleStyle }, node.title),
            rowButtons(node),
          ),
          expanded && kids.length
            ? h('div', { className: 'mt-kids', key: `${node.id}-kids` }, kids.map(c => renderNode(c, depth + 1)))
            : null,
        );
      };

      const toolBtn = (label, title, fn) => h('button', {
        type: 'button', className: 'mt-tool-btn', title, onClick: () => fn(),
      }, label);

      return h('div', {
        className: 'mt-panel',
        onDragOver: (e) => { if ([...(e.dataTransfer?.types ?? [])].includes(MIME)) e.preventDefault(); },
        onDragLeave: (e) => { if (e.currentTarget === e.target) setDropHint(null); },
        onDrop: (e) => void onPanelDrop(e),
      },
        h('div', { className: 'mt-toolbar' },
          toolBtn('＋ 根目录', '新建根目录', () => void (async () => {
            const result = await run({ op: 'createFolder', parentId: null, title: '新目录' }, async () => {});
            if (result?.node) { await revealNode(result.node.id); setEditingId(result.node.id); setDraft(result.node.title); }
          })()),
          toolBtn('粘贴到根', '粘贴剪贴板节点到根', () => pasteAt(null)),
          toolBtn('展开全部', '展开全部节点', () => void setAllCollapsed(false)),
          toolBtn('折叠全部', '折叠全部节点', () => void setAllCollapsed(true)),
          toolBtn('复制整棵树', '复制全部根节点子树', () => void copyWholeTree()),
          toolBtn('导出 Mermaid', '导出为 Mermaid mindmap 文本并复制', () => void exportMermaid()),
          toolBtn('清空', '清空当前会话的全部节点', () => void (async () => {
            if (!nodes.length) { setNotice('消息树已是空的。'); return; }
            if (!window.confirm(`将清空当前会话的全部 ${nodes.length} 个节点，无法恢复（只删目录引用，不影响聊天原文）。确定？`)) return;
            await run({ op: 'clearTree' }, async () => {});
            setQuery(''); setEditingId(null);
          })()),
        ),
        h('input', {
          className: 'mt-search', placeholder: '搜索目录与节点…', value: query,
          onChange: (e) => setQuery(e.target.value), 'aria-label': '搜索消息树',
        }),
        error ? h('div', { className: 'mt-error', role: 'alert' },
          error,
          (nodes?.length ?? 0) === 0 ? h('button', {
            type: 'button', className: 'mt-tool-btn', style: { marginLeft: 8 },
            onClick: () => void load(),
          }, '重试') : null,
        ) : null,
        notice ? h('div', { className: 'mt-notice', role: 'status' }, notice) : null,
        h('div', { className: 'mt-tree', role: 'tree' },
          nodes === null
            ? h('div', { className: 'mt-empty' }, '加载中…')
            : !sessionId
              ? h('div', { className: 'mt-empty' }, '暂无会话上下文。')
              : visibleRoots.length === 0 && (nodes?.length ?? 0) > 0
                ? h('div', { className: 'mt-empty' },
                  `没有匹配「${query.trim()}」的节点。`,
                  h('button', {
                    type: 'button', className: 'mt-tool-btn', style: { marginLeft: 8 },
                    onClick: () => setQuery(''),
                  }, '清除搜索'))
                : visibleRoots.length === 0
                  ? h('div', { className: 'mt-empty' },
                    error ? '加载失败，点上方「重试」。' : '还没有节点。把消息拖进来，或点消息旁的「加入消息树」。')
                  : visibleRoots.map(r => renderNode(r, 0)),
        ),
        mermaid ? h('pre', { className: 'mt-mermaid' }, mermaid) : null,
        renderMenu(),
        parseDialog ? h('div', { className: 'mt-modal-wrap', role: 'dialog', 'aria-label': '重复解析' },
          h('div', { className: 'mt-modal' },
            h('div', { className: 'mt-modal-title' }, '该回复已解析过'),
            h('p', { className: 'mt-modal-text' }, '请选择如何处理；更新会保留解析根节点的位置与标题，仅重建其子结构，在根下手动调整过的节点会被替换。'),
            h('div', { className: 'mt-modal-actions' },
              h('button', { type: 'button', className: 'mt-tool-btn', autoFocus: true, onClick: () => resolveParse('update') }, '更新结构'),
              h('button', { type: 'button', className: 'mt-tool-btn', onClick: () => resolveParse('append') }, '新增一份解析'),
              h('button', { type: 'button', className: 'mt-tool-btn', onClick: () => resolveParse('cancel') }, '取消'),
            ),
          ),
        ) : null,
      );
    }

    /* ---------------- floating window shell ----------------
       The tree floats at the right side of the conversation: drag the
       header to move it, drag the bottom-right corner to resize, minimize
       to just the header bar, or close it back to the trigger pill.
       Geometry persists in localStorage. */

    const FLOAT_KEY = 'dsh-message-tree-float-v1';

    // DSH's native session panel (the aside holding the “环境” section).
    // The message tree must not overlap it by default: placement follows
    // its bottom edge until the user drags the window themselves.
    function findSessionPanel() {
      try {
        let aside = document.querySelector('aside[aria-label="会话面板"]');
        if (!aside) {
          for (const candidate of document.querySelectorAll('aside')) {
            if (candidate.textContent?.slice(0, 200).includes('环境')) { aside = candidate; break; }
          }
        }
        if (!aside) return null;
        const rect = aside.getBoundingClientRect();
        return rect.width && rect.height ? aside : null;
      } catch { return null; }
    }

    function sessionPanelBottom() {
      const aside = findSessionPanel();
      return aside ? Math.round(aside.getBoundingClientRect().bottom) : null;
    }

    function defaultBox() {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
      const w = Math.min(360, Math.max(280, vw - 32));
      const hgt = Math.min(560, Math.max(240, vh - 160));
      const panelBottom = typeof window !== 'undefined' ? sessionPanelBottom() : null;
      const yRaw = panelBottom !== null ? panelBottom + 8 : 84;
      const y = Math.min(yRaw, Math.max(8, vh - 48));
      return { x: Math.max(8, vw - w - 16), y, w, h: hgt };
    }

    function loadBox() {
      try {
        const raw = localStorage.getItem(FLOAT_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && [parsed.x, parsed.y, parsed.w, parsed.h].every(v => Number.isFinite(v))) {
            const w = Math.min(Math.max(260, parsed.w), Math.max(260, window.innerWidth - 16));
            const h = Math.min(Math.max(180, parsed.h), Math.max(180, window.innerHeight - 16));
            return {
              x: Math.min(Math.max(0, parsed.x), Math.max(0, window.innerWidth - w - 4)),
              y: Math.min(Math.max(0, parsed.y), Math.max(0, Math.min(window.innerHeight - 48, window.innerHeight - h - 4))),
              w,
              h,
            };
          }
        }
      } catch { /* fall through to the default box */ }
      return defaultBox();
    }

    function persistBox(box) {
      try { localStorage.setItem(FLOAT_KEY, JSON.stringify(box)); } catch { /* private mode etc. */ }
    }

    function FloatingPanel(props) {
      const sessionId = props.sessionId ?? props.session?.id ?? '';
      // The docked composer's ancestors trap `position: fixed` (will-change),
      // so the host slot contract requires fixed overlays to portal to the
      // document body via this standard prop.
      const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null;
      const [open, setOpen] = useState(false);
      const [minimized, setMinimized] = useState(false);
      const [box, setBox] = useState(loadBox);
      const boxRef = useRef(box);
      useEffect(() => { boxRef.current = box; }, [box]);
      const minimizedRef = useRef(minimized);
      useEffect(() => { minimizedRef.current = minimized; }, [minimized]);
      const [panelBottom, setPanelBottom] = useState(() => sessionPanelBottom());

      useEffect(() => {
        const onBus = (type, payload) => {
          if (type === 'open-panel' && (!payload?.sessionId || payload.sessionId === sessionId)) {
            setOpen(true);
            setMinimized(false);
          }
        };
        busListeners.add(onBus);
        return () => busListeners.delete(onBus);
      }, [sessionId]);

      const startDrag = (mode) => (event) => {
        if (mode === 'move' && event.target.closest?.('button')) return;
        event.preventDefault();
        const startX = event.clientX;
        const startY = event.clientY;
        const orig = { ...boxRef.current };
        let lastBox = orig;
        const onMove = (ev) => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          lastBox = mode === 'move'
            ? {
              ...orig,
              x: Math.min(Math.max(0, orig.x + ev.clientX - startX), Math.max(0, vw - orig.w - 4)),
              y: Math.min(Math.max(0, orig.y + ev.clientY - startY), Math.max(0, vh - 48)),
            }
            : {
              ...orig,
              w: Math.min(Math.max(260, orig.w + ev.clientX - startX), Math.max(260, vw - 16)),
              h: Math.min(Math.max(180, orig.h + ev.clientY - startY), Math.max(180, vh - 16)),
            };
          setBox(lastBox);
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          // Persist the last computed geometry, not boxRef: a fast flick can
          // end before React has re-rendered the final move into the ref.
          // Dropping the window onto the session panel reflows it below.
          const adjusted = avoidPanelBox(lastBox);
          setBox(adjusted);
          persistBox(adjusted);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      };

      // Grid-style avoidance of the native session panel (the aside holding
      // “环境”): it occupies layout space, so whenever the floating window
      // would overlap it — the panel grows, the viewport resizes, a drag
      // ends there — the window reflows below the panel. Any placement
      // that does not overlap the panel is left untouched.
      function avoidPanelBox(box) {
        const aside = findSessionPanel();
        if (!aside) return box;
        const r = aside.getBoundingClientRect();
        if (!r.width || !r.height) return box;
        const effH = minimizedRef.current ? 41 : box.h;
        const overlaps = box.x < r.right && box.x + box.w > r.left
          && box.y < r.bottom && box.y + effH > r.top;
        if (!overlaps) return box;
        const vh = window.innerHeight;
        const maxY = Math.max(0, Math.min(vh - 48, vh - box.h - 4));
        const y = Math.min(Math.max(box.y, Math.round(r.bottom) + 8), maxY);
        return y === box.y ? box : { ...box, y };
      }

      // Keep the window inside the viewport when the device rotates or the
      // mobile browser chrome shows/hides (innerHeight changes), and keep
      // reflowing it below the session panel as that panel changes size.
      useEffect(() => {
        const clampViewport = (prev) => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const w = Math.min(Math.max(260, prev.w), Math.max(260, vw - 16));
          const h = Math.min(Math.max(180, prev.h), Math.max(180, vh - 16));
          // Keep the whole window (not just its top edge) on screen: after
          // rotating to landscape the height shrinks, so y must move up too.
          const maxY = Math.max(0, Math.min(vh - 48, vh - h - 4));
          return {
            x: Math.min(Math.max(0, prev.x), Math.max(0, vw - w - 4)),
            y: Math.min(Math.max(0, prev.y), maxY),
            w,
            h,
          };
        };
        const climb = (prev) => {
          const c = clampViewport(prev);
          return avoidPanelBox(c);
        };
        const clamp = () => setBox(prev => climb(prev));
        clamp();

        let observer = null;
        let retryTimer = null;
        let tries = 0;
        const watch = () => {
          const aside = findSessionPanel();
          if (!aside) {
            if (tries < 20) { tries += 1; retryTimer = setTimeout(watch, 300); }
            return;
          }
          const sync = () => {
            const r = aside.getBoundingClientRect();
            if (!r.width || !r.height) return;
            setPanelBottom(Math.round(r.bottom));
            const adjusted = avoidPanelBox(boxRef.current);
            if (adjusted !== boxRef.current) {
              setBox(adjusted);
              persistBox(adjusted);
            }
          };
          sync();
          if (typeof ResizeObserver === 'function') {
            observer = new ResizeObserver(sync);
            observer.observe(aside);
          }
        };
        watch();

        window.addEventListener('resize', clamp);
        return () => {
          window.removeEventListener('resize', clamp);
          if (observer) observer.disconnect();
          if (retryTimer) clearTimeout(retryTimer);
        };
      }, []);

      if (!sessionId) return null;

      const wrapPortal = (content) => (Portal ? h(Portal, null, content) : content);

      if (!open) {
        const panelBottomNow = panelBottom ?? sessionPanelBottom();
        const vhNow = typeof window !== 'undefined' ? window.innerHeight : 800;
        const pillTop = Math.min(panelBottomNow !== null ? panelBottomNow + 8 : 96, Math.max(8, vhNow - 56));
        return wrapPortal(h('button', {
          type: 'button', className: 'mt-float-pill', title: '打开消息树（悬浮窗）',
          style: { top: `${pillTop}px` },
          onClick: () => { setOpen(true); setMinimized(false); },
        }, '🌲 消息树'));
      }

      const headBtn = (label, title, fn) => h('button', {
        type: 'button', className: 'mt-float-btn', title, 'aria-label': title,
        onPointerDown: (e) => e.stopPropagation(),
        onClick: (e) => { e.stopPropagation(); fn(); },
      }, label);

      return wrapPortal(h('div', {
        className: 'mt-float',
        style: {
          left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`,
          ...(minimized ? {} : { height: `${box.h}px` }),
        },
        role: 'dialog', 'aria-label': '消息树（悬浮窗）',
      },
        h('div', {
          className: 'mt-float-head', onPointerDown: startDrag('move'),
          title: '拖动移动',
        },
          h('span', { className: 'mt-float-title' }, '🌲 消息树'),
          h('span', { className: 'mt-float-sub' }, '本会话 · 原消息不变'),
          h('span', { className: 'mt-float-head-actions' },
            minimized
              ? headBtn('展开', '展开消息树', () => setMinimized(false))
              : headBtn('—', '缩小到仅标题栏', () => setMinimized(true)),
            headBtn('×', '关闭（点右侧「消息树」入口可再打开）', () => setOpen(false)),
          ),
        ),
        minimized ? null : h('div', { className: 'mt-float-body' }, h(Panel, { sessionId })),
        minimized ? null : h('div', {
          className: 'mt-float-resize', onPointerDown: startDrag('resize'), title: '拖动缩放',
        }),
      ));
    }

    const MT_CSS = `
.mt-panel{display:flex;flex-direction:column;gap:8px;padding:10px;height:100%;overflow:hidden;color:var(--dsw-alias-label-primary);font-size:13px}
.mt-head{display:flex;align-items:baseline;gap:8px}
.mt-head-title{font-size:14px;font-weight:600}
.mt-head-sub{color:var(--dsw-alias-label-secondary);font-size:12px}
.mt-toolbar{display:flex;flex-wrap:wrap;gap:6px}
.mt-tool-btn{border:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;border-radius:6px;padding:3px 8px;font-size:12px;cursor:pointer}
.mt-tool-btn:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
.mt-search{border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:transparent;color:inherit;padding:5px 8px;font-size:13px}
.mt-error{color:var(--dsw-alias-state-error-primary);font-size:12px}
.mt-notice{color:var(--dsw-alias-label-secondary);font-size:12px}
.mt-tree{overflow:auto;min-height:0;flex:1}
.mt-empty{color:var(--dsw-alias-label-secondary);line-height:1.6;padding:8px 2px}
.mt-row{display:flex;align-items:center;gap:4px;padding:3px 6px;border-radius:6px;cursor:pointer;min-height:26px}
.mt-row:hover{background:color-mix(in srgb,currentColor 7%,transparent)}
.mt-row:focus-visible{outline:2px solid var(--dsw-alias-state-warn-primary);outline-offset:-2px}
.mt-row-selected{background:color-mix(in srgb,currentColor 12%,transparent)}
.mt-drop-before{box-shadow:inset 0 2px 0 var(--dsw-alias-state-warn-primary)}
.mt-drop-after{box-shadow:inset 0 -2px 0 var(--dsw-alias-state-warn-primary)}
.mt-drop-inside{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 18%,transparent)}
.mt-expander{width:24px;height:24px;flex:none;border:0;background:transparent;color:inherit;cursor:pointer;font-size:11px;padding:0}
.mt-icon{flex:none;font-size:12px;width:16px;text-align:center}
.mt-title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mt-row-actions{display:inline-flex;gap:2px;flex:none;opacity:0;pointer-events:none}
.mt-row:hover .mt-row-actions,.mt-row:focus-within .mt-row-actions{opacity:1;pointer-events:auto}
.mt-row-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;padding:2px 4px;border-radius:4px}
.mt-row-btn:hover{color:inherit;background:color-mix(in srgb,currentColor 10%,transparent)}
.mt-rename{flex:1;min-width:0;border:1px solid var(--dsw-alias-border-l1);border-radius:4px;background:transparent;color:inherit;font-size:13px;padding:2px 6px}
.mt-mermaid{white-space:pre-wrap;font-size:11px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:8px;max-height:180px;overflow:auto}
.mt-modal-wrap{position:fixed;inset:0;background:rgba(0,0,0,.38);display:flex;align-items:center;justify-content:center;z-index:9999}
.mt-modal{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:16px;max-width:380px;display:flex;flex-direction:column;gap:10px;color:var(--dsw-alias-label-primary)}
.mt-modal-title{font-weight:600;font-size:14px}
.mt-modal-text{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6}
.mt-modal-actions{display:flex;gap:8px;justify-content:flex-end}
.mt-act-wrap{display:inline-flex;align-items:center;gap:2px;cursor:grab}
.mt-act-wrap:active{cursor:grabbing}
.mt-act-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;padding:3px 6px;border-radius:6px}
.mt-act-btn:hover{color:inherit;background:color-mix(in srgb,currentColor 10%,transparent)}
.mt-act-btn:disabled{opacity:.5;cursor:default}
.mt-act-notice{color:var(--dsw-alias-label-secondary);font-size:12px}
.mt-flash{outline:2px solid var(--dsw-alias-state-warn-primary)!important;outline-offset:2px;border-radius:6px}
.mt-kids{margin-left:11px;border-left:1px solid var(--dsw-alias-border-l1);padding-left:8px}
.mt-marker{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-secondary);flex:none;min-width:14px}
.mt-title-strong{font-weight:600}
.mt-quote-title{border-left:3px solid var(--dsw-alias-border-l1);padding-left:8px;color:var(--dsw-alias-label-secondary)}
.mt-menu{position:fixed;z-index:9995;min-width:176px;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;box-shadow:0 8px 28px rgba(0,0,0,.25);padding:4px}
.mt-menu-item{border:0;background:transparent;color:inherit;text-align:left;font-size:13px;padding:6px 10px;border-radius:6px;cursor:pointer;white-space:nowrap}
.mt-menu-item:hover{background:color-mix(in srgb,currentColor 9%,transparent)}
.mt-menu-danger{color:var(--dsw-alias-state-error-primary)}
.mt-float{position:fixed;z-index:9990;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;box-shadow:0 10px 36px rgba(0,0,0,.28);overflow:hidden;color:var(--dsw-alias-label-primary)}
.mt-float-head{display:flex;align-items:center;gap:8px;padding:7px 10px;cursor:grab;touch-action:none;user-select:none;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}
.mt-float-head:active{cursor:grabbing}
.mt-float-title{font-size:13px;font-weight:600}
.mt-float-sub{color:var(--dsw-alias-label-secondary);font-size:12px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mt-float-head-actions{display:inline-flex;gap:4px;flex:none}
.mt-float-btn{border:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;border-radius:6px;min-width:26px;height:24px;padding:0 6px;font-size:12px;cursor:pointer;line-height:1}
.mt-float-btn:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
.mt-float-body{flex:1;min-height:0;display:flex;flex-direction:column}
.mt-float-body .mt-panel{flex:1}
.mt-float-resize{position:absolute;right:0;bottom:0;width:20px;height:20px;cursor:nwse-resize;touch-action:none}
.mt-float-resize::after{content:'';position:absolute;right:4px;bottom:4px;width:8px;height:8px;border-right:2px solid var(--dsw-alias-label-secondary);border-bottom:2px solid var(--dsw-alias-label-secondary);opacity:.6}
.mt-float-pill{position:fixed;right:12px;top:96px;z-index:9990;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border-radius:999px;padding:6px 12px;font-size:13px;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.2)}
.mt-float-pill:hover{background:color-mix(in srgb,currentColor 8%,var(--dsw-alias-bg-base))}
@media (pointer:coarse){
.mt-act-btn{padding:8px 10px}
.mt-row-btn{padding:6px 8px}
.mt-tool-btn{padding:6px 10px}
.mt-float-btn{height:32px;min-width:32px}
.mt-expander{width:32px;height:32px}
.mt-row{min-height:34px}
.mt-row-actions{opacity:.7;pointer-events:auto}
.mt-menu-item{padding:10px}
}
`;

    return {
      inject: ['slots', 'remote', 'remote.commands'],
      apply(ctx) {
        clientCtx = ctx;
        try {
          const hasHostBuiltin = (typeof host !== 'undefined' && host && typeof host.call === 'function')
            || (() => { try { const v = ctx.get('host'); return !!(v && typeof v.call === 'function'); } catch { return false; } })();
          clog(hasHostBuiltin ? 'host builtin available' : 'host builtin unavailable in this runtime; ops will use the slash-command channel via a carrier session');
        } catch { /* logging only */ }
        ensureStyle();
        ctx.effect(() => ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions', id: 'message-tree', order: 60,
        }, AssistantActions)), 'message-tree: assistant actions');
        ctx.effect(() => ctx.slots.inject('conversation.chat.user-actions', () => ctx.slots.register({
          name: 'conversation.chat.user-actions', id: 'message-tree', order: 60,
        }, UserActions)), 'message-tree: user actions');
        ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'message-tree-float', order: 90,
        }, FloatingPanel)), 'message-tree: floating panel');
      },
    };
  },
});
