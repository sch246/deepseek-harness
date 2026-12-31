window.__ModuleLoader__.load({
  id: '@local/dsh-kernel-console',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef, useCallback } = React

    const PANEL_ID = 'dsh-kernel-console'
    const STYLE_ATTR = 'data-dsh-kernel-console-styles'
    const UI_TOKEN_HEADER = 'x-dsh-kernel-console-ui-token'

    const ROW_H = 28
    const ROW_GAP = 2
    const ROW_STEP = ROW_H + ROW_GAP
    const COL_W = 208
    const COL_GAP = 36
    const COL_HEAD_H = 26
    const MAX_COL_ROWS = 23
    const MIN_SCALE = 0.42
    const MAX_SCALE = 1.9

    const EDGE_LAYER_ZH = {
      'hard-service': '硬服务依赖',
      'soft-conditional': '条件软依赖',
      'soft-probe': '弱探测',
      'event-coupling': '事件耦合',
      'client-module': '客户端注入',
    }

    const ROLE_ZH = {
      changed: '变更源头',
      'shell-reboot': '需蓝绿滚动',
      'cascade-restart': '牵连重载',
      'client-reload': '客户端重载',
      'cutover-protected': '截断门保活',
      'soft-rebound': '软依赖重挂',
      'advisory-hint': '弱探测',
      stable: '稳态未波及',
    }

    function shortPkgName(pkgName) {
      if (!pkgName) return ''
      return String(pkgName)
        .replace(/^@deepseek-ai\//, '')
        .replace(/^@zaimokuza\//, '')
        .replace(/^@local\//, 'local/')
        .replace(/^@dsh-external\//, 'ext/')
        .replace(/^@dsh-plugin\//, 'plugin/')
        .replace(/^@knopki\//, 'knopki/')
        .replace(/^@huanlin\//, 'huanlin/')
        .replace(/^@kadaliao\//, 'kadaliao/')
        .replace(/^@bananiceee\//, 'bananiceee/')
    }

    function fileUrlToPath(raw) {
      if (!raw || typeof raw !== 'string') return ''
      if (raw.startsWith('file://')) {
        try {
          return decodeURIComponent(raw.slice('file://'.length))
        } catch {
          return raw.slice('file://'.length)
        }
      }
      return raw
    }

    function cleanPendingFallbackLabel(rawTarget) {
      const s = String(rawTarget || '').trim()
      if (!s) return 'unknown'
      const stripped = s.replace(/^(\.\.\/)+/, '').replace(/^\/+/, '')
      const parts = stripped.split('/').filter(Boolean)
      if (parts.length <= 3) return stripped || s
      return parts.slice(-3).join('/')
    }

    function resolvePendingChangesToNodes(pendingChanges, graphNodes) {
      const list = Array.isArray(pendingChanges) ? pendingChanges : []
      const nodes = Array.isArray(graphNodes) ? graphNodes : []

      const dirIndex = []
      for (const n of nodes) {
        const rawDirs = [n.dir, n.sourceDir].filter((d) => typeof d === 'string' && d.startsWith('/'))
        const seen = new Set()
        for (const d of rawDirs) {
          const clean = d.replace(/\/+$/, '')
          if (!clean || seen.has(clean)) continue
          seen.add(clean)
          dirIndex.push({ dir: clean, prefix: clean + '/', node: n })
        }
      }
      dirIndex.sort((a, b) => b.dir.length - a.dir.length)

      const matchFileToNode = (absPath) => {
        if (!absPath) return null
        const isClientFile =
          /(^|\/)client(\.[cm]?[jt]sx?|\/)/.test(absPath) ||
          /\/src\/client\//.test(absPath)
        const desiredScope = isClientFile ? 'browser' : 'host'
        let fallback = null
        for (const item of dirIndex) {
          if (absPath === item.dir || absPath.startsWith(item.prefix)) {
            const relFile = absPath.startsWith(item.prefix) ? absPath.slice(item.prefix.length) : ''
            if (item.node.scope === desiredScope) {
              return { node: item.node, relFile }
            }
            if (!fallback) {
              fallback = { node: item.node, relFile }
            }
          }
        }
        return fallback
      }

      const matchTargetStringToNode = (target) => {
        const t = String(target || '').trim()
        if (!t) return null
        const stripped = t.replace(/^(\.\.\/)+/, '')
        for (const n of nodes) {
          if (n.id === t || n.packageName === t) return { node: n, relFile: '' }
          if (Array.isArray(n.entries) && n.entries.some((e) => e.id === t || e.specifier === t)) {
            return { node: n, relFile: '' }
          }
        }
        if (stripped.includes('/')) {
          for (const item of dirIndex) {
            const dirTail = item.dir.replace(/^\/+/, '')
            if (stripped === dirTail || stripped.startsWith(dirTail + '/')) {
              return {
                node: item.node,
                relFile: stripped.slice(dirTail.length + 1),
              }
            }
          }
        }
        return null
      }

      const entries = []
      const nodeIdSet = new Set()
      const byNodeId = new Map()

      for (const chg of list) {
        const rawFiles = Array.isArray(chg.files) ? chg.files : []
        let matchedNode = null
        const relFiles = []

        for (const f of rawFiles) {
          const abs = fileUrlToPath(f)
          const hit = matchFileToNode(abs)
          if (hit) {
            if (!matchedNode) matchedNode = hit.node
            if (hit.relFile && !relFiles.includes(hit.relFile)) relFiles.push(hit.relFile)
          } else if (abs) {
            const cleaned = cleanPendingFallbackLabel(abs)
            if (!relFiles.includes(cleaned)) relFiles.push(cleaned)
          }
        }

        if (!matchedNode) {
          const hit = matchTargetStringToNode(chg.target)
          if (hit) {
            matchedNode = hit.node
            if (hit.relFile && !relFiles.includes(hit.relFile)) relFiles.push(hit.relFile)
          }
        }

        const nodeId = matchedNode?.id || null
        const label = matchedNode
          ? shortPkgName(matchedNode.packageName)
          : cleanPendingFallbackLabel(chg.target)
        const entry = {
          change: chg,
          node: matchedNode,
          nodeId,
          label,
          relFiles,
          matched: Boolean(matchedNode),
        }
        entries.push(entry)
        if (nodeId) {
          nodeIdSet.add(nodeId)
          const arr = byNodeId.get(nodeId) || []
          arr.push(entry)
          byNodeId.set(nodeId, arr)
        }
      }

      return {
        entries,
        nodeIds: [...nodeIdSet],
        byNodeId,
      }
    }

    function shortNodeId(nodeId) {
      if (!nodeId) return ''
      const idx = String(nodeId).indexOf(':')
      return idx >= 0 ? shortPkgName(String(nodeId).slice(idx + 1)) : shortPkgName(nodeId)
    }

    function clamp(val, lo, hi) {
      return Math.max(lo, Math.min(hi, val))
    }

    function compareText(a, b) {
      return a < b ? -1 : a > b ? 1 : 0
    }

    function getVisualRole(rec) {
      if (!rec) return 'stable'
      if (rec.shellRebootReason && (rec.role === 'changed' || rec.role === 'cascade-restart')) {
        return 'shell-reboot'
      }
      return rec.role || 'stable'
    }

    function formatJointVerdict(preview, selectedCount) {
      if (!selectedCount) return null
      if (!preview) return { text: `已选 ${selectedCount} 项 · 计算中...`, tone: 'muted' }
      const c = preview.counts || {}
      const shellCount = (preview.shellRebootTriggers || []).length
      if (shellCount > 0) {
        return {
          text: `已选 ${selectedCount} 项 · 牵连 ${c.restartClosureTotal} · 需蓝绿滚动 (${shellCount})`,
          tone: 'danger',
        }
      }
      if (c.cutoverProtected > 0) {
        return {
          text: `已选 ${selectedCount} 项 · 重启 ${c.restartClosureTotal} · 截断保活 ${c.cutoverProtected}`,
          tone: 'safe',
        }
      }
      if (c.cascadeRestart > 0 || c.clientReload > 0) {
        const extra = c.softRebound > 0 ? ` · 软重挂 ${c.softRebound}` : ''
        return {
          text: `已选 ${selectedCount} 项 · 级联重启 ${c.restartClosureTotal}${extra}`,
          tone: 'warn',
        }
      }
      const soft = c.softRebound > 0 ? ` · 软重挂 ${c.softRebound}` : ''
      return {
        text: `已选 ${selectedCount} 项 · 仅重载自身${soft}`,
        tone: 'safe',
      }
    }

    /* ======================================================================
       CLIENT-SIDE TOPOLOGY & EXACT BLAST RADIUS ENGINE (0ms)
       Matches src/core/factor-engine.js (current-cordis + explicit bind decisions)
       ====================================================================== */
    function buildScopeModel(graph, targetScope, decisions, liveSlotSet = null) {
      const hasLiveSlots = targetScope === 'host' && liveSlotSet && liveSlotSet.size > 0
      const nodes = (graph?.nodes || []).filter((n) => n.scope === targetScope)
      const nodeById = new Map(nodes.map((n) => [n.id, n]))
      const boundProvider = new Map()
      for (const d of decisions || []) {
        if (d.kind === 'bind' && d.consumerId && d.capability && d.providerId) {
          boundProvider.set(`${d.consumerId}|${d.capability}`, d.providerId)
        }
      }

      const hardConsumers = new Map() // providerId -> Set<consumerId>
      const hardProviders = new Map() // consumerId -> Set<providerId>
      const cutConsumers = new Map() // providerId -> Set<consumerId> (intercepted by live Activation Slot)
      const softConsumers = new Map() // providerId -> Set<consumerId>
      const softProviders = new Map() // consumerId -> Set<providerId>
      const edgeCaps = new Map() // "provider|consumer|kind" -> Set<capability>
      const pairUncoveredHard = new Set() // "provider|consumer" that has >=1 non-slot hard cap
      const pairCoveredHard = new Set() // "provider|consumer" that has >=1 live-slot hard cap

      for (const n of nodes) {
        hardConsumers.set(n.id, new Set())
        hardProviders.set(n.id, new Set())
        cutConsumers.set(n.id, new Set())
        softConsumers.set(n.id, new Set())
        softProviders.set(n.id, new Set())
      }

      const addCap = (prov, cons, kind, cap) => {
        const key = `${prov}|${cons}|${kind}`
        let set = edgeCaps.get(key)
        if (!set) {
          set = new Set()
          edgeCaps.set(key, set)
        }
        if (cap) set.add(cap)
      }

      for (const e of graph?.edges || []) {
        if (e.scope !== targetScope || e.unresolved) continue
        if (e.from === e.to || !nodeById.has(e.from) || !nodeById.has(e.to)) continue

        if (e.layer === 'hard-service' || e.layer === 'client-module') {
          const bound = boundProvider.get(`${e.from}|${e.scope}::${e.capability}`)
          if (bound && bound !== e.to) continue
          hardConsumers.get(e.to).add(e.from)
          hardProviders.get(e.from).add(e.to)
          addCap(e.to, e.from, 'hard', e.capability)
          const pairKey = `${e.to}|${e.from}`
          if (hasLiveSlots && e.layer === 'hard-service' && liveSlotSet.has(e.capability)) {
            pairCoveredHard.add(pairKey)
          } else {
            pairUncoveredHard.add(pairKey)
          }
        } else if (e.layer === 'soft-conditional') {
          softConsumers.get(e.to).add(e.from)
          softProviders.get(e.from).add(e.to)
          addCap(e.to, e.from, 'soft', e.capability)
        }
      }

      if (hasLiveSlots) {
        for (const pairKey of pairCoveredHard) {
          if (!pairUncoveredHard.has(pairKey)) {
            const sep = pairKey.indexOf('|')
            const prov = pairKey.slice(0, sep)
            const cons = pairKey.slice(sep + 1)
            cutConsumers.get(prov)?.add(cons)
          }
        }
      }

      // 1. Precompute exact transitive hard blast radius & 233 shell triggers for every node
      const metricsById = new Map()
      let maxBlast = 1
      let hubCount = 0
      let trigger233Count = 0
      let direct233Count = 0

      for (const n of nodes) {
        const seen = new Set([n.id])
        const protectedSet = new Set()
        const q = [n.id]
        while (q.length > 0) {
          const cur = q.shift()
          const curCuts = cutConsumers.get(cur)
          for (const next of hardConsumers.get(cur)) {
            if (curCuts && curCuts.has(next)) {
              if (!seen.has(next)) protectedSet.add(next)
              continue
            }
            if (!seen.has(next)) {
              seen.add(next)
              protectedSet.delete(next)
              q.push(next)
            }
          }
        }
        const softSet = new Set()
        for (const id of seen) {
          for (const s of softConsumers.get(id)) {
            if (!seen.has(s)) softSet.add(s)
          }
        }
        const shellTargets = []
        for (const id of seen) {
          const sn = nodeById.get(id)
          if (sn?.shellRebootReason) shellTargets.push(sn)
        }
        const blastCount = seen.size
        const triggers233 = shellTargets.length > 0
        const isDirect233 = Boolean(n.shellRebootReason)
        const isStandalone = hardProviders.get(n.id).size === 0 && hardConsumers.get(n.id).size === 0
        const isExternal = n.origin && n.origin !== 'engine-workspace'
        const liveSlotNames = hasLiveSlots
          ? (n.provides || []).filter((svc) => liveSlotSet.has(svc))
          : []

        if (blastCount > maxBlast) maxBlast = blastCount
        if (blastCount > 1) hubCount += 1
        if (triggers233) trigger233Count += 1
        if (isDirect233) direct233Count += 1

        metricsById.set(n.id, {
          node: n,
          blastCount,
          blastIds: seen,
          protectedCount: protectedSet.size,
          liveSlotNames,
          softCount: softSet.size,
          triggers233,
          isDirect233,
          shellTargets,
          directProviderCount: hardProviders.get(n.id).size,
          directConsumerCount: hardConsumers.get(n.id).size,
          blockerCount: n.penetrationCounts?.blocker || 0,
          isStandalone,
          isExternal,
          depth: 0,
        })
      }

      // 2. Topological longest-path depth from hard roots (Kahn + cycle fallback)
      const inDeg = new Map()
      const depth = new Map()
      const q = []
      for (const n of nodes) {
        const d = hardProviders.get(n.id).size
        inDeg.set(n.id, d)
        if (d === 0) {
          depth.set(n.id, 0)
          q.push(n.id)
        }
      }
      while (q.length > 0) {
        const u = q.shift()
        const du = depth.get(u)
        for (const v of hardConsumers.get(u)) {
          depth.set(v, Math.max(depth.get(v) || 0, du + 1))
          const rem = inDeg.get(v) - 1
          inDeg.set(v, rem)
          if (rem === 0) q.push(v)
        }
      }
      for (const n of nodes) {
        const d = depth.has(n.id) ? depth.get(n.id) : 1
        metricsById.get(n.id).depth = d
      }

      // 3. Organize into clean left-to-right topological columns
      const sortConnected = (a, b) => {
        const ma = metricsById.get(a.id)
        const mb = metricsById.get(b.id)
        return (
          mb.blastCount - ma.blastCount ||
          (mb.triggers233 ? 1 : 0) - (ma.triggers233 ? 1 : 0) ||
          mb.softCount - ma.softCount ||
          mb.blockerCount - ma.blockerCount ||
          compareText(a.packageName, b.packageName)
        )
      }

      const sortStandalone = (a, b) => {
        const ma = metricsById.get(a.id)
        const mb = metricsById.get(b.id)
        return (
          (mb.isDirect233 ? 1 : 0) - (ma.isDirect233 ? 1 : 0) ||
          mb.softCount - ma.softCount ||
          mb.blockerCount - ma.blockerCount ||
          (mb.isExternal ? 1 : 0) - (ma.isExternal ? 1 : 0) ||
          compareText(a.packageName, b.packageName)
        )
      }

      const rawCols =
        targetScope === 'host'
          ? [
              {
                key: 'host-l0',
                label: 'L0 底层基座',
                sub: '零硬上游 · 系统根枢纽',
                items: nodes.filter((n) => !metricsById.get(n.id).isStandalone && metricsById.get(n.id).depth === 0).sort(sortConnected),
              },
              {
                key: 'host-l1',
                label: 'L1 核心服务',
                sub: '一级服务与桥接',
                items: nodes.filter((n) => !metricsById.get(n.id).isStandalone && metricsById.get(n.id).depth === 1).sort(sortConnected),
              },
              {
                key: 'host-l2',
                label: 'L2 能力与插件',
                sub: '工具 · 扩展 · 业务域',
                items: nodes.filter((n) => !metricsById.get(n.id).isStandalone && metricsById.get(n.id).depth === 2).sort(sortConnected),
              },
              {
                key: 'host-l3',
                label: 'L3–4 末端消费',
                sub: '顶层组合与交付消费',
                items: nodes.filter((n) => !metricsById.get(n.id).isStandalone && metricsById.get(n.id).depth >= 3).sort(sortConnected),
              },
              {
                key: 'host-standalone',
                label: '独立 / 软耦',
                sub: '无强依赖 · 含底层核心',
                items: nodes.filter((n) => metricsById.get(n.id).isStandalone).sort(sortStandalone),
              },
            ]
          : [
              {
                key: 'web-b0',
                label: 'W0–1 运行基座',
                sub: '连接 · 注册表 · 渲染根',
                items: nodes.filter((n) => !metricsById.get(n.id).isStandalone && metricsById.get(n.id).depth <= 1).sort(sortConnected),
              },
              {
                key: 'web-b1',
                label: 'W2–3 数据与设置',
                sub: '远端 · 工作区 · 配置',
                items: nodes.filter((n) => !metricsById.get(n.id).isStandalone && metricsById.get(n.id).depth >= 2 && metricsById.get(n.id).depth <= 3).sort(sortConnected),
              },
              {
                key: 'web-b2',
                label: 'W4–5 交互核心',
                sub: '会话 · 快捷键 · 触发器',
                items: nodes.filter((n) => !metricsById.get(n.id).isStandalone && metricsById.get(n.id).depth >= 4 && metricsById.get(n.id).depth <= 5).sort(sortConnected),
              },
              {
                key: 'web-b3',
                label: 'W6–7 主题与布局',
                sub: '主题 · 布局 · 扩展容器',
                items: nodes.filter((n) => !metricsById.get(n.id).isStandalone && metricsById.get(n.id).depth >= 6 && metricsById.get(n.id).depth <= 7).sort(sortConnected),
              },
              {
                key: 'web-b4',
                label: 'W8–9 视图与插件',
                sub: '对话 · 侧栏 · 独立面板',
                items: nodes
                  .filter((n) => metricsById.get(n.id).isStandalone || metricsById.get(n.id).depth >= 8)
                  .sort(sortConnected),
              },
            ]

      const columns = rawCols.filter((c) => c.items.length > 0)

      return {
        scope: targetScope,
        nodes,
        nodeById,
        hardConsumers,
        hardProviders,
        cutConsumers,
        softConsumers,
        softProviders,
        edgeCaps,
        metricsById,
        columns,
        stats: {
          total: nodes.length,
          hubCount,
          trigger233Count,
          direct233Count,
          maxBlast,
        },
      }
    }

    /**
     * 0ms client-side multi-hop causal walk for hovered node:
     * - Upstream: multi-hop hard providers (cool blue)
     * - Downstream: multi-hop hard blast wave (orange, or crimson on paths leading to 233!)
     * - Soft downstream: direct soft-conditional edges from blast closure (dashed cyan)
     */
    function computeHoverTrace(nodeId, scopeModels) {
      if (!nodeId) return null
      const scope = nodeId.startsWith('browser:') ? 'browser' : 'host'
      const model = scopeModels[scope]
      if (!model || !model.nodeById.has(nodeId)) return null

      const upstreamNodes = new Set()
      const downstreamNodes = new Set()
      const protectedNodes = new Set()
      const softNodes = new Set()
      const edges = []
      const seenEdge = new Set()

      // 1. Upstream BFS (hard providers)
      const upSeen = new Set([nodeId])
      const upQ = [nodeId]
      while (upQ.length > 0) {
        const cur = upQ.shift()
        for (const prov of model.hardProviders.get(cur) || []) {
          const eKey = `up|${prov}|${cur}`
          if (!seenEdge.has(eKey)) {
            seenEdge.add(eKey)
            edges.push({ from: prov, to: cur, kind: 'upstream' })
          }
          if (!upSeen.has(prov)) {
            upSeen.add(prov)
            upstreamNodes.add(prov)
            upQ.push(prov)
          }
        }
      }

      // 2. Downstream BFS (hard cascade blast wave, honoring live Activation Slot cut gates)
      const downSeen = new Set([nodeId])
      const downQ = [nodeId]
      const downEdges = []
      const downReverse = new Map() // consumer -> Set<provider inside blast>
      while (downQ.length > 0) {
        const cur = downQ.shift()
        const curCuts = model.cutConsumers?.get(cur)
        for (const cons of model.hardConsumers.get(cur) || []) {
          if (curCuts && curCuts.has(cons)) {
            const pKey = `prot|${cur}|${cons}`
            if (!seenEdge.has(pKey)) {
              seenEdge.add(pKey)
              edges.push({ from: cur, to: cons, kind: 'protected' })
            }
            if (!downSeen.has(cons)) protectedNodes.add(cons)
            continue
          }
          const eKey = `down|${cur}|${cons}`
          if (!seenEdge.has(eKey)) {
            seenEdge.add(eKey)
            downEdges.push({ from: cur, to: cons })
          }
          let rev = downReverse.get(cons)
          if (!rev) {
            rev = new Set()
            downReverse.set(cons, rev)
          }
          rev.add(cur)
          if (!downSeen.has(cons)) {
            downSeen.add(cons)
            protectedNodes.delete(cons)
            downstreamNodes.add(cons)
            downQ.push(cons)
          }
        }
      }

      // Trace backward from any 233 shell node inside downSeen so the exact 233 trigger path glows crimson
      const onShellPath = new Set()
      const shellQ = []
      for (const id of downSeen) {
        if (model.nodeById.get(id)?.shellRebootReason) {
          onShellPath.add(id)
          shellQ.push(id)
        }
      }
      while (shellQ.length > 0) {
        const cur = shellQ.shift()
        for (const prev of downReverse.get(cur) || []) {
          if (!onShellPath.has(prev)) {
            onShellPath.add(prev)
            shellQ.push(prev)
          }
        }
      }

      for (const e of downEdges) {
        const isDanger = onShellPath.has(e.to) && onShellPath.has(e.from)
        edges.push({
          from: e.from,
          to: e.to,
          kind: isDanger ? 'danger' : 'cascade',
        })
      }

      // 3. Soft-conditional rebinds from the hard blast closure
      for (const id of downSeen) {
        for (const s of model.softConsumers.get(id) || []) {
          if (downSeen.has(s)) continue
          softNodes.add(s)
          const eKey = `soft|${id}|${s}`
          if (!seenEdge.has(eKey)) {
            seenEdge.add(eKey)
            edges.push({ from: id, to: s, kind: 'soft' })
          }
        }
      }

      const involvedNodes = new Set([nodeId, ...upstreamNodes, ...downstreamNodes, ...protectedNodes, ...softNodes])
      return {
        focusId: nodeId,
        scope,
        upstreamNodes,
        downstreamNodes,
        protectedNodes,
        softNodes,
        onShellPath,
        involvedNodes,
        edges,
      }
    }

    /* ======================================================================
       SCOPED CSS — FRAMELESS TOPOLOGY & BLAST WORKBENCH
       ====================================================================== */
    const KERNEL_CONSOLE_CSS = `
.dsh-kc-v3 {
  --kc-bg: var(--dsw-alias-bg-layer-1, #ffffff);
  --kc-surface: var(--dsw-alias-bg-layer-2, #f8fafc);
  --kc-elevated: var(--dsw-alias-bg-layer-1, #ffffff);
  --kc-text: var(--dsw-alias-label-primary, #1f2328);
  --kc-text-2: var(--dsw-alias-label-secondary, #59636e);
  --kc-text-3: var(--dsw-alias-label-tertiary, #8c959f);
  --kc-border: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2));
  --kc-border-strong: var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.36));
  --kc-hover: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08));
  --kc-active: var(--dsw-alias-interactive-bg-active, rgba(127, 127, 127, 0.14));
  --kc-btn-fill: var(--dsw-alias-button-primary-fill, #1f2328);
  --kc-btn-hover: var(--dsw-alias-button-primary-hover, #32383f);
  --kc-btn-fg: var(--dsw-alias-label-primary-foreground, #ffffff);
  --kc-dot: color-mix(in srgb, var(--kc-text) 8%, transparent);

  --kc-blue: #2563eb;
  --kc-red: #dc2626;
  --kc-orange: #ea580c;
  --kc-purple: #7c3aed;
  --kc-green: #059669;
  --kc-cyan: #0284c7;
  --kc-slate: #64748b;
  --kc-amber: #d97706;

  --kc-font-sans: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  --kc-font-mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;

  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--kc-bg);
  color: var(--kc-text);
  font-family: var(--kc-font-sans);
  font-size: 12.5px;
  line-height: 1.4;
  -webkit-font-smoothing: antialiased;
  box-sizing: border-box;
}

.dsh-kc-v3 *, .dsh-kc-v3 *::before, .dsh-kc-v3 *::after {
  box-sizing: border-box;
}

/* ---- Single Slim Top Strip (44px) ---- */
.kc-topbar {
  flex: none;
  height: 44px;
  padding: 0 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--kc-border);
  background: var(--kc-bg);
  z-index: 42;
  position: relative;
}

.kc-topbar-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 260px;
  min-width: 0;
  position: relative;
}

.kc-search-shell {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 auto;
  min-width: 0;
  max-width: 420px;
  height: 28px;
  padding: 0 7px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--kc-text) 4.5%, transparent);
  border: 1px solid transparent;
  overflow: hidden;
  transition: border-color 120ms ease, background 120ms ease;
}

.kc-search-shell:focus-within {
  border-color: color-mix(in srgb, var(--kc-blue) 55%, var(--kc-border));
  background: var(--kc-bg);
}

.kc-target-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 20px;
  padding: 0 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--kc-blue) 13%, transparent);
  color: var(--kc-blue);
  font-family: var(--kc-font-mono);
  font-size: 11px;
  font-weight: 600;
  max-width: 138px;
  flex: none;
}

.kc-target-chip span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kc-target-chip button {
  border: none;
  background: transparent;
  color: inherit;
  padding: 0 1px;
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
  opacity: 0.65;
}

.kc-target-chip button:hover {
  opacity: 1;
}

.kc-chip-more {
  font-family: var(--kc-font-mono);
  font-size: 10.5px;
  color: var(--kc-blue);
  font-weight: 600;
  padding: 0 4px;
  flex: none;
}

.kc-search-input {
  flex: 1 1 80px;
  min-width: 72px;
  height: 22px;
  border: none;
  outline: none;
  background: transparent;
  color: var(--kc-text);
  font-size: 12px;
  font-family: var(--kc-font-sans);
}

.kc-search-input::placeholder {
  color: var(--kc-text-3);
}

.kc-search-dropdown {
  position: absolute;
  top: 34px;
  left: 0;
  width: min(410px, 86vw);
  max-height: 320px;
  overflow-y: auto;
  scrollbar-width: none;
  background: var(--kc-elevated);
  border: 1px solid var(--kc-border-strong);
  border-radius: 8px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.14);
  padding: 4px;
  z-index: 60;
}

.kc-search-dropdown::-webkit-scrollbar {
  display: none;
}

.kc-dd-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  height: 29px;
  padding: 0 8px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--kc-text);
  cursor: pointer;
  text-align: left;
  font-size: 12px;
}

.kc-dd-item:hover {
  background: var(--kc-hover);
}

.kc-dd-item.is-selected {
  color: var(--kc-blue);
  background: color-mix(in srgb, var(--kc-blue) 10%, transparent);
}

.kc-dd-name {
  font-family: var(--kc-font-mono);
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kc-dd-meta {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 10.5px;
  font-family: var(--kc-font-mono);
  color: var(--kc-text-3);
  flex: none;
}

/* ---- Topbar Center: Live Panorama Facts OR Joint Blast Verdict ---- */
.kc-topbar-center {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
}

.kc-overview-readout {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--kc-text-2);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.kc-overview-readout strong {
  color: var(--kc-text);
  font-weight: 650;
}

.kc-overview-sep {
  color: var(--kc-border-strong);
}

.kc-verdict {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.kc-verdict.tone-safe { color: var(--kc-green); }
.kc-verdict.tone-warn { color: var(--kc-orange); }
.kc-verdict.tone-danger { color: var(--kc-red); }
.kc-verdict.tone-muted { color: var(--kc-text-3); font-weight: 500; }

.kc-verdict-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}

.kc-focus-toggle {
  height: 24px;
  padding: 0 9px;
  border-radius: 5px;
  border: 1px solid var(--kc-border);
  background: transparent;
  color: var(--kc-text-2);
  font-size: 11.5px;
  font-weight: 550;
  cursor: pointer;
  white-space: nowrap;
  transition: background 110ms ease, color 110ms ease, border-color 110ms ease;
}

.kc-focus-toggle:hover {
  background: var(--kc-hover);
  color: var(--kc-text);
}

.kc-focus-toggle.is-active {
  background: color-mix(in srgb, var(--kc-blue) 12%, transparent);
  border-color: color-mix(in srgb, var(--kc-blue) 45%, transparent);
  color: var(--kc-blue);
}

.kc-clear-btn {
  border: none;
  background: transparent;
  color: var(--kc-text-3);
  font-size: 11.5px;
  padding: 2px 6px;
  border-radius: 4px;
  cursor: pointer;
}

.kc-clear-btn:hover {
  background: var(--kc-hover);
  color: var(--kc-text);
}

/* ---- Topbar Right ---- */
.kc-topbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  position: relative;
}

.kc-scope-switch {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--kc-text) 5%, transparent);
  gap: 2px;
}

.kc-scope-btn {
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--kc-text-2);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 110ms ease, color 110ms ease;
}

.kc-scope-btn:hover {
  color: var(--kc-text);
}

.kc-scope-btn.is-active {
  background: var(--kc-bg);
  color: var(--kc-text);
  font-weight: 650;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.kc-ghost-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--kc-text-2);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 110ms ease, color 110ms ease, border-color 110ms ease;
}

.kc-ghost-btn:hover {
  background: var(--kc-hover);
  color: var(--kc-text);
}

.kc-ghost-btn.is-open {
  background: var(--kc-active);
  color: var(--kc-text);
  border-color: var(--kc-border);
}

.kc-probe-toast {
  position: absolute;
  top: 40px;
  right: 0;
  z-index: 48;
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 420px;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid var(--kc-border-strong);
  background: var(--kc-bg);
  color: var(--kc-text);
  font-size: 11.5px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.12);
}

.kc-probe-toast.is-err {
  border-color: rgba(220, 38, 38, 0.35);
  background: #fef2f2;
  color: #b91c1c;
}

.kc-bg-callout {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid rgba(217, 119, 6, 0.32);
  background: rgba(254, 243, 199, 0.55);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--kc-text);
}

.kc-bg-callout-title {
  font-weight: 650;
  color: #92400e;
}

.kc-bg-callout-note {
  font-size: 11px;
  color: var(--kc-text-2);
  padding-top: 4px;
  border-top: 1px dashed rgba(217, 119, 6, 0.25);
}

.kc-alert-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--kc-amber);
}

.kc-gear-btn {
  width: 28px;
  padding: 0;
  justify-content: center;
  position: relative;
}

.kc-gear-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--kc-green);
}

.kc-settings-pop {
  position: absolute;
  top: 36px;
  right: 0;
  width: 396px;
  max-height: calc(100vh - 76px);
  overflow-y: auto;
  padding: 12px 14px;
  border-radius: 9px;
  background: var(--kc-elevated);
  border: 1px solid var(--kc-border-strong);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.16);
  z-index: 66;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.kc-apply-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 11px;
  border-radius: 6px;
  border: none;
  background: var(--kc-btn-fill);
  color: var(--kc-btn-fg);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: opacity 110ms ease, background 110ms ease;
}

.kc-apply-btn:hover:not(:disabled) {
  background: var(--kc-btn-hover);
}

.kc-apply-btn.is-danger {
  background: var(--kc-red);
  color: #ffffff;
}

.kc-apply-btn.is-danger:hover:not(:disabled) {
  background: #b91c1c;
}

.kc-apply-btn.is-slot {
  background: var(--kc-green);
  color: #ffffff;
}

.kc-apply-btn.is-slot:hover:not(:disabled) {
  background: #15803d;
}

.kc-mark-slot {
  font-family: var(--kc-font-mono);
  font-size: 9.5px;
  font-weight: 650;
  color: var(--kc-green);
  background: color-mix(in srgb, var(--kc-green) 11%, transparent);
  padding: 0 4px;
  border-radius: 3px;
  line-height: 15px;
}

.kc-row-dot.dot-live-slot {
  background: var(--kc-green);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--kc-green) 22%, transparent);
}

.kc-apply-btn:disabled {
  opacity: 0.36;
  cursor: not-allowed;
}

/* ---- Anchored Confirm Popover ---- */
.kc-apply-pop {
  position: absolute;
  top: 36px;
  right: 0;
  width: 372px;
  padding: 12px 14px;
  border-radius: 9px;
  background: var(--kc-elevated);
  border: 1px solid var(--kc-border-strong);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.16);
  z-index: 65;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.kc-apply-pop-targets {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 132px;
  overflow-y: auto;
}

.kc-apply-pop-target {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--kc-blue) 7%, transparent);
  border: 1px solid color-mix(in srgb, var(--kc-blue) 22%, transparent);
  font-size: 11.5px;
  cursor: pointer;
  text-align: left;
  color: var(--kc-text);
}

.kc-apply-pop-target:hover {
  background: color-mix(in srgb, var(--kc-blue) 13%, transparent);
}

.kc-apply-pop-target-pkg {
  font-family: var(--kc-font-mono);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kc-apply-pop-target-file {
  font-family: var(--kc-font-mono);
  font-size: 10.5px;
  color: var(--kc-text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 155px;
}

.kc-apply-pop-blast {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 5px;
}

.kc-blast-stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 5px 4px;
  border-radius: 6px;
  background: var(--kc-surface-2, rgba(127, 127, 127, 0.06));
  border: 1px solid var(--kc-border);
}

.kc-blast-stat-val {
  font-family: var(--kc-font-mono);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.2;
}

.kc-blast-stat-lbl {
  font-size: 10px;
  color: var(--kc-text-3);
  margin-top: 2px;
}

.kc-blast-stat.tone-blue .kc-blast-stat-val { color: var(--kc-blue); }
.kc-blast-stat.tone-orange .kc-blast-stat-val { color: var(--kc-orange); }
.kc-blast-stat.tone-green .kc-blast-stat-val { color: var(--kc-green); }
.kc-blast-stat.tone-red {
  border-color: color-mix(in srgb, var(--kc-red) 45%, transparent);
  background: color-mix(in srgb, var(--kc-red) 8%, transparent);
}
.kc-blast-stat.tone-red .kc-blast-stat-val { color: var(--kc-red); }
.kc-blast-stat.tone-muted .kc-blast-stat-val { color: var(--kc-text-3); }

.kc-apply-pop-cascade {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  max-height: 76px;
  overflow-y: auto;
}

.kc-apply-pop-cascade-chip {
  font-family: var(--kc-font-mono);
  font-size: 10.5px;
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid var(--kc-border);
  background: var(--kc-surface-2, rgba(127, 127, 127, 0.06));
  color: var(--kc-text-2);
}

.kc-apply-pop-cascade-chip.is-danger {
  color: var(--kc-red);
  border-color: color-mix(in srgb, var(--kc-red) 40%, transparent);
  background: color-mix(in srgb, var(--kc-red) 8%, transparent);
}

.kc-apply-pop-cascade-chip.is-cascade {
  color: var(--kc-orange);
  border-color: color-mix(in srgb, var(--kc-orange) 40%, transparent);
  background: color-mix(in srgb, var(--kc-orange) 8%, transparent);
}

.kc-apply-pop-cascade-chip.is-protected {
  color: var(--kc-green);
  border-color: color-mix(in srgb, var(--kc-green) 40%, transparent);
  background: color-mix(in srgb, var(--kc-green) 8%, transparent);
}

.kc-row.is-pending-change {
  box-shadow: inset 2.5px 0 0 var(--kc-amber);
  background: color-mix(in srgb, var(--kc-amber) 9%, transparent);
}

.kc-mark-pending {
  font-size: 9.5px;
  font-weight: 700;
  padding: 1px 4px;
  border-radius: 4px;
  color: var(--kc-amber);
  background: color-mix(in srgb, var(--kc-amber) 16%, transparent);
  border: 1px solid color-mix(in srgb, var(--kc-amber) 40%, transparent);
  letter-spacing: 0.01em;
}

.kc-apply-pop-title {
  font-size: 12.5px;
  font-weight: 650;
  color: var(--kc-text);
}

.kc-apply-pop-desc {
  font-size: 12px;
  color: var(--kc-text-2);
  line-height: 1.5;
}

.kc-apply-pop-receipt {
  font-size: 12px;
  color: var(--kc-green);
  line-height: 1.5;
  padding: 7px 9px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--kc-green) 9%, transparent);
}

.kc-apply-pop-receipt.is-err {
  color: var(--kc-red);
  background: color-mix(in srgb, var(--kc-red) 9%, transparent);
}

.kc-apply-pop-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}

.kc-bs-runtime-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-family: var(--kc-font-mono);
  font-size: 11.5px;
  color: var(--kc-text);
}

.kc-bs-pending-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
}

.kc-bs-pending-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 5px;
  border: 1px solid var(--kc-border);
  background: var(--kc-bg);
  cursor: pointer;
  font-size: 11.5px;
}

.kc-bs-pending-item:hover {
  background: var(--kc-hover);
}

.kc-bs-pending-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.kc-bs-pending-left input[type='checkbox'] {
  margin: 0;
  accent-color: var(--kc-blue);
  cursor: pointer;
}

.kc-bs-pending-target {
  font-family: var(--kc-font-mono);
  font-size: 11.5px;
  color: var(--kc-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kc-bs-pending-meta {
  font-family: var(--kc-font-mono);
  font-size: 10.5px;
  color: var(--kc-text-3);
  flex: none;
}

/* ---- Continuous Pan & Zoom Spatial Canvas ---- */
.kc-canvas {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  background-color: var(--kc-bg);
  background-image: radial-gradient(circle, var(--kc-dot) 1px, transparent 1px);
  background-size: 22px 22px;
  cursor: grab;
  user-select: none;
}

.kc-canvas.is-panning {
  cursor: grabbing;
}

.kc-world {
  position: absolute;
  top: 0;
  left: 0;
  transform-origin: 0 0;
  will-change: transform;
}

.kc-svg {
  position: absolute;
  top: 0;
  left: 0;
  overflow: visible;
  pointer-events: none;
  z-index: 4;
}

.kc-section-tag {
  position: absolute;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  font-weight: 650;
  color: var(--kc-text-3);
  letter-spacing: 0.02em;
  text-transform: uppercase;
  white-space: nowrap;
  pointer-events: none;
}

.kc-section-line {
  width: 120px;
  height: 1px;
  background: var(--kc-border);
}

/* ---- Topological Column (Frameless Spatial Track) ---- */
.kc-col {
  position: absolute;
  display: flex;
  flex-direction: column;
  z-index: 6;
}

.kc-col-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  height: 26px;
  padding: 0 4px 4px 6px;
  border-bottom: 1px solid var(--kc-border);
  margin-bottom: 4px;
  white-space: nowrap;
}

.kc-col-title {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.kc-col-label {
  font-size: 11.5px;
  font-weight: 650;
  color: var(--kc-text);
  letter-spacing: -0.01em;
}

.kc-col-count {
  font-family: var(--kc-font-mono);
  font-size: 10.5px;
  color: var(--kc-text-3);
  font-variant-numeric: tabular-nums;
}

.kc-col-toggle {
  border: none;
  background: transparent;
  color: var(--kc-text-3);
  font-size: 10.5px;
  cursor: pointer;
  padding: 1px 4px;
  border-radius: 4px;
  opacity: 0.72;
  transition: opacity 110ms ease, background 110ms ease, color 110ms ease;
}

.kc-col:hover .kc-col-toggle,
.kc-col-toggle:hover {
  opacity: 1;
}

.kc-col-toggle:hover {
  background: var(--kc-hover);
  color: var(--kc-text);
}

/* ---- Scrollbar-Free Dynamic Fade Column List ---- */
.kc-col-scroll {
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: none;
  -ms-overflow-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.kc-col-scroll::-webkit-scrollbar {
  display: none;
}

.kc-col-scroll.fade-bottom {
  -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 88%, transparent 100%);
  mask-image: linear-gradient(to bottom, #000 0%, #000 88%, transparent 100%);
}

.kc-col-scroll.fade-top {
  -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 12%, #000 100%);
  mask-image: linear-gradient(to bottom, transparent 0%, #000 12%, #000 100%);
}

.kc-col-scroll.fade-both {
  -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 10%, #000 90%, transparent 100%);
  mask-image: linear-gradient(to bottom, transparent 0%, #000 10%, #000 90%, transparent 100%);
}

.kc-col-foot {
  margin-top: 4px;
  padding: 0 4px 0 6px;
  height: 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 10.5px;
  color: var(--kc-text-3);
  white-space: nowrap;
}

.kc-col-foot-btn {
  border: none;
  background: transparent;
  color: var(--kc-text-2);
  font-size: 10.5px;
  cursor: pointer;
  padding: 0;
}

.kc-col-foot-btn:hover {
  color: var(--kc-text);
  text-decoration: underline;
}

.kc-col-overflow-hit {
  color: var(--kc-orange);
  font-weight: 600;
  font-family: var(--kc-font-mono);
  cursor: pointer;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 10.5px;
}

.kc-col-overflow-hit.is-danger {
  color: var(--kc-red);
}

.kc-col-overflow-hit:hover {
  text-decoration: underline;
}

/* ---- Uniform 28px Spatial Module Strip with Blast Heat Underlay ---- */
.kc-row {
  position: relative;
  display: flex;
  align-items: center;
  height: 28px;
  min-height: 28px;
  padding: 0 6px 0 8px;
  border-radius: 5px;
  background: transparent;
  color: var(--kc-text);
  cursor: pointer;
  overflow: hidden;
  transition: opacity 120ms ease, background 100ms ease, box-shadow 100ms ease;
}

/* Proportional blast-radius spatial heat underlay (subtle, truthful) */
.kc-row-heat {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 5px 2px 2px 5px;
  pointer-events: none;
  z-index: 0;
  transition: opacity 120ms ease;
}

.kc-row-heat.tone-danger {
  background: linear-gradient(90deg, color-mix(in srgb, var(--kc-red) 14%, transparent), color-mix(in srgb, var(--kc-red) 6%, transparent));
  border-bottom: 1.5px solid color-mix(in srgb, var(--kc-red) 38%, transparent);
}

.kc-row-heat.tone-high {
  background: linear-gradient(90deg, color-mix(in srgb, var(--kc-orange) 13%, transparent), color-mix(in srgb, var(--kc-orange) 5%, transparent));
  border-bottom: 1.5px solid color-mix(in srgb, var(--kc-orange) 36%, transparent);
}

.kc-row-heat.tone-mid {
  background: linear-gradient(90deg, color-mix(in srgb, var(--kc-amber) 11%, transparent), color-mix(in srgb, var(--kc-amber) 4%, transparent));
  border-bottom: 1.5px solid color-mix(in srgb, var(--kc-amber) 30%, transparent);
}

.kc-row > :not(.kc-row-heat) {
  position: relative;
  z-index: 1;
}

.kc-row:hover {
  background: var(--kc-hover);
}

.kc-row.is-search-match {
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--kc-blue) 45%, transparent);
  background: color-mix(in srgb, var(--kc-blue) 6%, transparent);
}

.kc-row.is-dimmed {
  opacity: 0.22;
}

.kc-row.is-dimmed:hover {
  opacity: 0.92;
}

/* Active State Highlights (Hover Trace & Multi-Select Joint Wave) */
.kc-row.state-changed {
  background: color-mix(in srgb, var(--kc-blue) 14%, transparent);
  box-shadow: inset 0 0 0 1.4px color-mix(in srgb, var(--kc-blue) 65%, transparent);
}

.kc-row.state-focus {
  background: color-mix(in srgb, var(--kc-text) 9%, transparent);
  box-shadow: inset 0 0 0 1.3px color-mix(in srgb, var(--kc-text) 38%, transparent);
}

.kc-row.state-upstream {
  background: color-mix(in srgb, var(--kc-blue) 9%, transparent);
  box-shadow: inset 2.5px 0 0 var(--kc-blue);
}

.kc-row.state-shell-reboot {
  background: color-mix(in srgb, var(--kc-red) 14%, transparent);
  box-shadow: inset 2.5px 0 0 var(--kc-red);
}

.kc-row.state-cascade {
  background: color-mix(in srgb, var(--kc-orange) 11%, transparent);
  box-shadow: inset 2.5px 0 0 var(--kc-orange);
}

.kc-row.state-client-reload {
  background: color-mix(in srgb, var(--kc-purple) 11%, transparent);
  box-shadow: inset 2.5px 0 0 var(--kc-purple);
}

.kc-row.state-protected {
  background: color-mix(in srgb, var(--kc-green) 11%, transparent);
  box-shadow: inset 2.5px 0 0 var(--kc-green);
}

.kc-row.state-soft {
  background: color-mix(in srgb, var(--kc-cyan) 9%, transparent);
  box-shadow: inset 2px 0 0 var(--kc-cyan);
}

.kc-row-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  margin-right: 6px;
  flex: none;
}

.kc-row-dot.dot-danger { background: var(--kc-red); }
.kc-row-dot.dot-direct-233 {
  background: var(--kc-red);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--kc-red) 24%, transparent);
}
.kc-row-dot.dot-high { background: var(--kc-orange); }
.kc-row-dot.dot-mid { background: var(--kc-amber); }
.kc-row-dot.dot-leaf { background: var(--kc-text-3); opacity: 0.42; }
.kc-row-dot.dot-external {
  background: var(--kc-purple);
  opacity: 0.72;
}
.kc-row-dot.dot-changed {
  background: var(--kc-blue);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--kc-blue) 28%, transparent);
}
.kc-row-dot.dot-upstream { background: var(--kc-blue); }
.kc-row-dot.dot-soft {
  background: transparent;
  border: 1.5px solid var(--kc-cyan);
}
.kc-row-dot.dot-protected {
  background: transparent;
  border: 1.5px solid var(--kc-green);
}

.kc-row-name {
  flex: 1 1 auto;
  min-width: 0;
  font-family: var(--kc-font-mono);
  font-size: 11.5px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kc-row.state-changed .kc-row-name,
.kc-row.state-shell-reboot .kc-row-name,
.kc-row.state-focus .kc-row-name {
  font-weight: 650;
}

.kc-row.state-shell-reboot .kc-row-name {
  color: var(--kc-red);
}

.kc-row.state-changed .kc-row-name {
  color: var(--kc-blue);
}

.kc-row-marks {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: 5px;
  flex: none;
  font-family: var(--kc-font-mono);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}

.kc-mark-233 {
  color: var(--kc-red);
  font-weight: 700;
  font-size: 9.5px;
  letter-spacing: -0.02em;
}

.kc-mark-233.is-direct {
  padding: 0 3.5px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--kc-red) 13%, transparent);
}

.kc-mark-blast {
  min-width: 16px;
  text-align: right;
  font-weight: 650;
  color: var(--kc-text-2);
}

.kc-mark-blast.tone-danger { color: var(--kc-red); }
.kc-mark-blast.tone-high { color: var(--kc-orange); }
.kc-mark-blast.tone-mid { color: var(--kc-amber); }
.kc-mark-blast.tone-soft { color: var(--kc-cyan); font-weight: 500; }
.kc-mark-blast.tone-leaf { color: var(--kc-text-3); font-weight: 400; opacity: 0.55; }

.kc-mark-overlap {
  font-size: 9.5px;
  font-weight: 700;
  color: var(--kc-blue);
  background: color-mix(in srgb, var(--kc-blue) 12%, transparent);
  padding: 0 3px;
  border-radius: 3px;
}

.kc-row-more-btn {
  display: none;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-left: 2px;
  border: none;
  border-radius: 4px;
  background: color-mix(in srgb, var(--kc-text) 8%, transparent);
  color: var(--kc-text-2);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  flex: none;
}

.kc-row:hover .kc-row-more-btn,
.kc-row.is-detail-open .kc-row-more-btn {
  display: inline-flex;
}

.kc-row-more-btn:hover {
  background: var(--kc-active);
  color: var(--kc-text);
}

/* ---- Bottom-Right Quiet Zoom Controls ---- */
.kc-zoom-bar {
  position: absolute;
  right: 14px;
  bottom: 12px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--kc-bg) 88%, transparent);
  backdrop-filter: blur(8px);
  border: 1px solid var(--kc-border);
  z-index: 20;
  opacity: 0.72;
  transition: opacity 140ms ease;
}

.kc-zoom-bar:hover {
  opacity: 1;
}

.kc-zoom-btn {
  border: none;
  background: transparent;
  color: var(--kc-text-2);
  height: 24px;
  min-width: 26px;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 11.5px;
  font-family: var(--kc-font-mono);
  cursor: pointer;
}

.kc-zoom-btn:hover {
  background: var(--kc-hover);
  color: var(--kc-text);
}

/* ---- Quiet Bottom-Left Micro Legend (Only 3 Spatial Signals) ---- */
.kc-micro-legend {
  position: absolute;
  left: 14px;
  bottom: 12px;
  display: inline-flex;
  align-items: center;
  gap: 12px;
  padding: 4px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--kc-bg) 84%, transparent);
  backdrop-filter: blur(8px);
  border: 1px solid var(--kc-border);
  font-size: 11px;
  color: var(--kc-text-3);
  z-index: 20;
  pointer-events: none;
}

.kc-leg-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.kc-leg-line {
  width: 14px;
  height: 2px;
  border-radius: 1px;
}

/* ---- Zoom-Aware Floating Hover Summary Tag (strictly within hovered column width) ---- */
.kc-hover-tip {
  position: absolute;
  pointer-events: none;
  z-index: 45;
  padding: 6px 8px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--kc-elevated) 97%, transparent);
  backdrop-filter: blur(10px);
  border: 1px solid var(--kc-border-strong);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.14);
  font-size: 10.5px;
  color: var(--kc-text);
  display: flex;
  flex-direction: column;
  gap: 2.5px;
  overflow: hidden;
}

.kc-hover-tip-pkg {
  font-family: var(--kc-font-mono);
  font-size: 10.5px;
  font-weight: 650;
  word-break: break-all;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.kc-hover-tip-line {
  font-size: 10.5px;
  color: var(--kc-text-2);
  line-height: 1.38;
}

.kc-hover-tip-danger {
  font-size: 10.5px;
  color: var(--kc-red);
  font-weight: 550;
  line-height: 1.35;
}

.kc-hover-tip-hint {
  font-size: 9.5px;
  color: var(--kc-text-3);
  margin-top: 1px;
}

/* ---- L1 Lightweight Floating Node Popover (Zero Permanent Sidebar) ---- */
.kc-node-popover {
  position: absolute;
  top: 12px;
  right: 12px;
  width: min(350px, calc(100% - 24px));
  max-height: calc(100% - 56px);
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  background: color-mix(in srgb, var(--kc-elevated) 96%, transparent);
  backdrop-filter: blur(12px);
  border: 1px solid var(--kc-border-strong);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.15);
  z-index: 35;
  overflow: hidden;
}

.kc-pop-head {
  flex: none;
  padding: 12px 14px 10px;
  border-bottom: 1px solid var(--kc-border);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.kc-pop-title {
  font-family: var(--kc-font-mono);
  font-size: 13px;
  font-weight: 650;
  color: var(--kc-text);
  word-break: break-all;
}

.kc-pop-sub {
  font-size: 11px;
  color: var(--kc-text-3);
  margin-top: 2px;
}

.kc-icon-close {
  border: none;
  background: transparent;
  color: var(--kc-text-3);
  width: 24px;
  height: 24px;
  border-radius: 5px;
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.kc-icon-close:hover {
  background: var(--kc-hover);
  color: var(--kc-text);
}

.kc-pop-body {
  flex: 1 1 auto;
  overflow-y: auto;
  scrollbar-width: none;
  padding: 11px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.kc-pop-body::-webkit-scrollbar {
  display: none;
}

.kc-pop-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.kc-action-btn {
  height: 27px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--kc-border);
  background: var(--kc-bg);
  color: var(--kc-text);
  font-size: 11.5px;
  font-weight: 550;
  cursor: pointer;
}

.kc-action-btn:hover {
  background: var(--kc-hover);
  border-color: var(--kc-border-strong);
}

.kc-action-btn.is-primary {
  background: var(--kc-btn-fill);
  color: var(--kc-btn-fg);
  border-color: transparent;
}

.kc-action-btn.is-primary:hover {
  background: var(--kc-btn-hover);
}

.kc-pop-section {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.kc-pop-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--kc-text-3);
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.kc-pop-callout {
  padding: 7px 9px;
  border-radius: 6px;
  font-size: 11.5px;
  line-height: 1.45;
  background: color-mix(in srgb, var(--kc-text) 4%, transparent);
  color: var(--kc-text-2);
}

.kc-pop-callout.is-danger {
  background: color-mix(in srgb, var(--kc-red) 10%, transparent);
  color: var(--kc-red);
}

.kc-pop-callout.is-safe {
  background: color-mix(in srgb, var(--kc-green) 9%, transparent);
  color: var(--kc-green);
}

.kc-inline-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.kc-inline-tag {
  font-family: var(--kc-font-mono);
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--kc-text) 5%, transparent);
  color: var(--kc-text-2);
}

.kc-neighbor-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 26px;
  padding: 0 7px;
  border-radius: 5px;
  border: none;
  background: transparent;
  color: var(--kc-text);
  cursor: pointer;
  width: 100%;
  text-align: left;
  font-size: 11.5px;
}

.kc-neighbor-row:hover {
  background: var(--kc-hover);
}

.kc-code-line {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 7px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--kc-text) 3.5%, transparent);
  font-family: var(--kc-font-mono);
  font-size: 11px;
}

.kc-code-line.is-blocker {
  background: color-mix(in srgb, var(--kc-red) 7%, transparent);
}

.kc-code-loc {
  color: var(--kc-text-2);
  word-break: break-all;
}

.kc-code-kind {
  font-weight: 650;
  color: var(--kc-red);
}

.kc-code-kind.sev-warn { color: var(--kc-amber); }
.kc-code-kind.sev-idiom { color: var(--kc-slate); }

.kc-link-btn {
  border: none;
  background: transparent;
  color: var(--kc-blue);
  font-size: 11.5px;
  font-weight: 550;
  cursor: pointer;
  padding: 0;
}

.kc-link-btn:hover {
  text-decoration: underline;
}

/* ---- L2 Unified Backstage Drawer (0 footprint when closed) ---- */
.kc-bs-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.16);
  z-index: 48;
}

.kc-bs-drawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(490px, 92vw);
  background: var(--kc-elevated);
  border-left: 1px solid var(--kc-border-strong);
  box-shadow: -12px 0 40px rgba(0, 0, 0, 0.16);
  z-index: 50;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.kc-bs-head {
  flex: none;
  padding: 12px 16px 10px;
  border-bottom: 1px solid var(--kc-border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.kc-bs-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.kc-bs-title {
  font-size: 13.5px;
  font-weight: 650;
  color: var(--kc-text);
}

.kc-bs-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
}

.kc-bs-tab {
  height: 26px;
  padding: 0 9px;
  border-radius: 5px;
  border: none;
  background: transparent;
  color: var(--kc-text-2);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.kc-bs-tab:hover {
  background: var(--kc-hover);
  color: var(--kc-text);
}

.kc-bs-tab.is-active {
  background: color-mix(in srgb, var(--kc-text) 9%, transparent);
  color: var(--kc-text);
  font-weight: 650;
}

.kc-bs-tab-num {
  font-family: var(--kc-font-mono);
  font-size: 11px;
  color: var(--kc-text-3);
}

.kc-bs-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 12px 16px 24px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.kc-bs-filter {
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--kc-border);
  background: var(--kc-bg);
  color: var(--kc-text);
  font-size: 12px;
  outline: none;
}

.kc-bs-filter:focus {
  border-color: var(--kc-blue);
}

.kc-bs-item {
  border-bottom: 1px solid var(--kc-border);
  padding: 9px 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.kc-bs-item:last-child {
  border-bottom: none;
}

.kc-bs-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
}

.kc-bs-pkg {
  font-family: var(--kc-font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--kc-text);
  word-break: break-all;
}

.kc-bs-counts {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--kc-font-mono);
  font-size: 11px;
  flex: none;
}

.kc-bs-provider-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--kc-text) 3.5%, transparent);
}

.kc-bs-provider-row.is-chosen {
  background: color-mix(in srgb, var(--kc-green) 11%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--kc-green) 36%, transparent);
}

.kc-empty-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--kc-text-3);
  pointer-events: none;
}
`

    /* ======================================================================
       SIDEBAR ICON
       ====================================================================== */
    function KernelWebIcon({ size = 16 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
        h('circle', { cx: 5, cy: 12, r: 2.5 }),
        h('line', { x1: 7.5, y1: 12, x2: 11.5, y2: 12 }),
        h('line', { x1: 12, y1: 6.5, x2: 12, y2: 17.5 }),
        h('line', { x1: 14.5, y1: 8, x2: 19, y2: 8 }),
        h('line', { x1: 14.5, y1: 12, x2: 19, y2: 12 }),
        h('line', { x1: 14.5, y1: 16, x2: 19, y2: 16 }),
      )
    }

    /* ======================================================================
       SCROLLBAR-FREE COLUMN LIST WITH LIVE SCROLL-OFFSET SYNC
       ====================================================================== */
    function TopologyColumnList({
      colKey,
      items,
      maxVisibleRows,
      expanded,
      onScrollTopChange,
      renderRow,
      registerScroller,
    }) {
      const scrollRef = useRef(null)
      const [fadeState, setFadeState] = useState({ top: false, bottom: false })

      const isCapped = !expanded && items.length > maxVisibleRows
      const maxHeight = isCapped ? maxVisibleRows * ROW_STEP - ROW_GAP : undefined

      useEffect(() => {
        if (registerScroller) {
          registerScroller(colKey, scrollRef.current)
          return () => registerScroller(colKey, null)
        }
      }, [colKey, registerScroller])

      const syncScroll = useCallback(() => {
        const el = scrollRef.current
        if (!el) return
        if (onScrollTopChange) onScrollTopChange(colKey, el.scrollTop)
        const overflow = el.scrollHeight - el.clientHeight > 2
        if (!overflow) {
          setFadeState((prev) => (prev.top || prev.bottom ? { top: false, bottom: false } : prev))
          return
        }
        const top = el.scrollTop > 4
        const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 4
        setFadeState((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
      }, [colKey, onScrollTopChange])

      useEffect(() => {
        syncScroll()
      }, [items.length, expanded, maxVisibleRows, syncScroll])

      const handleWheel = useCallback((e) => {
        if (e.ctrlKey || e.metaKey) return
        const el = scrollRef.current
        if (!el) return
        const canScroll = el.scrollHeight > el.clientHeight + 2
        if (!canScroll) return
        const atTop = el.scrollTop <= 0 && e.deltaY < 0
        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1 && e.deltaY > 0
        if (!atTop && !atBottom) {
          e.stopPropagation()
        }
      }, [])

      const fadeCls =
        fadeState.top && fadeState.bottom
          ? 'fade-both'
          : fadeState.bottom
            ? 'fade-bottom'
            : fadeState.top
              ? 'fade-top'
              : ''

      return h(
        'div',
        {
          ref: scrollRef,
          className: `kc-col-scroll ${fadeCls}`,
          style: maxHeight ? { maxHeight } : undefined,
          onScroll: syncScroll,
          onWheel: handleWheel,
        },
        items.map((item, idx) => renderRow(item, idx)),
      )
    }

    /* ======================================================================
       SMOOTH EDGE ROUTER (ADJACENT BEZIER + MULTI-COLUMN CORRIDOR DETOUR)
       ====================================================================== */
    function buildCurvePath(fromX, fromY, toX, toY, sameColumn, reverseFlow) {
      if (sameColumn) {
        const dy = Math.abs(toY - fromY)
        const bulge = clamp(16 + dy * 0.12, 16, 42)
        return `M ${fromX} ${fromY} C ${fromX + bulge} ${fromY}, ${toX + bulge} ${toY}, ${toX} ${toY}`
      }
      if (reverseFlow) {
        const dx = Math.abs(fromX - toX)
        const ctrl = clamp(dx * 0.38, 24, 110)
        return `M ${fromX} ${fromY} C ${fromX - ctrl} ${fromY}, ${toX + ctrl} ${toY}, ${toX} ${toY}`
      }
      const dx = toX - fromX
      if (Math.abs(fromY - toY) < 1.2 && dx > 0) {
        return `M ${fromX} ${fromY} L ${toX} ${toY}`
      }
      const ctrl = clamp(dx * 0.45, 22, 130)
      return `M ${fromX} ${fromY} C ${fromX + ctrl} ${fromY}, ${toX - ctrl} ${toY}, ${toX} ${toY}`
    }

    /* ======================================================================
       L1 LIGHTWEIGHT FLOATING NODE POPOVER
       ====================================================================== */
    function NodePopover({
      nodeId,
      nodeById,
      scopeModels,
      graph,
      preview,
      selectedIds,
      onClose,
      onInspectNode,
      onToggleSelect,
      onSetSingleSelect,
      onOpenBackstageAudit,
    }) {
      const rawNode = nodeById.get(nodeId)
      if (!rawNode) return null

      const model = scopeModels[rawNode.scope]
      const metrics = model?.metricsById?.get(nodeId)
      const affectedRec =
        (preview?.affectedNodes || []).find((n) => n.id === nodeId) ||
        (preview?.advisoryHints || []).find((n) => n.id === nodeId) ||
        null

      const role = affectedRec ? getVisualRole(affectedRec) : null
      const pkg = rawNode.packageName
      const isSelected = selectedIds.includes(nodeId)

      const { incoming, outgoing } = useMemo(() => {
        const edges = graph?.edges || []
        const inc = []
        const out = []
        for (const e of edges) {
          if (e.unresolved) continue
          if (e.to === nodeId) inc.push(e)
          else if (e.from === nodeId) out.push(e)
        }
        return { incoming: inc.slice(0, 14), outgoing: out.slice(0, 14) }
      }, [graph, nodeId])

      const cutGateForNode = useMemo(() => {
        return (preview?.cutGates || []).filter((g) => g.consumerId === nodeId)
      }, [preview, nodeId])

      const penetrations = rawNode.penetrations || []
      const blockers = penetrations.filter((p) => p.severity === 'blocker')
      const blockingHandles = rawNode.blockingHandles || []

      return h(
        'div',
        {
          className: 'kc-node-popover',
          onClick: (e) => e.stopPropagation(),
          onWheel: (e) => e.stopPropagation(),
        },
        h(
          'div',
          { className: 'kc-pop-head' },
          h(
            'div',
            { style: { minWidth: 0 } },
            h('div', { className: 'kc-pop-title' }, shortPkgName(pkg)),
            h(
              'div',
              { className: 'kc-pop-sub' },
              [
                pkg,
                rawNode.scope === 'browser' ? 'Web' : 'Host',
                rawNode.origin && rawNode.origin !== 'engine-workspace' ? rawNode.origin : '',
                role ? ROLE_ZH[role] || role : '',
              ]
                .filter(Boolean)
                .join(' · '),
            ),
          ),
          h('button', { type: 'button', className: 'kc-icon-close', onClick: onClose, title: '关闭 (Esc)' }, '×'),
        ),
        h(
          'div',
          { className: 'kc-pop-body' },
          h(
            'div',
            { className: 'kc-pop-actions' },
            h(
              'button',
              {
                type: 'button',
                className: `kc-action-btn ${isSelected ? '' : 'is-primary'}`,
                onClick: () => onToggleSelect(nodeId),
              },
              isSelected ? '移出变更集' : '+ 加入变更集',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'kc-action-btn',
                onClick: () => onSetSingleSelect(nodeId),
              },
              '仅看此模块',
            ),
            (penetrations.length > 0 || blockingHandles.length > 0) &&
              h(
                'button',
                {
                  type: 'button',
                  className: 'kc-action-btn',
                  onClick: () => onOpenBackstageAudit(nodeId),
                },
                `源码穿透 (${penetrations.length})`,
              ),
          ),

          metrics &&
            h(
              'div',
              { className: `kc-pop-callout ${metrics.triggers233 ? 'is-danger' : ''}` },
              metrics.blastCount > 1
                ? `单独修改会牵连重载 ${metrics.blastCount} 个模块${
                    metrics.triggers233
                      ? `，涉及底层核心，需蓝绿滚动（${metrics.shellTargets.map((s) => shortPkgName(s.packageName)).join('、')}）`
                      : ''
                  }${metrics.softCount > 0 ? `，另有 ${metrics.softCount} 处软依赖重挂` : ''}。`
                : `安全独立模块（仅重载自身）${metrics.softCount > 0 ? `，含 ${metrics.softCount} 处软依赖重挂` : ''}。`,
            ),

          rawNode.shellRebootReason &&
            h(
              'div',
              { className: 'kc-pop-callout is-danger' },
              `底层核心（需蓝绿滚动）：${rawNode.shellRebootReason.reason}`,
            ),

          cutGateForNode.length > 0 &&
            h(
              'div',
              { className: 'kc-pop-callout is-safe' },
              `经 ${cutGateForNode.map((g) => g.capability).join(' / ')} 截断门保活，无需随上游重启。`,
            ),

          rawNode.provides &&
            rawNode.provides.length > 0 &&
            h(
              'div',
              { className: 'kc-pop-section' },
              h('div', { className: 'kc-pop-label' }, `提供能力 (${rawNode.provides.length})`),
              h(
                'div',
                { className: 'kc-inline-tags' },
                rawNode.provides.map((svc) => h('span', { key: svc, className: 'kc-inline-tag' }, svc)),
              ),
            ),

          (blockers.length > 0 || blockingHandles.length > 0) &&
            h(
              'div',
              { className: 'kc-pop-section' },
              h(
                'div',
                { className: 'kc-pop-label' },
                h('span', null, `深耦与句柄 (${blockers.length} blocker · ${blockingHandles.length} 句柄)`),
                h(
                  'button',
                  { type: 'button', className: 'kc-link-btn', onClick: () => onOpenBackstageAudit(nodeId) },
                  '后厨看全量 →',
                ),
              ),
              ...blockers.slice(0, 3).map((p, idx) =>
                h(
                  'div',
                  { key: `b-${idx}`, className: 'kc-code-line is-blocker' },
                  h('span', { className: 'kc-code-kind' }, p.kind),
                  h('span', { className: 'kc-code-loc' }, `${p.file}:${p.line}`),
                ),
              ),
              ...blockingHandles.slice(0, 2).map((bh, idx) =>
                h(
                  'div',
                  { key: `h-${idx}`, className: 'kc-code-line' },
                  h('span', { className: 'kc-code-kind sev-warn' }, `${bh.kind} · ${bh.detail || ''}`),
                  h('span', { className: 'kc-code-loc' }, `${bh.file}:${bh.line}`),
                ),
              ),
            ),

          incoming.length > 0 &&
            h(
              'div',
              { className: 'kc-pop-section' },
              h('div', { className: 'kc-pop-label' }, `直接下游消费者 (${rawNode.fanIn})`),
              incoming.map((e) =>
                h(
                  'button',
                  {
                    key: e.id,
                    type: 'button',
                    className: 'kc-neighbor-row',
                    onClick: () => onInspectNode(e.from),
                  },
                  h('span', { className: 'kc-dd-name' }, shortNodeId(e.from)),
                  h('span', { className: 'kc-dd-meta' }, `${e.capability} · ${EDGE_LAYER_ZH[e.layer] || e.layer}`),
                ),
              ),
            ),

          outgoing.length > 0 &&
            h(
              'div',
              { className: 'kc-pop-section' },
              h('div', { className: 'kc-pop-label' }, `直接上游依赖 (${rawNode.fanOut})`),
              outgoing.map((e) =>
                h(
                  'button',
                  {
                    key: e.id,
                    type: 'button',
                    className: 'kc-neighbor-row',
                    onClick: () => onInspectNode(e.to),
                  },
                  h('span', { className: 'kc-dd-name' }, shortNodeId(e.to)),
                  h('span', { className: 'kc-dd-meta' }, `${e.capability} · ${EDGE_LAYER_ZH[e.layer] || e.layer}`),
                ),
              ),
            ),
        ),
      )
    }

    /* ======================================================================
       TOPBAR GEAR ICON & FLOATING HOT-RELOAD SETTINGS PANEL
       ====================================================================== */
    function GearIcon({ size = 14 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('circle', { cx: 12, cy: 12, r: 3.2 }),
        h('path', {
          d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
        }),
      )
    }

    function HotReloadSettingsPanel({
      session,
      policy,
      policyBusy,
      policyError,
      lastAutoReload,
      onUpdatePolicy,
      onClose,
    }) {
      const [includeDraft, setIncludeDraft] = useState('')
      const [excludeDraft, setExcludeDraft] = useState('')

      const effectivePolicy = policy || {
        probe: { onOpenAndRefresh: true, onForegroundPoll: false, minIntervalMs: 2000 },
        autoReload: {
          enabled: false,
          settleMs: 2000,
          allowSlotCutover: true,
          allowCascadeReload: false,
          allowGatewayRollout: false,
          blockOnBlockerPenetration: true,
          blockOnConflict: true,
          includeTargets: [],
          excludeTargets: [],
        },
        agentControl: { allowProbe: true, allowApply: true, allowRollout: true },
      }

      useEffect(() => {
        const inc = effectivePolicy?.autoReload?.includeTargets
        setIncludeDraft(Array.isArray(inc) ? inc.join(', ') : '')
      }, [effectivePolicy?.autoReload?.includeTargets])

      useEffect(() => {
        const list = effectivePolicy?.autoReload?.excludeTargets
        setExcludeDraft(Array.isArray(list) ? list.join(', ') : '')
      }, [effectivePolicy?.autoReload?.excludeTargets])

      return h(
        'div',
        { className: 'kc-settings-pop', onClick: (e) => e.stopPropagation() },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
          h('div', { className: 'kc-apply-pop-title' }, '热更新与探测设置'),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h(
              'span',
              {
                style: {
                  fontSize: 11,
                  color: effectivePolicy.autoReload.enabled ? 'var(--kc-green)' : 'var(--kc-text-3)',
                },
              },
              policyBusy
                ? '保存中...'
                : effectivePolicy.autoReload.enabled
                  ? '自动热重载：已开启'
                  : '自动热重载：已关闭',
            ),
            onClose &&
              h(
                'button',
                { type: 'button', className: 'kc-link-btn', onClick: onClose, title: '关闭设置' },
                '×',
              ),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12 } },
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(effectivePolicy.probe.onOpenAndRefresh),
              disabled: policyBusy,
              onChange: (e) =>
                onUpdatePolicy &&
                onUpdatePolicy({ probe: { onOpenAndRefresh: Boolean(e.target.checked) } }),
            }),
            h('span', null, '打开控制台 / 刷新拓扑时自动探测磁盘变更'),
          ),
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(effectivePolicy.probe.onForegroundPoll),
              disabled: policyBusy,
              onChange: (e) =>
                onUpdatePolicy &&
                onUpdatePolicy({ probe: { onForegroundPoll: Boolean(e.target.checked) } }),
            }),
            h('span', null, '前台可见时每 4 秒自动探测（含切回标签页即扫）'),
          ),
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', marginTop: 3 } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(effectivePolicy.autoReload.enabled),
              disabled: policyBusy,
              onChange: (e) =>
                onUpdatePolicy &&
                onUpdatePolicy({ autoReload: { enabled: Boolean(e.target.checked) } }),
            }),
            h('strong', { style: { color: 'var(--kc-text)' } }, '启用自动热重载（默认关闭，按下方规则自动生效）'),
          ),
        ),
        effectivePolicy.autoReload.enabled &&
          h(
            'div',
            {
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
                padding: '7px 9px',
                borderRadius: 6,
                background: 'var(--kc-surface)',
                border: '1px solid var(--kc-border)',
                fontSize: 11.5,
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('span', { style: { color: 'var(--kc-text-2)' } }, '静默稳定等待：'),
              [1000, 2000, 3000, 5000].map((ms) =>
                h(
                  'button',
                  {
                    key: ms,
                    type: 'button',
                    className: `kc-action-btn ${effectivePolicy.autoReload.settleMs === ms ? 'is-primary' : ''}`,
                    style: { height: 22, padding: '0 7px', fontSize: 11 },
                    disabled: policyBusy,
                    onClick: () =>
                      onUpdatePolicy &&
                      onUpdatePolicy({ autoReload: { settleMs: ms } }),
                  },
                  `${ms / 1000}s`,
                ),
              ),
            ),
            h(
              'label',
              { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(effectivePolicy.autoReload.allowSlotCutover),
                disabled: policyBusy,
                onChange: (e) =>
                  onUpdatePolicy &&
                  onUpdatePolicy({ autoReload: { allowSlotCutover: Boolean(e.target.checked) } }),
              }),
              h('span', null, '允许自动执行：安全插槽热切（进程内切换，不断旧会话）'),
            ),
            h(
              'label',
              { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(effectivePolicy.autoReload.allowCascadeReload),
                disabled: policyBusy,
                onChange: (e) =>
                  onUpdatePolicy &&
                  onUpdatePolicy({ autoReload: { allowCascadeReload: Boolean(e.target.checked) } }),
              }),
              h('span', null, '允许自动执行：普通插件热重载（可能顺带重载关联插件）'),
            ),
            h(
              'label',
              { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(effectivePolicy.autoReload.allowGatewayRollout),
                disabled: policyBusy || !session?.gatewayEnabled,
                onChange: (e) =>
                  onUpdatePolicy &&
                  onUpdatePolicy({ autoReload: { allowGatewayRollout: Boolean(e.target.checked) } }),
              }),
              h(
                'span',
                null,
                session?.gatewayEnabled
                  ? '允许自动执行：蓝绿滚动（改到底层核心时自动拉起新进程）'
                  : '允许自动执行：蓝绿滚动（当前单进程模式不可用）',
              ),
            ),
            h(
              'label',
              { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(effectivePolicy.autoReload.blockOnBlockerPenetration),
                disabled: policyBusy,
                onChange: (e) =>
                  onUpdatePolicy &&
                  onUpdatePolicy({ autoReload: { blockOnBlockerPenetration: Boolean(e.target.checked) } }),
              }),
              h('span', null, '安全护栏：检测到高风险内部依赖时，暂停等待人工确认'),
            ),
            h(
              'label',
              { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(effectivePolicy.autoReload.blockOnConflict),
                disabled: policyBusy,
                onChange: (e) =>
                  onUpdatePolicy &&
                  onUpdatePolicy({ autoReload: { blockOnConflict: Boolean(e.target.checked) } }),
              }),
              h('span', null, '安全护栏：多个插件抢占同一服务时，暂停等待人工确认'),
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 } },
              h('span', { style: { color: 'var(--kc-text-2)', whiteSpace: 'nowrap' } }, '仅限白名单：'),
              h('input', {
                type: 'text',
                value: includeDraft,
                placeholder: '留空不限，逗号分隔（如 dsh-context-os）',
                style: {
                  flex: 1,
                  minWidth: 0,
                  height: 24,
                  padding: '0 6px',
                  fontSize: 11,
                  borderRadius: 4,
                  border: '1px solid var(--kc-border)',
                  background: 'var(--kc-bg)',
                  color: 'var(--kc-text)',
                },
                onChange: (e) => setIncludeDraft(e.target.value),
                onBlur: () =>
                  onUpdatePolicy &&
                  onUpdatePolicy({ autoReload: { includeTargets: includeDraft } }),
                onKeyDown: (e) => {
                  if (e.key === 'Enter') {
                    onUpdatePolicy &&
                      onUpdatePolicy({ autoReload: { includeTargets: includeDraft } })
                  }
                },
              }),
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 } },
              h('span', { style: { color: 'var(--kc-text-2)', whiteSpace: 'nowrap' } }, '排除目标：'),
              h('input', {
                type: 'text',
                value: excludeDraft,
                placeholder: '逗号分隔，如 dsh-acp-adapter',
                style: {
                  flex: 1,
                  minWidth: 0,
                  height: 24,
                  padding: '0 6px',
                  fontSize: 11,
                  borderRadius: 4,
                  border: '1px solid var(--kc-border)',
                  background: 'var(--kc-bg)',
                  color: 'var(--kc-text)',
                },
                onChange: (e) => setExcludeDraft(e.target.value),
                onBlur: () =>
                  onUpdatePolicy &&
                  onUpdatePolicy({ autoReload: { excludeTargets: excludeDraft } }),
                onKeyDown: (e) => {
                  if (e.key === 'Enter') {
                    onUpdatePolicy &&
                      onUpdatePolicy({ autoReload: { excludeTargets: excludeDraft } })
                  }
                },
              }),
            ),
          ),
        h(
          'div',
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              paddingTop: 7,
              borderTop: '1px dashed var(--kc-border)',
              fontSize: 11.5,
            },
          },
          h('strong', { style: { color: 'var(--kc-text-2)', fontSize: 11.5 } }, 'Agent 更新权限（默认开放，支持选择性更新部分变动）'),
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(effectivePolicy.agentControl?.allowProbe ?? true),
              disabled: policyBusy,
              onChange: (e) =>
                onUpdatePolicy &&
                onUpdatePolicy({ agentControl: { allowProbe: Boolean(e.target.checked) } }),
            }),
            h('span', null, '允许 Agent 主动探测变更与预览影响范围'),
          ),
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(effectivePolicy.agentControl?.allowApply ?? true),
              disabled: policyBusy,
              onChange: (e) =>
                onUpdatePolicy &&
                onUpdatePolicy({ agentControl: { allowApply: Boolean(e.target.checked) } }),
            }),
            h('span', null, '允许 Agent 选择性应用全部或部分待生效变动'),
          ),
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(effectivePolicy.agentControl?.allowRollout ?? true),
              disabled: policyBusy,
              onChange: (e) =>
                onUpdatePolicy &&
                onUpdatePolicy({ agentControl: { allowRollout: Boolean(e.target.checked) } }),
            }),
            h('span', null, '允许 Agent 触发蓝绿滚动'),
          ),
        ),
        policyError &&
          h('div', { className: 'kc-apply-pop-receipt is-err' }, policyError),
        lastAutoReload &&
          h(
            'div',
            {
              className: `kc-apply-pop-receipt ${lastAutoReload.status === 'failed' ? 'is-err' : ''}`,
              style: { fontSize: 11 },
            },
            lastAutoReload.status === 'applied'
              ? `最近自动生效：${(lastAutoReload.targets || []).join(', ') || '已完成'}`
              : lastAutoReload.status === 'skipped'
                ? `自动热重载已拦截待确认：${lastAutoReload.reason} · ${(lastAutoReload.targets || []).join(', ')}`
                : `最近自动热重载失败：${lastAutoReload.reason || '未知错误'}`,
          ),
      )
    }

    /* ======================================================================
       L2 UNIFIED BACKSTAGE DRAWER (0 FOOTPRINT WHEN CLOSED)
       ====================================================================== */
    function BackstageDrawer({
      open,
      initialTab,
      focusNodeId,
      graph,
      preview,
      session,
      runtimeObservation,
      pendingChanges,
      pendingPlan,
      nodeById,
      decisions,
      onChangeDecisions,
      onClose,
      onSelectNodeOnCanvas,
      onRefreshGraph,
      refreshing,
      onApplyChanges,
      applyBusy,
      applyReceipt,
      onTriggerRollout,
      rolloutBusy,
      rolloutReceipt,
      blueGreenReasons,
      onProbeDiskChanges,
      probeBusy,
      probeReceipt,
      policy,
      lastAutoReload,
      onOpenSettings,
    }) {
      const [tab, setTab] = useState(initialTab || 'penetration')
      const [filterText, setFilterText] = useState('')
      const [expandedPkgId, setExpandedPkgId] = useState(focusNodeId || null)
      const [checkedPendingIds, setCheckedPendingIds] = useState([])

      const effectivePolicy = policy || {
        probe: { onOpenAndRefresh: true, onForegroundPoll: false, minIntervalMs: 2000 },
        autoReload: { enabled: false },
        agentControl: { allowProbe: true, allowApply: true, allowRollout: true },
      }

      useEffect(() => {
        if (initialTab) setTab(initialTab)
      }, [initialTab])

      useEffect(() => {
        if (focusNodeId) {
          setExpandedPkgId(focusNodeId)
          setTab('penetration')
        }
      }, [focusNodeId])

      useEffect(() => {
        const ids = (pendingChanges || []).map((c) => c.id || c.target)
        setCheckedPendingIds((prev) => {
          const valid = prev.filter((id) => ids.includes(id))
          return valid.length > 0 ? valid : ids
        })
      }, [pendingChanges])

      const togglePendingId = useCallback((id) => {
        setCheckedPendingIds((prev) =>
          prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
        )
      }, [])

      const deepList = useMemo(() => {
        const raw = graph?.deepCoupledPackages || []
        const q = filterText.trim().toLowerCase()
        if (!q) return raw
        return raw.filter(
          (item) =>
            item.packageName.toLowerCase().includes(q) ||
            (item.kinds || []).some((k) => k.toLowerCase().includes(q)),
        )
      }, [graph, filterText])

      const multiProviderServices = useMemo(() => {
        return (graph?.services || []).filter((s) => s.multiProviderConflict)
      }, [graph])

      const chosenProviderBySvc = useMemo(() => {
        const m = new Map()
        for (const d of decisions || []) {
          if (d.kind === 'bind') m.set(d.capability, d.providerId)
        }
        return m
      }, [decisions])

      const arbitrateService = useCallback(
        (svc, providerId) => {
          const capKey = `${svc.scope}::${svc.name}`
          const next = (decisions || []).filter((d) => !(d.kind === 'bind' && d.capability === capKey))
          if (providerId) {
            const consumers = svc.consumers?.hard || []
            for (const consumerId of consumers) {
              next.push({
                kind: 'bind',
                consumerId,
                capability: capKey,
                providerId,
              })
            }
          }
          onChangeDecisions(next)
        },
        [decisions, onChangeDecisions],
      )

      const blindSpots = useMemo(() => {
        const list = graph?.blindSpots || []
        const q = filterText.trim().toLowerCase()
        if (!q) return list
        return list.filter(
          (b) =>
            String(b.subject || '').toLowerCase().includes(q) ||
            String(b.file || '').toLowerCase().includes(q) ||
            String(b.kind || '').toLowerCase().includes(q),
        )
      }, [graph, filterText])

      if (!open) return null

      const stats = graph?.stats || {}

      return h(
        React.Fragment,
        null,
        h('div', { className: 'kc-bs-backdrop', onClick: onClose }),
        h(
          'div',
          {
            className: 'kc-bs-drawer',
            onClick: (e) => e.stopPropagation(),
            onWheel: (e) => e.stopPropagation(),
          },
          h(
            'div',
            { className: 'kc-bs-head' },
            h(
              'div',
              { className: 'kc-bs-title-row' },
              h('div', { className: 'kc-bs-title' }, '内核后厨 · 源码剖析与冲突裁决'),
              h('button', { type: 'button', className: 'kc-icon-close', onClick: onClose, title: '关闭 (Esc)' }, '×'),
            ),
            h(
              'div',
              { className: 'kc-bs-tabs' },
              h(
                'button',
                {
                  type: 'button',
                  className: `kc-bs-tab ${tab === 'penetration' ? 'is-active' : ''}`,
                  onClick: () => setTab('penetration'),
                },
                '深耦穿透',
                h('span', { className: 'kc-bs-tab-num' }, stats.deepCoupledPackageCount ?? 0),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: `kc-bs-tab ${tab === 'conflicts' ? 'is-active' : ''}`,
                  onClick: () => setTab('conflicts'),
                },
                '多提供者裁决',
                h('span', { className: 'kc-bs-tab-num' }, multiProviderServices.length),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: `kc-bs-tab ${tab === 'audit' ? 'is-active' : ''}`,
                  onClick: () => setTab('audit'),
                },
                '盲区与运行态',
                h('span', { className: 'kc-bs-tab-num' }, stats.blindSpotCount ?? 0),
              ),
            ),
          ),

          h(
            'div',
            { className: 'kc-bs-body' },
            // Tab 1: Deep-Coupled Penetrations (clean, zero repeated exact-static spam)
            tab === 'penetration' &&
              h(
                React.Fragment,
                null,
                h('input', {
                  type: 'text',
                  className: 'kc-bs-filter',
                  placeholder: '筛选包名或穿透类型 (如 dsh-acp-adapter, Context.filter)...',
                  value: filterText,
                  onChange: (e) => setFilterText(e.target.value),
                }),
                deepList.map((item) => {
                  const fullNode = nodeById.get(item.id)
                  const isOpen = expandedPkgId === item.id
                  const pens = fullNode?.penetrations || []
                  const handles = fullNode?.blockingHandles || []
                  return h(
                    'div',
                    { key: item.id, className: 'kc-bs-item' },
                    h(
                      'div',
                      {
                        className: 'kc-bs-item-head',
                        onClick: () => setExpandedPkgId(isOpen ? null : item.id),
                      },
                      h(
                        'div',
                        { style: { minWidth: 0 } },
                        h('div', { className: 'kc-bs-pkg' }, `${isOpen ? '▾' : '▸'} ${shortPkgName(item.packageName)}`),
                        h('div', { className: 'kc-pop-sub' }, `${item.packageName} · ${item.scope === 'browser' ? 'Web' : 'Host'}`),
                      ),
                      h(
                        'div',
                        { className: 'kc-bs-counts' },
                        item.counts.blocker > 0 &&
                          h('span', { style: { color: 'var(--kc-red)', fontWeight: 650 } }, `${item.counts.blocker} blocker`),
                        item.counts.warn > 0 &&
                          h('span', { style: { color: 'var(--kc-amber)' } }, `${item.counts.warn} warn`),
                      ),
                    ),
                    isOpen &&
                      h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 12 } },
                        h(
                          'div',
                          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
                          h(
                            'span',
                            { style: { fontSize: 11, color: 'var(--kc-text-3)' } },
                            `静态 AST 实证：${pens.length} 处内部穿透 · ${handles.length} 处阻塞句柄`,
                          ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'kc-link-btn',
                              onClick: () => {
                                onSelectNodeOnCanvas(item.id)
                                onClose()
                              },
                            },
                            '在画布选中 →',
                          ),
                        ),
                        pens.map((p, idx) =>
                          h(
                            'div',
                            {
                              key: `p-${idx}`,
                              className: `kc-code-line ${p.severity === 'blocker' ? 'is-blocker' : ''}`,
                            },
                            h(
                              'div',
                              { style: { display: 'flex', justifyContent: 'space-between', gap: 6 } },
                              h('span', { className: `kc-code-kind sev-${p.severity}` }, `${p.kind} (${p.severity})`),
                              p.evidenceSource &&
                                p.evidenceSource !== 'exact-static' &&
                                h('span', { style: { color: 'var(--kc-text-3)', fontSize: 10 } }, p.evidenceSource),
                            ),
                            h('span', { className: 'kc-code-loc' }, `${p.file}:${p.line}`),
                          ),
                        ),
                        handles.length > 0 &&
                          h('div', { className: 'kc-pop-label', style: { marginTop: 4 } }, `潜在阻塞句柄 (${handles.length})`),
                        handles.slice(0, 8).map((bh, idx) =>
                          h(
                            'div',
                            { key: `bh-${idx}`, className: 'kc-code-line' },
                            h('span', { className: 'kc-code-kind sev-warn' }, `${bh.kind} · ${bh.detail || ''}`),
                            h('span', { className: 'kc-code-loc' }, `${bh.file}:${bh.line}`),
                          ),
                        ),
                      ),
                  )
                }),
              ),

            // Tab 2: Multi-Provider Conflict Arbitration
            tab === 'conflicts' &&
              h(
                React.Fragment,
                null,
                h(
                  'div',
                  {
                    className: 'kc-pop-callout',
                    style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
                  },
                  h(
                    'span',
                    null,
                    `多提供者能力不按加载顺序静默覆盖；已显式裁决 ${(decisions || []).length} 条绑定${
                      preview ? `，当前未决 ${preview.counts?.conflictCount ?? 0} 处` : ''
                    }。`,
                  ),
                  (decisions || []).length > 0 &&
                    h(
                      'button',
                      { type: 'button', className: 'kc-link-btn', onClick: () => onChangeDecisions([]) },
                      '重置裁决',
                    ),
                ),
                multiProviderServices.map((svc) => {
                  const capKey = `${svc.scope}::${svc.name}`
                  const chosen = chosenProviderBySvc.get(capKey) || null
                  const hardCount = svc.consumers?.hard?.length || 0
                  return h(
                    'div',
                    { key: capKey, className: 'kc-bs-item' },
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
                      h(
                        'div',
                        null,
                        h('span', { className: 'kc-bs-pkg' }, svc.name),
                        h(
                          'span',
                          { className: 'kc-pop-sub', style: { marginLeft: 8 } },
                          `${svc.scope === 'browser' ? 'Web' : 'Host'} · ${hardCount} 个硬消费者`,
                        ),
                      ),
                      chosen &&
                        h(
                          'button',
                          { type: 'button', className: 'kc-link-btn', onClick: () => arbitrateService(svc, null) },
                          '清除选择',
                        ),
                    ),
                    (svc.activeProviders || svc.providers || []).map((provId) => {
                      const isChosen = chosen === provId
                      return h(
                        'div',
                        { key: provId, className: `kc-bs-provider-row ${isChosen ? 'is-chosen' : ''}` },
                        h('span', { className: 'kc-dd-name' }, shortNodeId(provId)),
                        hardCount > 0
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: `kc-action-btn ${isChosen ? 'is-primary' : ''}`,
                                style: { height: 23, padding: '0 8px', fontSize: 11 },
                                onClick: () => arbitrateService(svc, isChosen ? null : provId),
                              },
                              isChosen ? '已指定' : '指定为此提供者',
                            )
                          : h('span', { style: { fontSize: 11, color: 'var(--kc-text-3)' } }, '暂无硬消费方'),
                      )
                    }),
                  )
                }),
              ),

            // Tab 3: Runtime Generation / Selective Hot-Reload & Static BlindSpots
            tab === 'audit' &&
              h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'kc-pop-callout', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
                    h('strong', { style: { color: 'var(--kc-text)' } }, '运行态代际与插槽'),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                      Boolean(session?.applyEnabled) &&
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'kc-action-btn',
                            disabled: probeBusy,
                            onClick: onProbeDiskChanges,
                            title: '主动比对内存已加载模块与磁盘文件（不依赖文件监听）',
                          },
                          probeBusy ? '探测中...' : '探测变更',
                        ),
                      session?.gatewayEnabled && Array.isArray(blueGreenReasons) && blueGreenReasons.length > 0
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'kc-action-btn is-primary',
                              disabled: rolloutBusy,
                              onClick: onTriggerRollout,
                            },
                            rolloutBusy ? '蓝绿滚动中...' : '蓝绿滚动',
                          )
                        : !session?.gatewayEnabled
                          ? h('span', { style: { fontSize: 11, color: 'var(--kc-text-3)' } }, '单进程模式')
                          : null,
                    ),
                  ),
                  h(
                    'div',
                    { className: 'kc-bs-runtime-row' },
                    h(
                      'span',
                      null,
                      [
                        session?.generationId ? `Gen #${session.generationId}` : null,
                        session?.pid ? `PID ${session.pid}` : null,
                        session?.draining ? '排干中' : '活跃',
                        `插槽 ${(session?.liveSlots || runtimeObservation?.slots || []).length}`,
                      ]
                        .filter(Boolean)
                        .join(' · '),
                    ),
                    h(
                      'span',
                      { style: { color: 'var(--kc-text-3)', fontSize: 11 } },
                      `待生效 ${(pendingChanges || []).length}`,
                    ),
                  ),
                  Array.isArray(blueGreenReasons) &&
                    blueGreenReasons.length > 0 &&
                    h(
                      'div',
                      { className: 'kc-bg-callout' },
                      h('div', { className: 'kc-bg-callout-title' }, '当前建议执行「蓝绿滚动」'),
                      blueGreenReasons.map((r, idx) =>
                        h(
                          'div',
                          { key: r.code || idx },
                          h('strong', null, `${r.title}：`),
                          r.detail,
                        ),
                      ),
                      h(
                        'div',
                        { className: 'kc-bg-callout-note' },
                        '蓝绿滚动会拉起新进程接管新会话（不阻碍启动）；旧进程采用 Erlang 双代排空，等待在跑会话完成后空闲自动退出，仅当第三代出现时才对更老代际启动限时关闭。',
                      ),
                    ),
                  probeReceipt &&
                    h(
                      'div',
                      {
                        className: `kc-apply-pop-receipt ${probeReceipt.ok ? '' : 'is-err'}`,
                      },
                      probeReceipt.text,
                    ),
                  rolloutReceipt &&
                    h(
                      'div',
                      {
                        className: `kc-apply-pop-receipt ${rolloutReceipt.ok ? '' : 'is-err'}`,
                        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
                      },
                      h('span', null, rolloutReceipt.text),
                      rolloutReceipt.ok &&
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'kc-link-btn',
                            onClick: () => window.location.reload(),
                          },
                          '切入新代际',
                        ),
                    ),
                  Array.isArray(session?.liveSlots || runtimeObservation?.slots) &&
                    (session?.liveSlots || runtimeObservation?.slots).length > 0 &&
                    h(
                      'div',
                      { style: { color: 'var(--kc-green)', fontFamily: 'var(--kc-font-mono)', fontSize: 11 } },
                      (session?.liveSlots || runtimeObservation?.slots)
                        .map((s) => `${s.name}@g${s.generationId ?? 0}(ops:${s.inFlightOps}, consumers:${s.consumerCount})`)
                        .join(' · '),
                    ),
                  session?.gatewayEnabled &&
                    (!Array.isArray(blueGreenReasons) || blueGreenReasons.length === 0) &&
                    h(
                      'details',
                      { style: { marginTop: 2, fontSize: 11, color: 'var(--kc-text-3)' } },
                      h(
                        'summary',
                        { style: { cursor: 'pointer', userSelect: 'none' } },
                        '应急操作：手动蓝绿滚动（当前无需蓝绿滚动）',
                      ),
                      h(
                        'div',
                        {
                          style: {
                            marginTop: 6,
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 8,
                            paddingTop: 6,
                            borderTop: '1px dashed var(--kc-border)',
                          },
                        },
                        h(
                          'span',
                          { style: { color: 'var(--kc-text-2)', lineHeight: 1.45 } },
                          '日常插件变动直接点主页面「应用变更」即可完成进程内代际热切；仅在改引擎底座、新装插件或排查异常时才需蓝绿滚动。',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'kc-action-btn',
                            style: { flexShrink: 0 },
                            disabled: rolloutBusy,
                            onClick: onTriggerRollout,
                          },
                          rolloutBusy ? '滚动中...' : '手动蓝绿滚动',
                        ),
                      ),
                    ),
                ),

                Boolean(session?.applyEnabled) &&
                  h(
                    'div',
                    {
                      className: 'kc-pop-callout',
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                      },
                    },
                    h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11.5 } },
                      h('strong', { style: { color: 'var(--kc-text)' } }, '热更新与探测设置'),
                      h(
                        'span',
                        { style: { color: 'var(--kc-text-3)' } },
                        `自动热重载：${effectivePolicy.autoReload?.enabled ? '已开启' : '已关闭'} · Agent 权限：${
                          effectivePolicy.agentControl?.allowApply !== false ? '已开放' : '受限'
                        }${
                          lastAutoReload?.status === 'applied'
                            ? ` · 最近自动生效 ${(lastAutoReload.targets || []).length} 项`
                            : ''
                        }`,
                      ),
                    ),
                    onOpenSettings &&
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'kc-action-btn',
                          onClick: () => {
                            onClose && onClose()
                            onOpenSettings()
                          },
                        },
                        '打开设置',
                      ),
                  ),

                Boolean(session?.applyEnabled) &&
                  (pendingChanges || []).length > 0 &&
                  h(
                    'div',
                    { className: 'kc-pop-callout', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
                      h('strong', { style: { color: 'var(--kc-text)' } }, `待生效变更 (${pendingChanges.length})`),
                      pendingChanges.length > 1 &&
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'kc-link-btn',
                            onClick: () => {
                              const allIds = pendingChanges.map((c) => c.id || c.target)
                              setCheckedPendingIds(
                                checkedPendingIds.length === allIds.length ? [] : allIds,
                              )
                            },
                          },
                          checkedPendingIds.length === pendingChanges.length ? '全不选' : '全选',
                        ),
                    ),
                    h(
                      'div',
                      { className: 'kc-bs-pending-list' },
                      pendingChanges.map((chg) => {
                        const key = chg.id || chg.target
                        const checked = checkedPendingIds.includes(key)
                        const resolved = resolvePendingChangesToNodes([chg], graph?.nodes || []).entries[0]
                        const displayName = resolved?.label || cleanPendingFallbackLabel(chg.target)
                        const relHint = resolved?.relFiles?.length ? ` (${resolved.relFiles[0]})` : ''
                        return h(
                          'label',
                          { key, className: 'kc-bs-pending-item' },
                          h(
                            'span',
                            { className: 'kc-bs-pending-left' },
                            h('input', {
                              type: 'checkbox',
                              checked,
                              onChange: () => togglePendingId(key),
                            }),
                            h(
                              'span',
                              { className: 'kc-bs-pending-target', title: `${chg.target}${relHint}` },
                              `${displayName}${relHint}`,
                            ),
                          ),
                          h(
                            'span',
                            { className: 'kc-bs-pending-meta' },
                            `${chg.source || 'hmr'}${Array.isArray(chg.files) && chg.files.length > 0 ? ` · ${chg.files.length} 文件` : ''}`,
                          ),
                        )
                      }),
                    ),
                    applyReceipt &&
                      h(
                        'div',
                        { className: `kc-apply-pop-receipt ${applyReceipt.ok ? '' : 'is-err'}` },
                        applyReceipt.text,
                      ),
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
                      h(
                        'span',
                        { style: { fontSize: 11, color: 'var(--kc-text-3)' } },
                        checkedPendingIds.length < pendingChanges.length
                          ? `仅应用选中的 ${checkedPendingIds.length} 项，其余继续挂起`
                          : `将应用全部 ${pendingChanges.length} 项 (${pendingPlan?.mode || 'pending'})`,
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'kc-action-btn is-primary',
                          disabled: applyBusy || checkedPendingIds.length === 0,
                          onClick: () =>
                            onApplyChanges(
                              checkedPendingIds.length < pendingChanges.length ? checkedPendingIds : null,
                            ),
                        },
                        applyBusy
                          ? '执行中...'
                          : checkedPendingIds.length < pendingChanges.length
                            ? `应用已选 (${checkedPendingIds.length}/${pendingChanges.length})`
                            : `应用全部 (${pendingChanges.length})`,
                      ),
                    ),
                  ),

                h(
                  'div',
                  { className: 'kc-pop-callout', style: { display: 'flex', flexDirection: 'column', gap: 5 } },
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
                    h('strong', { style: { color: 'var(--kc-text)' } }, '静态扫描与拓扑观测'),
                    h(
                      'button',
                      { type: 'button', className: 'kc-action-btn', disabled: refreshing, onClick: onRefreshGraph },
                      refreshing ? '扫描中...' : '重扫拓扑',
                    ),
                  ),
                  h(
                    'div',
                    null,
                    `独立包 ${stats.uniquePackageCount ?? 0} · 节点 ${stats.totalNodes ?? 0} (Host ${stats.hostNodeCount ?? 0} / Web ${stats.browserNodeCount ?? 0}) · 边 ${stats.totalEdges ?? 0} · 耗时 ${graph?.scanDurationMs ?? 0}ms`,
                  ),
                  runtimeObservation?.available &&
                    h(
                      'div',
                      null,
                      `当前实例 Loader 实测：${runtimeObservation.totalLoaderEntries} 项（活跃 ${runtimeObservation.activeCount ?? 0} / 禁用 ${runtimeObservation.disabledCount ?? 0}）`,
                    ),
                ),
                h('input', {
                  type: 'text',
                  className: 'kc-bs-filter',
                  placeholder: '筛选静态盲区 (包名、文件、类型)...',
                  value: filterText,
                  onChange: (e) => setFilterText(e.target.value),
                }),
                blindSpots.map((b, idx) =>
                  h(
                    'div',
                    { key: `bs-${idx}`, className: 'kc-code-line' },
                    h('span', { className: 'kc-code-kind sev-warn' }, `${b.kind} · ${shortPkgName(b.subject || b.packageName)}`),
                    h('span', { className: 'kc-code-loc' }, b.line ? `${b.file}:${b.line}` : b.file),
                    b.message &&
                      h('span', { style: { fontSize: 11, color: 'var(--kc-text-3)', fontFamily: 'var(--kc-font-sans)' } }, b.message),
                  ),
                ),
              ),
          ),
        ),
      )
    }

    /* ======================================================================
       MAIN APPLICATION — FULL-SYSTEM TOPOLOGY & BLAST WORKBENCH
       ====================================================================== */
    function KernelConsoleApp() {
      const [session, setSession] = useState(null)
      const [graph, setGraph] = useState(null)
      const [runtimeObservation, setRuntimeObservation] = useState(null)
      const [preview, setPreview] = useState(null)
      const [uiToken, setUiToken] = useState('')
      const [loading, setLoading] = useState(true)
      const [refreshing, setRefreshing] = useState(false)
      const [errorMsg, setErrorMsg] = useState('')

      // Core workbench state: default opens full Host topology with ZERO pre-selection
      const [scope, setScope] = useState('host')
      const [selectedIds, setSelectedIds] = useState([])
      const [focusImpactedOnly, setFocusImpactedOnly] = useState(false)
      const [decisions, setDecisions] = useState([])

      // Local interaction state
      const [searchQuery, setSearchQuery] = useState('')
      const [searchOpen, setSearchOpen] = useState(false)
      const [hoveredNode, setHoveredNode] = useState(null) // { id, screenX, screenY }
      const [detailNodeId, setDetailNodeId] = useState(null)
      const [expandedCols, setExpandedCols] = useState({})
      const [colScrollTops, setColScrollTops] = useState({})

      // Backstage & Confirm Popover
      const [backstageOpen, setBackstageOpen] = useState(false)
      const [backstageTab, setBackstageTab] = useState('penetration')
      const [backstageFocusId, setBackstageFocusId] = useState(null)
      const [settingsPopOpen, setSettingsPopOpen] = useState(false)
      const [applyPopOpen, setApplyPopOpen] = useState(false)
      const [applyBusy, setApplyBusy] = useState(false)
      const [applyReceipt, setApplyReceipt] = useState(null)
      const [reloadBusy, setReloadBusy] = useState(false)
      const [rolloutBusy, setRolloutBusy] = useState(false)
      const [rolloutReceipt, setRolloutReceipt] = useState(null)
      const [probeBusy, setProbeBusy] = useState(false)
      const [probeReceipt, setProbeReceipt] = useState(null)
      const [probeToastVisible, setProbeToastVisible] = useState(false)
      const [probeNeedsBlueGreen, setProbeNeedsBlueGreen] = useState(false)
      const probeToastTimerRef = useRef(null)
      const [policy, setPolicy] = useState(null)
      const [policyBusy, setPolicyBusy] = useState(false)
      const [policyError, setPolicyError] = useState('')
      const [lastAutoReload, setLastAutoReload] = useState(null)

      // Pan / Zoom state
      const canvasRef = useRef(null)
      const searchInputRef = useRef(null)
      const scrollerMapRef = useRef(new Map())
      const [transform, setTransform] = useState({ x: 32, y: 20, scale: 1 })
      const transformRef = useRef(transform)
      transformRef.current = transform
      const panDragRef = useRef(null)
      const [isPanning, setIsPanning] = useState(false)
      const didAutoFitKeyRef = useRef('')

      const registerScroller = useCallback((key, el) => {
        if (el) scrollerMapRef.current.set(key, el)
        else scrollerMapRef.current.delete(key)
      }, [])

      const handleColScrollTop = useCallback((colKey, scrollTop) => {
        setColScrollTops((prev) => (Math.abs((prev[colKey] || 0) - scrollTop) < 1 ? prev : { ...prev, [colKey]: scrollTop }))
      }, [])

      const captureToken = useCallback((res, json) => {
        const hdr = res?.headers?.get?.(UI_TOKEN_HEADER)
        if (hdr) setUiToken(hdr)
        else if (json?.uiSessionToken) setUiToken(json.uiSessionToken)
      }, [])

      const sessionReqSeqRef = useRef(0)
      const probeOnOpenRef = useRef(null)
      useEffect(() => {
        if (typeof policy?.probe?.onOpenAndRefresh === 'boolean') {
          probeOnOpenRef.current = policy.probe.onOpenAndRefresh
        }
      }, [policy?.probe?.onOpenAndRefresh])

      const loadGraph = useCallback(
        async (forceRefresh = false) => {
          const reqSeq = ++sessionReqSeqRef.current
          if (forceRefresh) setRefreshing(true)
          else setLoading(true)
          try {
            let shouldProbe = true
            if (typeof probeOnOpenRef.current === 'boolean') {
              shouldProbe = probeOnOpenRef.current
            } else {
              try {
                const cachedHint = window.localStorage.getItem('dsh.kernelConsole.probeOnOpen')
                if (cachedHint === '0') shouldProbe = false
              } catch {
                // ignore storage errors
              }
            }
            const [sessRes, graphRes] = await Promise.all([
              fetch(`/api/dsh-kernel-console.session${shouldProbe ? '?probe=1' : ''}`, {
                credentials: 'same-origin',
              }),
              fetch(`/api/dsh-kernel-console.graph?scope=all${forceRefresh ? '&refresh=1' : ''}`, {
                credentials: 'same-origin',
              }),
            ])
            const sessJson = await sessRes.json().catch(() => null)
            captureToken(sessRes, sessJson)
            const isLatestSession = reqSeq === sessionReqSeqRef.current
            if (isLatestSession && sessJson && sessJson.ok) {
              setSession(sessJson)
              if (sessJson.policy) {
                setPolicy(sessJson.policy)
                probeOnOpenRef.current = sessJson.policy.probe?.onOpenAndRefresh !== false
                try {
                  window.localStorage.setItem(
                    'dsh.kernelConsole.probeOnOpen',
                    sessJson.policy.probe?.onOpenAndRefresh === false ? '0' : '1',
                  )
                } catch {
                  // ignore storage errors
                }
              }
              if ('lastAutoReload' in sessJson) setLastAutoReload(sessJson.lastAutoReload || null)
            }
            const graphJson = await graphRes.json()
            captureToken(graphRes, graphJson)
            if (!graphJson.ok) throw new Error(graphJson.error?.message || '拓扑加载失败')
            setGraph(graphJson.graph)
            const nextObs = graphJson.runtimeObservation || null
            if (isLatestSession) {
              setRuntimeObservation(
                nextObs && sessJson && sessJson.ok
                  ? {
                      ...nextObs,
                      applyEnabled: sessJson.applyEnabled,
                      slots: sessJson.liveSlots || nextObs.slots,
                      liveSlotServices: sessJson.liveSlotServices || nextObs.liveSlotServices,
                      pendingChanges: sessJson.pendingChanges || [],
                      pendingPlan: sessJson.pendingPlan || null,
                    }
                  : nextObs,
              )
            }
            setErrorMsg('')
          } catch (err) {
            setErrorMsg(err instanceof Error ? err.message : String(err))
          } finally {
            setLoading(false)
            setRefreshing(false)
          }
        },
        [captureToken],
      )

      const refreshSession = useCallback(
        async (withProbe = false) => {
          const reqSeq = ++sessionReqSeqRef.current
          try {
            const res = await fetch(
              `/api/dsh-kernel-console.session${withProbe ? '?probe=1' : ''}`,
              { credentials: 'same-origin' },
            )
            const json = await res.json().catch(() => null)
            captureToken(res, json)
            if (reqSeq !== sessionReqSeqRef.current) return
            if (json && json.ok) {
              setSession(json)
              if (json.policy) {
                setPolicy(json.policy)
                probeOnOpenRef.current = json.policy.probe?.onOpenAndRefresh !== false
                try {
                  window.localStorage.setItem(
                    'dsh.kernelConsole.probeOnOpen',
                    json.policy.probe?.onOpenAndRefresh === false ? '0' : '1',
                  )
                } catch {
                  // ignore storage errors
                }
              }
              if ('lastAutoReload' in json) setLastAutoReload(json.lastAutoReload || null)
              setRuntimeObservation((prev) =>
                prev
                  ? {
                      ...prev,
                      applyEnabled: json.applyEnabled,
                      slots: json.liveSlots || prev.slots,
                      liveSlotServices: json.liveSlotServices || prev.liveSlotServices,
                      pendingChanges: json.pendingChanges || [],
                      pendingPlan: json.pendingPlan || null,
                    }
                  : prev,
              )
            }
          } catch {
            // ignore transient poll failures (e.g. during 233 reboot)
          }
        },
        [captureToken],
      )

      useEffect(() => {
        loadGraph(false)
      }, [loadGraph])

      // Poll live kernel session gently ONLY when live apply is enabled, so external
      // perceived HMR changes surface cleanly in the top bar without user refresh.
      // When foreground auto-probe is enabled, also pass ?probe=1 while visible + on focus.
      useEffect(() => {
        if (!session?.applyEnabled) return undefined
        const foregroundProbe = Boolean(policy?.probe?.onForegroundPoll)
        const timer = setInterval(() => {
          const isVisible =
            typeof document === 'undefined' || document.visibilityState === 'visible'
          refreshSession(foregroundProbe && isVisible)
        }, 4000)
        const onWake = () => {
          if (!foregroundProbe) return
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
          refreshSession(true)
        }
        window.addEventListener('focus', onWake)
        document.addEventListener('visibilitychange', onWake)
        return () => {
          clearInterval(timer)
          window.removeEventListener('focus', onWake)
          document.removeEventListener('visibilitychange', onWake)
        }
      }, [session?.applyEnabled, policy?.probe?.onForegroundPoll, refreshSession])

      const liveSlotsList = useMemo(() => {
        if (Array.isArray(session?.liveSlots) && session.liveSlots.length > 0) return session.liveSlots
        if (Array.isArray(runtimeObservation?.slots) && runtimeObservation.slots.length > 0) return runtimeObservation.slots
        return []
      }, [session?.liveSlots, runtimeObservation?.slots])

      const liveSlotByName = useMemo(() => {
        const m = new Map()
        for (const s of liveSlotsList) {
          if (s?.name) m.set(s.name, s)
        }
        return m
      }, [liveSlotsList])

      const liveSlotSet = useMemo(() => {
        const names =
          Array.isArray(session?.liveSlotServices) && session.liveSlotServices.length > 0
            ? session.liveSlotServices
            : Array.isArray(runtimeObservation?.liveSlotServices)
              ? runtimeObservation.liveSlotServices
              : []
        return new Set(names)
      }, [session?.liveSlotServices, runtimeObservation?.liveSlotServices])

      const pendingChanges = useMemo(
        () => (Array.isArray(session?.pendingChanges) ? session.pendingChanges : []),
        [session?.pendingChanges],
      )
      const pendingPlan = session?.pendingPlan || null

      // Resolve real HMR pending file paths back to topology graph nodes
      const pendingResolution = useMemo(
        () => resolvePendingChangesToNodes(pendingChanges, graph?.nodes || []),
        [pendingChanges, graph],
      )
      const pendingSignature = useMemo(
        () => pendingResolution.nodeIds.join('|'),
        [pendingResolution.nodeIds],
      )
      const autoProjectedPendingSigRef = useRef('')

      // Automatically project real pending HMR changes onto the canvas when they appear
      // (so the user immediately sees the blast radius without hunting through 246 modules)
      useEffect(() => {
        if (!graph || !pendingSignature) {
          if (!pendingSignature) autoProjectedPendingSigRef.current = ''
          return
        }
        if (autoProjectedPendingSigRef.current === pendingSignature) return
        autoProjectedPendingSigRef.current = pendingSignature
        const ids = pendingResolution.nodeIds
        const hasHost = ids.some((id) => id.startsWith('host:'))
        const hasBrowser = ids.some((id) => id.startsWith('browser:'))
        if (hasHost && hasBrowser) setScope('all')
        else if (hasBrowser && !hasHost) setScope('browser')
        else if (hasHost && !hasBrowser && scope === 'browser') setScope('host')
        setSelectedIds((prev) => (prev.length === 0 ? ids : prev))
      }, [graph, pendingSignature, pendingResolution.nodeIds, scope])

      // Precompute real topological layers & exact blast radii for both Host and Browser
      const scopeModels = useMemo(() => {
        if (!graph) return { host: null, browser: null }
        return {
          host: buildScopeModel(graph, 'host', decisions, liveSlotSet),
          browser: buildScopeModel(graph, 'browser', decisions, null),
        }
      }, [graph, decisions, liveSlotSet])

      const nodeById = useMemo(() => {
        const m = new Map()
        for (const n of graph?.nodes || []) m.set(n.id, n)
        return m
      }, [graph])

      // Selected IDs visible in current scope
      const activeSelectedIds = useMemo(() => {
        if (scope === 'all') return selectedIds
        return selectedIds.filter((id) => id.startsWith(`${scope}:`))
      }, [selectedIds, scope])

      // Live real-kernel preview whenever 1+ nodes are selected (omits simulationMode so host uses live slots honestly)
      useEffect(() => {
        if (!graph || activeSelectedIds.length === 0) {
          setPreview(null)
          setFocusImpactedOnly(false)
          return
        }
        let cancelled = false
        ;(async () => {
          try {
            const res = await fetch('/api/dsh-kernel-console.preview', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                changedIds: activeSelectedIds,
                decisions,
                // Always query against the already-warmed 'all' graph cache (<15ms);
                // node IDs are already scope-prefixed and host/browser edges are isolated.
                scope: 'all',
              }),
            })
            const json = await res.json()
            captureToken(res, json)
            if (cancelled) return
            if (json.ok) setPreview(json.preview)
          } catch (err) {
            if (!cancelled) setErrorMsg(err instanceof Error ? err.message : String(err))
          }
        })()
        return () => {
          cancelled = true
        }
      }, [graph, activeSelectedIds, decisions, scope, captureToken])

      // Keyboard shortcuts: Esc dismisses overlays; '/' focuses search
      useEffect(() => {
        const onKey = (e) => {
          if (e.key === 'Escape') {
            setSearchOpen(false)
            setApplyPopOpen(false)
            setSettingsPopOpen(false)
            if (backstageOpen) setBackstageOpen(false)
            else if (detailNodeId) setDetailNodeId(null)
          } else if (e.key === '/' && document.activeElement?.tagName !== 'INPUT') {
            e.preventDefault()
            searchInputRef.current?.focus()
            setSearchOpen(true)
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [backstageOpen, detailNodeId])

      // Compute multi-select overlap count (how many selected targets hit each downstream node)
      const overlapCountById = useMemo(() => {
        const counts = new Map()
        if (activeSelectedIds.length < 2) return counts
        for (const srcId of activeSelectedIds) {
          const sc = srcId.startsWith('browser:') ? 'browser' : 'host'
          const m = scopeModels[sc]?.metricsById?.get(srcId)
          if (!m) continue
          for (const id of m.blastIds) {
            if (activeSelectedIds.includes(id)) continue
            counts.set(id, (counts.get(id) || 0) + 1)
          }
        }
        return counts
      }, [activeSelectedIds, scopeModels])

      // Preview lookup maps for fast O(1) styling
      const previewMaps = useMemo(() => {
        const roleById = new Map()
        const recById = new Map()
        const impactedIds = new Set()
        if (!preview) return { roleById, recById, impactedIds }
        for (const rec of preview.affectedNodes || []) {
          const vr = getVisualRole(rec)
          roleById.set(rec.id, vr)
          recById.set(rec.id, rec)
          impactedIds.add(rec.id)
        }
        return { roleById, recById, impactedIds }
      }, [preview])

      // 0ms Hover multi-hop causal trace
      const hoverTrace = useMemo(() => {
        if (!hoveredNode?.id) return null
        return computeHoverTrace(hoveredNode.id, scopeModels)
      }, [hoveredNode, scopeModels])

      // Search candidates ranked by blast radius in active scope
      const searchCandidates = useMemo(() => {
        if (!graph) return []
        const scopesToCheck = scope === 'all' ? ['host', 'browser'] : [scope]
        const q = searchQuery.trim().toLowerCase()
        const list = []
        for (const sc of scopesToCheck) {
          const model = scopeModels[sc]
          if (!model) continue
          for (const n of model.nodes) {
            if (
              q &&
              !n.packageName.toLowerCase().includes(q) &&
              !shortPkgName(n.packageName).toLowerCase().includes(q)
            ) {
              continue
            }
            const m = model.metricsById.get(n.id)
            list.push({
              id: n.id,
              packageName: n.packageName,
              scope: sc,
              blast: m?.blastCount || 1,
              triggers233: Boolean(m?.triggers233),
              blocker: m?.blockerCount || 0,
            })
          }
        }
        list.sort((a, b) => {
          if (q) {
            const aStarts = shortPkgName(a.packageName).toLowerCase().startsWith(q) ? 0 : 1
            const bStarts = shortPkgName(b.packageName).toLowerCase().startsWith(q) ? 0 : 1
            if (aStarts !== bStarts) return aStarts - bStarts
          }
          return b.blast - a.blast || (b.triggers233 ? 1 : 0) - (a.triggers233 ? 1 : 0) || compareText(a.packageName, b.packageName)
        })
        return list.slice(0, 32)
      }, [graph, scope, scopeModels, searchQuery])

      const searchMatchSet = useMemo(() => {
        const q = searchQuery.trim().toLowerCase()
        if (!q) return null
        const set = new Set()
        for (const c of searchCandidates) set.add(c.id)
        return set
      }, [searchQuery, searchCandidates])

      // Compute spatial world layout (sections -> columns -> exact row coordinates)
      const worldLayout = useMemo(() => {
        const sectionsToShow = scope === 'all' ? ['host', 'browser'] : [scope]
        const sections = []
        const nodePos = new Map() // nodeId -> { scope, colKey, colIndex, idx, xLeft, xRight, yCenter, listTop, listBottom, visible, clampedY }
        const colByKey = new Map()
        const sectionBoundsByScope = new Map()

        let cursorY = 36
        let maxX = 400
        let maxY = 260

        for (const sc of sectionsToShow) {
          const model = scopeModels[sc]
          if (!model) continue

          let secStartY = cursorY
          if (scope === 'all') {
            sections.push({
              kind: 'section-header',
              key: `sec-${sc}`,
              label: sc === 'host' ? `Host 内核拓扑 · ${model.stats.total}` : `Web 客户端拓扑 · ${model.stats.total}`,
              x: 24,
              y: cursorY,
            })
            secStartY += 26
          }

          let colX = 24
          let secMaxBottom = secStartY + 120
          let colIdx = 0

          for (const rawCol of model.columns) {
            const focusSet =
              focusImpactedOnly && previewMaps.impactedIds.size > 0
                ? previewMaps.impactedIds
                : focusImpactedOnly && activeSelectedIds.length > 0
                  ? new Set(activeSelectedIds)
                  : null
            const baseItems = focusSet
              ? rawCol.items.filter((n) => focusSet.has(n.id))
              : rawCol.items
            if (baseItems.length === 0) continue

            // Float pending-change and actively selected/impacted nodes to the top of scrollable columns
            // so pending hot-reloads are never buried off-screen at the bottom of a 98-row column.
            const items =
              pendingResolution.byNodeId.size > 0 || activeSelectedIds.length > 0
                ? [...baseItems].sort((a, b) => {
                    const rank = (node) => {
                      if (pendingResolution.byNodeId.has(node.id)) return 0
                      if (activeSelectedIds.includes(node.id)) return 1
                      const role = previewMaps.roleById.get(node.id)
                      if (role === 'shell-reboot') return 2
                      if (role === 'cascade-restart' || role === 'client-reload') return 3
                      if (role === 'cutover-protected' || role === 'soft-rebound') return 4
                      return 5
                    }
                    return rank(a) - rank(b)
                  })
                : baseItems

            const isExpanded = Boolean(expandedCols[rawCol.key]) || focusImpactedOnly
            const visibleCount = isExpanded ? items.length : Math.min(items.length, MAX_COL_ROWS)
            const listH = visibleCount * ROW_STEP - ROW_GAP
            const listTop = secStartY + COL_HEAD_H + 4
            const listBottom = listTop + listH
            const scrollTop = isExpanded ? 0 : colScrollTops[rawCol.key] || 0

            const colObj = {
              key: rawCol.key,
              scope: sc,
              colIndex: colIdx,
              label: rawCol.label,
              sub: rawCol.sub,
              items,
              totalItems: rawCol.items.length,
              x: colX,
              y: secStartY,
              w: COL_W,
              listTop,
              listBottom,
              listH,
              isExpanded,
              isOverflow: items.length > MAX_COL_ROWS,
              hiddenAbove: 0,
              hiddenBelow: 0,
              hiddenDanger: false,
            }

            sections.push({ kind: 'column', col: colObj })
            colByKey.set(rawCol.key, colObj)

            for (let i = 0; i < items.length; i += 1) {
              const n = items[i]
              const rawY = listTop + i * ROW_STEP + ROW_H / 2 - scrollTop
              const above = rawY < listTop + 4
              const below = rawY > listBottom - 4
              const visible = !above && !below
              const clampedY = above ? listTop + 5 : below ? listBottom - 5 : rawY
              nodePos.set(n.id, {
                scope: sc,
                colKey: rawCol.key,
                colIndex: colIdx,
                idx: i,
                xLeft: colX,
                xRight: colX + COL_W,
                yCenter: rawY,
                clampedY,
                visible,
                above,
                below,
              })
            }

            const colBottom = listBottom + (colObj.isOverflow ? 24 : 8)
            if (colBottom > secMaxBottom) secMaxBottom = colBottom
            if (colX + COL_W + 24 > maxX) maxX = colX + COL_W + 24

            colX += COL_W + COL_GAP
            colIdx += 1
          }

          sectionBoundsByScope.set(sc, { topY: secStartY, bottomY: secMaxBottom })
          cursorY = secMaxBottom + 48
          if (secMaxBottom + 36 > maxY) maxY = secMaxBottom + 36
        }

        // Compute active SVG edges (ONLY during hover OR multi-select — zero idle spaghetti!)
        const svgEdges = []
        const bundleSeen = new Set()
        const activeEdgeSource = hoverTrace
          ? { mode: 'hover', edges: hoverTrace.edges }
          : preview && activeSelectedIds.length > 0
            ? {
                mode: 'select',
                edges: (preview.impactedEdges || [])
                  .filter((e) => e.effect !== 'advisory-hint')
                  .map((e) => {
                    const targetRole = previewMaps.roleById.get(e.from)
                    let kind = 'cascade'
                    if (e.cutGate || e.effect === 'cut-gate-stopped') kind = 'protected'
                    else if (e.effect === 'soft-rebind-only') kind = 'soft'
                    else if (e.effect === 'client-cascade') kind = 'client'
                    else if (targetRole === 'shell-reboot') kind = 'danger'
                    // Note: backend edge.from is consumer, edge.to is provider!
                    return { from: e.to, to: e.from, kind }
                  }),
              }
            : null

        if (activeEdgeSource) {
          // Track hidden impacted nodes per column for clean footer counter
          const countedHidden = new Set()
          const markHidden = (id, isDanger) => {
            if (countedHidden.has(id)) return
            const p = nodePos.get(id)
            if (!p || p.visible) return
            countedHidden.add(id)
            const col = colByKey.get(p.colKey)
            if (!col) return
            if (p.above) col.hiddenAbove += 1
            if (p.below) col.hiddenBelow += 1
            if (isDanger) col.hiddenDanger = true
          }

          for (let i = 0; i < activeEdgeSource.edges.length; i += 1) {
            const e = activeEdgeSource.edges[i]
            const pFrom = nodePos.get(e.from)
            const pTo = nodePos.get(e.to)
            if (!pFrom || !pTo) continue

            if (!pTo.visible) markHidden(e.to, e.kind === 'danger')
            if (!pFrom.visible) markHidden(e.from, e.kind === 'danger')

            // Skip completely off-screen-to-off-screen edges to stay crisp
            if (!pFrom.visible && !pTo.visible) continue

            // Deduplicate edges converging to the same off-screen column fade edge
            if (!pTo.visible || !pFrom.visible) {
              const bKey = `${e.kind}|${pFrom.visible ? e.from : pFrom.colKey + (pFrom.above ? '^' : 'v')}|${pTo.visible ? e.to : pTo.colKey + (pTo.above ? '^' : 'v')}`
              if (bundleSeen.has(bKey)) continue
              bundleSeen.add(bKey)
            }

            const sameCol = pFrom.colKey === pTo.colKey
            const reverseFlow = !sameCol && pFrom.colIndex > pTo.colIndex
            const x1 = sameCol ? pFrom.xRight : reverseFlow ? pFrom.xLeft : pFrom.xRight
            const x2 = sameCol ? pTo.xRight : reverseFlow ? pTo.xRight : pTo.xLeft
            const y1 = pFrom.clampedY
            const y2 = pTo.clampedY
            const partialHidden = !pFrom.visible || !pTo.visible

            const d = buildCurvePath(x1, y1, x2, y2, sameCol, reverseFlow)

            svgEdges.push({
              key: `${e.kind}-${e.from}-${e.to}-${i}`,
              d,
              kind: e.kind,
              partialHidden,
            })
          }
        }

        return {
          sections,
          nodePos,
          colByKey,
          svgEdges,
          bounds: { minX: 16, minY: 6, maxX, maxY },
        }
      }, [scope, scopeModels, focusImpactedOnly, previewMaps, pendingResolution, expandedCols, colScrollTops, hoverTrace, preview, activeSelectedIds])

      // Fit world cleanly into canvas viewport
      const fitToView = useCallback(
        (boundsObj = worldLayout.bounds) => {
          const el = canvasRef.current
          if (!el || !boundsObj) return
          const vw = el.clientWidth || 1200
          const vh = el.clientHeight || 740
          const bw = Math.max(300, boundsObj.maxX - boundsObj.minX)
          const bh = Math.max(220, boundsObj.maxY - boundsObj.minY)
          const padX = 24
          const padY = 18
          const fitScale = clamp(Math.min((vw - padX * 2) / bw, (vh - padY * 2) / bh), 0.52, 1.0)
          const x = Math.round(Math.max(16, (vw - bw * fitScale) / 2 - boundsObj.minX * fitScale))
          const y = Math.round(Math.max(12, Math.min(24, (vh - bh * fitScale) / 2) - boundsObj.minY * fitScale))
          setTransform({ x, y, scale: Number(fitScale.toFixed(3)) })
        },
        [worldLayout.bounds],
      )

      // Auto-fit on scope change, graph load, or focusImpactedOnly toggle
      useEffect(() => {
        if (!graph || !canvasRef.current) return
        const key = `${scope}|${focusImpactedOnly ? 'focus' : 'full'}|${focusImpactedOnly ? activeSelectedIds.join(',') : ''}`
        if (didAutoFitKeyRef.current !== key) {
          didAutoFitKeyRef.current = key
          requestAnimationFrame(() => fitToView(worldLayout.bounds))
        }
      }, [graph, scope, focusImpactedOnly, activeSelectedIds, worldLayout.bounds, fitToView])

      // Scroll a column to reveal a specific node (e.g., from search or backstage jump)
      const revealNode = useCallback(
        (nodeId) => {
          const pos = worldLayout.nodePos.get(nodeId)
          if (!pos) return
          const scroller = scrollerMapRef.current.get(pos.colKey)
          if (scroller) {
            const targetTop = Math.max(0, pos.idx * ROW_STEP - scroller.clientHeight * 0.35)
            scroller.scrollTo({ top: targetTop, behavior: 'smooth' })
          }
        },
        [worldLayout.nodePos],
      )

      // Toggle node in multi-select change set
      const toggleSelectNode = useCallback((nodeId) => {
        setSelectedIds((prev) => (prev.includes(nodeId) ? prev.filter((x) => x !== nodeId) : [...prev, nodeId]))
        setApplyReceipt(null)
        setApplyPopOpen(false)
      }, [])

      const setSingleSelectNode = useCallback((nodeId) => {
        const sc = nodeId.startsWith('browser:') ? 'browser' : 'host'
        setScope((prev) => (prev === 'all' || prev === sc ? prev : sc))
        setSelectedIds([nodeId])
        setApplyReceipt(null)
        setApplyPopOpen(false)
      }, [])

      // Canvas pan & zoom
      const handleCanvasPointerDown = useCallback((e) => {
        if (e.button !== 0) return
        if (e.target.closest('button, input, .kc-node-popover, .kc-bs-drawer, .kc-apply-pop')) return
        panDragRef.current = {
          startX: e.clientX,
          startY: e.clientY,
          origX: transformRef.current.x,
          origY: transformRef.current.y,
          moved: false,
        }
        setIsPanning(true)
      }, [])

      const handleCanvasPointerMove = useCallback((e) => {
        const drag = panDragRef.current
        if (!drag) return
        const dx = e.clientX - drag.startX
        const dy = e.clientY - drag.startY
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true
        setTransform((prev) => ({ ...prev, x: drag.origX + dx, y: drag.origY + dy }))
      }, [])

      const handleCanvasPointerUp = useCallback(() => {
        const drag = panDragRef.current
        panDragRef.current = null
        setIsPanning(false)
        if (drag && !drag.moved) {
          setDetailNodeId(null)
          setSearchOpen(false)
          setApplyPopOpen(false)
        }
      }, [])

      const handleCanvasWheel = useCallback((e) => {
        const el = canvasRef.current
        if (!el) return
        e.preventDefault()
        const rect = el.getBoundingClientRect()
        const cx = e.clientX - rect.left
        const cy = e.clientY - rect.top
        const factor = e.deltaY < 0 ? 1.09 : 1 / 1.09
        setTransform((prev) => {
          const nextScale = clamp(prev.scale * factor, MIN_SCALE, MAX_SCALE)
          const ratio = nextScale / prev.scale
          return {
            x: cx - (cx - prev.x) * ratio,
            y: cy - (cy - prev.y) * ratio,
            scale: Number(nextScale.toFixed(3)),
          }
        })
      }, [])

      const zoomBy = useCallback((factor) => {
        const el = canvasRef.current
        if (!el) return
        const cx = el.clientWidth / 2
        const cy = el.clientHeight / 2
        setTransform((prev) => {
          const nextScale = clamp(prev.scale * factor, MIN_SCALE, MAX_SCALE)
          const ratio = nextScale / prev.scale
          return {
            x: cx - (cx - prev.x) * ratio,
            y: cy - (cy - prev.y) * ratio,
            scale: Number(nextScale.toFixed(3)),
          }
        })
      }, [])

      const showProbeReceipt = useCallback((receipt) => {
        setProbeReceipt(receipt)
        setProbeToastVisible(true)
        if (probeToastTimerRef.current) clearTimeout(probeToastTimerRef.current)
        if (receipt?.ok) {
          probeToastTimerRef.current = setTimeout(() => {
            setProbeToastVisible(false)
            probeToastTimerRef.current = null
          }, 5500)
        }
      }, [])

      // Apply Confirmation Gate (strictly sends uiSessionToken + real pending planId or selectedChangeIds)
      const submitApply = useCallback(
        async (selectedChangeIds = null) => {
          const explicitSubset = Array.isArray(selectedChangeIds) && selectedChangeIds.length > 0
            ? selectedChangeIds
            : null
          setApplyBusy(true)
          setApplyReceipt(null)
          try {
            let token = uiToken
            if (!token) {
              const sRes = await fetch('/api/dsh-kernel-console.session', { credentials: 'same-origin' })
              const sJson = await sRes.json().catch(() => null)
              token = sRes.headers.get(UI_TOKEN_HEADER) || sJson?.uiSessionToken || ''
              if (token) setUiToken(token)
            }
            const res = await fetch('/api/dsh-kernel-console.apply', {
              method: 'POST',
              credentials: 'same-origin',
              headers: {
                'content-type': 'application/json',
                ...(token ? { [UI_TOKEN_HEADER]: token } : {}),
              },
              body: JSON.stringify({
                planId: pendingPlan?.planId || null,
                ...(explicitSubset ? { selectedChangeIds: explicitSubset } : {}),
                previewId: pendingPlan?.planId || `preview-${Date.now()}`,
                changedIds: pendingChanges.map((c) => c.target),
                scope,
                decisions,
              }),
            })
            const json = await res.json().catch(() => ({}))
            if (res.ok && json.ok) {
              const rec = json.receipt || {}
              const remaining = Array.isArray(json.pendingChanges) ? json.pendingChanges.length : 0
              const remainNote = remaining > 0 ? ` · 剩余挂起 ${remaining} 项` : ''
              if (rec.status === 'rebooting-233') {
                setApplyReceipt({
                  ok: true,
                  text: json.rolloutTriggered
                    ? `已写入续话检查点，正在启动蓝绿滚动 (${rec.planId || ''})...`
                    : `已写入续话检查点，正在重启进程续跑 (${rec.planId || ''})...`,
                })
              } else if (rec.mode === 'slot-cutover') {
                const cuts = (rec.cutovers || [])
                  .map((c) => `${c.service} g${c.previousGenerationId ?? 0}→g${c.nextGenerationId}`)
                  .join('、')
                const kept = (rec.protectedConsumers || []).length
                const msg = `热切已完成${cuts ? ` · ${cuts}` : ''} · 零重启保活 ${kept} 项${remainNote}`
                if (remaining === 0) {
                  setSelectedIds([])
                  setFocusImpactedOnly(false)
                  setApplyPopOpen(false)
                  setApplyReceipt(null)
                  showProbeReceipt({ ok: true, text: msg })
                } else {
                  const nextPendingNodes = resolvePendingChangesToNodes(json.pendingChanges || [], graph?.nodes || []).nodeIds
                  setSelectedIds(nextPendingNodes)
                  setApplyReceipt({ ok: true, text: msg })
                }
                refreshSession()
              } else {
                const msg = `已应用变更 (${rec.mode || 'applied'})${remainNote}`
                if (remaining === 0) {
                  setSelectedIds([])
                  setFocusImpactedOnly(false)
                  setApplyPopOpen(false)
                  setApplyReceipt(null)
                  showProbeReceipt({ ok: true, text: msg })
                } else {
                  const nextPendingNodes = resolvePendingChangesToNodes(json.pendingChanges || [], graph?.nodes || []).nodeIds
                  setSelectedIds(nextPendingNodes)
                  setApplyReceipt({ ok: true, text: msg })
                }
                refreshSession()
              }
            } else if (res.status === 501 && json.dryRunOnly) {
              setApplyReceipt({
                ok: true,
                text: '已校验确认通道 · 当前版本为只读预览，未执行真实内核重启。',
              })
            } else {
              setApplyReceipt({
                ok: false,
                text: json.error?.message || `请求未通过 (${res.status})`,
              })
            }
          } catch (err) {
            setApplyReceipt({
              ok: false,
              text: err instanceof Error ? err.message : String(err),
            })
          } finally {
            setApplyBusy(false)
          }
        },
        [uiToken, pendingPlan, pendingChanges, scope, decisions, refreshSession, graph, showProbeReceipt],
      )

      const reloadSelectedHostNodes = useCallback(
        async (nodeIds) => {
          const targets = (Array.isArray(nodeIds) ? nodeIds : []).filter((id) =>
            String(id).startsWith('host:'),
          )
          if (targets.length === 0) return
          setReloadBusy(true)
          try {
            let token = uiToken
            if (!token) {
              const sRes = await fetch('/api/dsh-kernel-console.session', { credentials: 'same-origin' })
              const sJson = await sRes.json().catch(() => null)
              token = sRes.headers.get(UI_TOKEN_HEADER) || sJson?.uiSessionToken || ''
              if (token) setUiToken(token)
            }
            const res = await fetch('/api/dsh-kernel-console.reload', {
              method: 'POST',
              credentials: 'same-origin',
              headers: {
                'content-type': 'application/json',
                ...(token ? { [UI_TOKEN_HEADER]: token } : {}),
              },
              body: JSON.stringify({ nodeIds: targets }),
            })
            const json = await res.json().catch(() => ({}))
            captureToken(res, json)
            if (res.ok && json.ok) {
              const appliedN = Array.isArray(json.appliedPendingIds) ? json.appliedPendingIds.length : 0
              const reloadedN = Array.isArray(json.reloadedEntries) ? json.reloadedEntries.length : 0
              const parts = []
              if (appliedN > 0) parts.push(`热更待生效 ${appliedN} 项`)
              if (reloadedN > 0) parts.push(`原地重载 ${reloadedN} 个插件`)
              setSelectedIds([])
              setFocusImpactedOnly(false)
              setApplyPopOpen(false)
              showProbeReceipt({
                ok: true,
                text: `已完成：${parts.join(' · ') || '重载已生效'}（不换进程、不断旧会话）`,
              })
              refreshSession()
            } else {
              showProbeReceipt({
                ok: false,
                text: json.error?.message || `重载失败 (${res.status})`,
              })
            }
          } catch (err) {
            showProbeReceipt({
              ok: false,
              text: err instanceof Error ? err.message : String(err),
            })
          } finally {
            setReloadBusy(false)
          }
        },
        [uiToken, captureToken, showProbeReceipt, refreshSession],
      )

      const updatePolicy = useCallback(
        async (patch) => {
          const reqSeq = ++sessionReqSeqRef.current
          setPolicyBusy(true)
          setPolicyError('')
          try {
            let token = uiToken
            if (!token) {
              const sRes = await fetch('/api/dsh-kernel-console.session', { credentials: 'same-origin' })
              const sJson = await sRes.json().catch(() => null)
              token = sRes.headers.get(UI_TOKEN_HEADER) || sJson?.uiSessionToken || ''
              if (token) setUiToken(token)
            }
            const res = await fetch('/api/dsh-kernel-console.policy', {
              method: 'POST',
              credentials: 'same-origin',
              headers: {
                'content-type': 'application/json',
                ...(token ? { [UI_TOKEN_HEADER]: token } : {}),
              },
              body: JSON.stringify({ policy: patch }),
            })
            const json = await res.json().catch(() => ({}))
            captureToken(res, json)
            if (res.ok && json.ok && json.policy) {
              if (reqSeq >= sessionReqSeqRef.current) {
                setPolicy(json.policy)
                probeOnOpenRef.current = json.policy.probe?.onOpenAndRefresh !== false
                setSession((prev) => (prev ? { ...prev, policy: json.policy } : prev))
                if ('lastAutoReload' in json) setLastAutoReload(json.lastAutoReload || null)
              }
              try {
                window.localStorage.setItem(
                  'dsh.kernelConsole.probeOnOpen',
                  json.policy.probe?.onOpenAndRefresh === false ? '0' : '1',
                )
              } catch {
                // ignore storage errors
              }
            } else {
              setPolicyError(json.error?.message || `保存策略失败 (${res.status})`)
            }
          } catch (err) {
            setPolicyError(err instanceof Error ? err.message : String(err))
          } finally {
            setPolicyBusy(false)
          }
        },
        [uiToken, captureToken],
      )

      const triggerProbe = useCallback(async () => {
        const reqSeq = ++sessionReqSeqRef.current
        setProbeBusy(true)
        setProbeReceipt(null)
        try {
          const res = await fetch('/api/dsh-kernel-console.probe', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
          const json = await res.json().catch(() => ({}))
          captureToken(res, json)
          if (res.ok && json.ok) {
            if (reqSeq >= sessionReqSeqRef.current) {
              setSession((prev) =>
                prev
                  ? {
                      ...prev,
                      pendingChanges: json.pendingChanges || [],
                      pendingPlan: json.pendingPlan || null,
                      liveSlots: json.liveSlots || prev.liveSlots,
                      liveSlotServices: json.liveSlotServices || prev.liveSlotServices,
                    }
                  : prev,
              )
              setRuntimeObservation((prev) =>
                prev
                  ? {
                      ...prev,
                      slots: json.liveSlots || prev.slots,
                      liveSlotServices: json.liveSlotServices || prev.liveSlotServices,
                      pendingChanges: json.pendingChanges || [],
                      pendingPlan: json.pendingPlan || null,
                    }
                  : prev,
              )
            }
            if (!json.supported) {
              setProbeNeedsBlueGreen(true)
              showProbeReceipt({
                ok: false,
                text: '当前旧代际的 HMR 尚未支持主动探测，请点击「蓝绿滚动」切入新进程。',
              })
            } else {
              setProbeNeedsBlueGreen(false)
              const p = json.probe || {}
              const newly = Array.isArray(p.newlyRecordedUrls) ? p.newlyRecordedUrls.length : 0
              const totalPending = Array.isArray(json.pendingChanges) ? json.pendingChanges.length : 0
              const ms = typeof p.durationMs === 'number' ? p.durationMs : 0
              showProbeReceipt({
                ok: true,
                text:
                  newly > 0
                    ? `已扫 ${p.scannedCount ?? 0} 个模块 (${ms}ms)：新发现 ${newly} 个文件变更，共待生效 ${totalPending} 项`
                    : `已扫 ${p.scannedCount ?? 0} 个模块 (${ms}ms)：无新增变更，当前待生效 ${totalPending} 项`,
              })
            }
          } else {
            if (res.status === 404) setProbeNeedsBlueGreen(true)
            showProbeReceipt({
              ok: false,
              text:
                res.status === 404
                  ? '当前旧代际尚未加载探测接口，请点击「蓝绿滚动」切入新进程。'
                  : json.error?.message || `探测失败 (${res.status})`,
            })
          }
        } catch (err) {
          showProbeReceipt({
            ok: false,
            text: err instanceof Error ? err.message : String(err),
          })
        } finally {
          setProbeBusy(false)
        }
      }, [captureToken, showProbeReceipt])

      const triggerRollout = useCallback(async () => {
        setRolloutBusy(true)
        setRolloutReceipt(null)
        try {
          let token = uiToken
          if (!token) {
            const sRes = await fetch('/api/dsh-kernel-console.session', { credentials: 'same-origin' })
            const sJson = await sRes.json().catch(() => null)
            token = sRes.headers.get(UI_TOKEN_HEADER) || sJson?.uiSessionToken || ''
            if (token) setUiToken(token)
          }
          const res = await fetch('/api/dsh-kernel-console.rollout', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/json',
              ...(token ? { [UI_TOKEN_HEADER]: token } : {}),
            },
            body: JSON.stringify({
              reason: 'manual-blue-green-rollout',
            }),
          })
          const json = await res.json().catch(() => ({}))
          if (res.ok && json.ok && json.rollout) {
            setProbeNeedsBlueGreen(false)
            const armed = Array.isArray(json.rollout.armedDrainingGenerations)
              ? json.rollout.armedDrainingGenerations
              : []
            const prevArmed = armed.find((g) => g && g.genId === json.rollout.previousGenId) || null
            const olderArmed = armed.filter((g) => g && g.genId !== json.rollout.previousGenId)
            const prevText =
              prevArmed || json.rollout.drainPolicy === 'timed'
                ? `旧进程 Gen #${json.rollout.previousGenId} 已进入限时关闭`
                : json.rollout.drainPolicy === 'erlang'
                  ? `旧进程不限时等待在跑会话完成后空闲退出`
                  : `旧进程正在排空退出`
            const olderText =
              olderArmed.length > 0
                ? `，更老代际 ${olderArmed.map((g) => `Gen #${g.genId}`).join('、')} 已进入限时关闭`
                : ''
            setRolloutReceipt({
              ok: true,
              text: `蓝绿滚动完成：新进程 Gen #${json.rollout.activeGenId} (PID ${json.rollout.activePid}) 已接管新流量，${prevText}${olderText}`,
            })
            refreshSession()
          } else {
            setRolloutReceipt({
              ok: false,
              text: json.error?.message || `蓝绿滚动失败 (${res.status})`,
            })
          }
        } catch (err) {
          setRolloutReceipt({
            ok: false,
            text: err instanceof Error ? err.message : String(err),
          })
        } finally {
          setRolloutBusy(false)
        }
      }, [uiToken, refreshSession])

      // Overview summary stats for active scope
      const overviewStats = useMemo(() => {
        if (scope === 'host' && scopeModels.host) return scopeModels.host.stats
        if (scope === 'browser' && scopeModels.browser) return scopeModels.browser.stats
        if (scopeModels.host && scopeModels.browser) {
          return {
            total: scopeModels.host.stats.total + scopeModels.browser.stats.total,
            hubCount: scopeModels.host.stats.hubCount + scopeModels.browser.stats.hubCount,
            trigger233Count: scopeModels.host.stats.trigger233Count + scopeModels.browser.stats.trigger233Count,
            maxBlast: Math.max(scopeModels.host.stats.maxBlast, scopeModels.browser.stats.maxBlast),
          }
        }
        return null
      }, [scope, scopeModels])

      const jointVerdict = useMemo(
        () => formatJointVerdict(preview, activeSelectedIds.length),
        [preview, activeSelectedIds.length],
      )
      const pendingShellDanger = pendingPlan?.mode === 'shell-reboot-233'
      const pendingIsSlotCutover = pendingPlan?.mode === 'slot-cutover'
      const blueGreenReasons = useMemo(() => {
        const list = []
        const seen = new Set()
        const pushReason = (item) => {
          if (!item || !item.code || seen.has(item.code)) return
          seen.add(item.code)
          list.push(item)
        }
        const serverReasons = session?.blueGreenNeeded?.reasons
        if (Array.isArray(serverReasons)) {
          for (const r of serverReasons) pushReason(r)
        }
        const shellTriggers = preview?.shellRebootTriggers || pendingPlan?.shellRebootTriggers || []
        if ((pendingShellDanger || (pendingChanges.length > 0 && shellTriggers.length > 0)) && !seen.has('shell-boundary')) {
          const names = (shellTriggers.length > 0 ? shellTriggers : pendingChanges.map((c) => c.target))
            .map((x) => shortPkgName(String(x)))
            .filter(Boolean)
          pushReason({
            code: 'shell-boundary',
            title: '改动触及底层核心',
            detail:
              names.length > 0
                ? `涉及 ${names.join('、')}，单进程内无法代际热切，需蓝绿滚动拉起新进程生效。`
                : '当前改动超出单进程热切边界，需蓝绿滚动拉起新进程生效。',
          })
        }
        if (Array.isArray(session?.failedEntries) && session.failedEntries.length > 0 && !seen.has('failed-entries')) {
          pushReason({
            code: 'failed-entries',
            title: `当前进程存在 ${session.failedEntries.length} 个启动失败模块`,
            detail: `失败项：${session.failedEntries.join('、')}，建议通过蓝绿滚动拉起干净的新进程恢复。`,
          })
        }
        if (probeNeedsBlueGreen) {
          pushReason({
            code: 'legacy-gen',
            title: '当前运行中的旧代际缺少新内核能力',
            detail: '旧代际尚未加载最新探测/核心代码，需通过蓝绿滚动切入新进程。',
          })
        }
        return list
      }, [session, preview, pendingPlan, pendingChanges, pendingShellDanger, probeNeedsBlueGreen])

      const needsBlueGreen = blueGreenReasons.length > 0
      const hasBackstageAlert =
        needsBlueGreen ||
        (preview?.counts?.blockerPenetrationsInClosure || 0) > 0 ||
        (graph?.stats?.multiProviderServiceCount || 0) > 0

      // Project pending HMR changes onto the spatial canvas to visualize exact blast radius
      const projectPendingBlastRadius = useCallback(
        (enableFocus = false) => {
          const ids = pendingResolution.nodeIds
          if (!ids.length) return
          const hasHost = ids.some((id) => id.startsWith('host:'))
          const hasBrowser = ids.some((id) => id.startsWith('browser:'))
          if (hasHost && hasBrowser) setScope('all')
          else if (hasBrowser && !hasHost) setScope('browser')
          else if (hasHost && !hasBrowser && scope === 'browser') setScope('host')
          setHoveredNode(null)
          setDetailNodeId(null)
          setSelectedIds((prev) =>
            prev.length === ids.length && ids.every((id, i) => prev[i] === id) ? prev : ids,
          )
          if (enableFocus) setFocusImpactedOnly(true)
        },
        [pendingResolution.nodeIds, scope],
      )

      // Consequence sentence for pending change confirm popover
      const confirmSentence = useMemo(() => {
        if (needsBlueGreen) {
          return session?.gatewayEnabled
            ? '确认后将执行「蓝绿滚动」：拉起全新进程加载最新代码（不阻碍新会话启动），旧进程不限时等待在跑会话完成后空闲退出，仅第三代出现时才对更老代际启动限时关闭。'
            : '改动触及底层核心，当前为单进程模式，确认后将写入续话检查点并重启进程。'
        }
        if (!pendingChanges.length) return ''
        const previewCounts = preview?.counts || null
        if (pendingIsSlotCutover || (previewCounts && previewCounts.cutoverProtected > 0)) {
          const slots = (pendingPlan?.cutoverSlots || []).map((s) => s.service).join(' / ')
          const kept = previewCounts?.cutoverProtected ?? (pendingPlan?.protectedConsumers || []).length
          return `进程内代际热切（${slots || 'slot'}）：不换进程、不中断旧会话，${kept} 个下游消费方零重启保活。`
        }
        const restarts =
          previewCounts?.restartClosureTotal ??
          ((pendingPlan?.restartedEntries || []).length || pendingChanges.length)
        const soft = previewCounts?.softRebound || 0
        if (restarts <= pendingChanges.length && soft === 0) {
          return `安全进程内热替换：仅原地重载这 ${restarts} 个模块，零下游级联、不换进程、不中断旧会话。`
        }
        return `将在当前进程内原地重载 ${restarts} 个受影响模块${soft > 0 ? `（另有 ${soft} 处软依赖重挂）` : ''}，无需蓝绿滚动，爆破链路已在左侧画布标出。`
      }, [needsBlueGreen, session?.gatewayEnabled, pendingChanges, pendingPlan, pendingIsSlotCutover, preview])

      // Render a uniform 28px module row inside a topological column
      const renderModuleRow = useCallback(
        (node, model) => {
          const m = model.metricsById.get(node.id)
          if (!m) return null
          const isSelected = activeSelectedIds.includes(node.id)
          const isPendingNode = pendingResolution.byNodeId.has(node.id)
          const isDetail = detailNodeId === node.id
          const overlapCount = overlapCountById.get(node.id) || 0
          const isSearchMatch = searchMatchSet && searchMatchSet.has(node.id)

          // Visual state precedence: Hover Trace > Active Multi-Select Preview > Calm Panorama
          let stateCls = ''
          let isDimmed = false
          let dotCls = 'dot-leaf'

          if (hoverTrace) {
            if (hoverTrace.focusId === node.id) {
              stateCls = isSelected ? 'state-changed' : 'state-focus'
              dotCls = isSelected ? 'dot-changed' : m.triggers233 ? 'dot-danger' : 'dot-high'
            } else if (hoverTrace.upstreamNodes.has(node.id)) {
              stateCls = 'state-upstream'
              dotCls = 'dot-upstream'
            } else if (hoverTrace.downstreamNodes.has(node.id)) {
              if (node.shellRebootReason) {
                stateCls = 'state-shell-reboot'
                dotCls = 'dot-direct-233'
              } else {
                stateCls = hoverTrace.onShellPath.has(node.id) ? 'state-shell-reboot' : 'state-cascade'
                dotCls = hoverTrace.onShellPath.has(node.id) ? 'dot-danger' : 'dot-high'
              }
            } else if (hoverTrace.protectedNodes?.has(node.id)) {
              stateCls = 'state-protected'
              dotCls = 'dot-protected'
            } else if (hoverTrace.softNodes.has(node.id)) {
              stateCls = 'state-soft'
              dotCls = 'dot-soft'
            } else {
              isDimmed = true
              dotCls = m.isDirect233
                ? 'dot-direct-233'
                : m.liveSlotNames?.length
                  ? 'dot-live-slot'
                  : m.blastCount > 1
                    ? 'dot-mid'
                    : 'dot-leaf'
            }
          } else if (activeSelectedIds.length > 0 && preview) {
            const role = previewMaps.roleById.get(node.id)
            if (isSelected) {
              stateCls = 'state-changed'
              dotCls = 'dot-changed'
            } else if (role === 'shell-reboot') {
              stateCls = 'state-shell-reboot'
              dotCls = 'dot-direct-233'
            } else if (role === 'cascade-restart') {
              stateCls = 'state-cascade'
              dotCls = 'dot-high'
            } else if (role === 'client-reload') {
              stateCls = 'state-client-reload'
              dotCls = 'dot-external'
            } else if (role === 'cutover-protected') {
              stateCls = 'state-protected'
              dotCls = 'dot-protected'
            } else if (role === 'soft-rebound') {
              stateCls = 'state-soft'
              dotCls = 'dot-soft'
            } else {
              isDimmed = !isSearchMatch
              dotCls = m.isDirect233 ? 'dot-direct-233' : m.blastCount > 1 ? 'dot-mid' : 'dot-leaf'
            }
          } else {
            // Calm Overview encoding: blast radius + live Activation Slot + 233 + external origin
            if (searchMatchSet && !isSearchMatch) isDimmed = true
            if (m.isDirect233) dotCls = 'dot-direct-233'
            else if (m.liveSlotNames?.length) dotCls = 'dot-live-slot'
            else if (m.triggers233) dotCls = 'dot-danger'
            else if (m.blastCount >= 10) dotCls = 'dot-high'
            else if (m.blastCount > 1) dotCls = 'dot-mid'
            else if (m.isExternal) dotCls = 'dot-external'
            else dotCls = 'dot-leaf'
          }

          const liveSlotBadge =
            m.liveSlotNames && m.liveSlotNames.length > 0
              ? (() => {
                  const first = liveSlotByName.get(m.liveSlotNames[0])
                  const gen = first?.generationId ?? 1
                  const title = m.liveSlotNames
                    .map((sn) => {
                      const info = liveSlotByName.get(sn)
                      return `Activation Slot: ${sn} · g${info?.generationId ?? 1} · 保活 ${info?.consumerCount ?? 0} 消费方`
                    })
                    .join('\n')
                  return { text: `g${gen}`, title }
                })()
              : null

          // Proportional sqrt-scaled blast heat underlay (visible in overview; quiet during active dim)
          const heatPct =
            m.blastCount <= 1
              ? 0
              : Math.min(100, Math.max(14, Math.round((Math.sqrt(m.blastCount) / Math.sqrt(Math.max(2, model.stats.maxBlast))) * 100)))
          const heatTone = m.triggers233 ? 'tone-danger' : m.blastCount >= 10 ? 'tone-high' : 'tone-mid'

          const blastTone = m.triggers233
            ? 'tone-danger'
            : m.blastCount >= 10
              ? 'tone-high'
              : m.blastCount > 1
                ? 'tone-mid'
                : m.softCount > 0
                  ? 'tone-soft'
                  : 'tone-leaf'
          const blastText =
            m.blastCount > 1 ? String(m.blastCount) : m.softCount > 0 ? `~${m.softCount}` : '1'

          return h(
            'div',
            {
              key: node.id,
              'data-node-id': node.id,
              className: [
                'kc-row',
                stateCls,
                isPendingNode && !stateCls ? 'is-pending-change' : '',
                isDimmed ? 'is-dimmed' : '',
                isSearchMatch ? 'is-search-match' : '',
                isDetail ? 'is-detail-open' : '',
              ]
                .filter(Boolean)
                .join(' '),
              onClick: (e) => {
                e.stopPropagation()
                toggleSelectNode(node.id)
              },
              onContextMenu: (e) => {
                e.preventDefault()
                e.stopPropagation()
                setDetailNodeId((prev) => (prev === node.id ? null : node.id))
              },
              onMouseEnter: (e) => {
                const canvasRect = canvasRef.current?.getBoundingClientRect()
                const rowRect = e.currentTarget.getBoundingClientRect()
                if (canvasRect) {
                  setHoveredNode({
                    id: node.id,
                    screenLeft: rowRect.left - canvasRect.left,
                    screenWidth: rowRect.width,
                    screenTop: rowRect.top - canvasRect.top,
                    screenBottom: rowRect.bottom - canvasRect.top,
                  })
                }
              },
              onMouseLeave: () => {
                setHoveredNode((prev) => (prev?.id === node.id ? null : prev))
              },
            },
            heatPct > 0 &&
              !stateCls &&
              h('span', {
                className: `kc-row-heat ${heatTone}`,
                style: { width: `${heatPct}%` },
              }),
            h('span', { className: `kc-row-dot ${dotCls}` }),
            h('span', { className: 'kc-row-name' }, shortPkgName(node.packageName)),
            h(
              'span',
              { className: 'kc-row-marks' },
              isPendingNode &&
                h(
                  'span',
                  {
                    className: 'kc-mark-pending',
                    title: (pendingResolution.byNodeId.get(node.id) || [])
                      .flatMap((e) => e.relFiles)
                      .join('\n') || '待生效热更新',
                  },
                  '待生效',
                ),
              overlapCount >= 2 &&
                !hoverTrace &&
                h('span', { className: 'kc-mark-overlap', title: `被 ${overlapCount} 个已选源头共同波及` }, `×${overlapCount}`),
              liveSlotBadge &&
                h('span', { className: 'kc-mark-slot', title: liveSlotBadge.title }, liveSlotBadge.text),
              m.triggers233 &&
                h(
                  'span',
                  {
                    className: `kc-mark-233 ${m.isDirect233 ? 'is-direct' : ''}`,
                    title: m.isDirect233
                      ? '底层核心模块：改它需要蓝绿滚动拉起新进程'
                      : '会波及底层核心：改它需要蓝绿滚动拉起新进程',
                  },
                  '蓝绿',
                ),
              h('span', { className: `kc-mark-blast ${blastTone}` }, blastText),
              h(
                'button',
                {
                  type: 'button',
                  className: 'kc-row-more-btn',
                  title: '查看模块详情',
                  onClick: (e) => {
                    e.stopPropagation()
                    setDetailNodeId((prev) => (prev === node.id ? null : node.id))
                  },
                },
                '⋯',
              ),
            ),
          )
        },
        [activeSelectedIds, pendingResolution, detailNodeId, overlapCountById, searchMatchSet, hoverTrace, preview, previewMaps, toggleSelectNode],
      )

      // Hovered floating summary data
      const hoverTipData = useMemo(() => {
        if (!hoveredNode?.id) return null
        const n = nodeById.get(hoveredNode.id)
        if (!n) return null
        const model = scopeModels[n.scope]
        const m = model?.metricsById?.get(n.id)
        if (!m) return null
        return { node: n, metrics: m, isSelected: activeSelectedIds.includes(n.id) }
      }, [hoveredNode, nodeById, scopeModels, activeSelectedIds])

      const svgWidth = Math.max(900, worldLayout.bounds.maxX + 100)
      const svgHeight = Math.max(540, worldLayout.bounds.maxY + 100)
      const visibleChips = activeSelectedIds.slice(0, 3)
      const hiddenChipCount = Math.max(0, activeSelectedIds.length - visibleChips.length)

      return h(
        'div',
        { className: 'dsh-kc-v3' },

        // ==== SINGLE SLIM TOP STRIP (44px, ZERO PROPAGANDA TOGGLE) ====
        h(
          'div',
          { className: 'kc-topbar' },
          // Left: Search + Active Multi-Select Chips
          h(
            'div',
            { className: 'kc-topbar-left' },
            h(
              'div',
              {
                className: 'kc-search-shell',
                onClick: () => {
                  searchInputRef.current?.focus()
                  setSearchOpen(true)
                },
              },
              visibleChips.map((id) =>
                h(
                  'span',
                  { key: id, className: 'kc-target-chip', title: id },
                  h('span', null, shortNodeId(id)),
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: (e) => {
                        e.stopPropagation()
                        toggleSelectNode(id)
                      },
                      title: '移出变更集',
                    },
                    '×',
                  ),
                ),
              ),
              hiddenChipCount > 0 && h('span', { className: 'kc-chip-more' }, `+${hiddenChipCount}`),
              h('input', {
                ref: searchInputRef,
                type: 'text',
                className: 'kc-search-input',
                placeholder: activeSelectedIds.length ? '+ 叠加模块' : '搜索模块定位或点选叠加 (/)',
                value: searchQuery,
                onFocus: () => setSearchOpen(true),
                onChange: (e) => {
                  setSearchQuery(e.target.value)
                  setSearchOpen(true)
                },
              }),
            ),

            searchOpen &&
              h(
                'div',
                {
                  className: 'kc-search-dropdown',
                  onClick: (e) => e.stopPropagation(),
                  onWheel: (e) => e.stopPropagation(),
                },
                searchCandidates.length === 0
                  ? h('div', { style: { padding: '8px 10px', color: 'var(--kc-text-3)', fontSize: 12 } }, '无匹配模块')
                  : searchCandidates.map((item) => {
                      const active = activeSelectedIds.includes(item.id)
                      return h(
                        'button',
                        {
                          key: item.id,
                          type: 'button',
                          className: `kc-dd-item ${active ? 'is-selected' : ''}`,
                          onClick: () => {
                            toggleSelectNode(item.id)
                            setSearchQuery('')
                            setSearchOpen(false)
                            revealNode(item.id)
                          },
                        },
                        h(
                          'span',
                          { className: 'kc-dd-name' },
                          scope === 'all'
                            ? `[${item.scope === 'browser' ? 'Web' : 'Host'}] ${shortPkgName(item.packageName)}`
                            : shortPkgName(item.packageName),
                        ),
                        h(
                          'span',
                          { className: 'kc-dd-meta' },
                          item.triggers233 && h('span', { style: { color: 'var(--kc-red)', fontWeight: 700 } }, '需蓝绿'),
                          h(
                            'span',
                            { style: { color: item.blast > 1 ? 'var(--kc-orange)' : 'var(--kc-text-3)' } },
                            item.blast > 1 ? `牵连 ${item.blast}` : '独立',
                          ),
                        ),
                      )
                    }),
              ),
          ),

          // Center: Panorama Facts (idle) OR Joint Multi-Select Verdict + Focus Toggle
          h(
            'div',
            { className: 'kc-topbar-center' },
            jointVerdict
              ? h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: `kc-verdict tone-${jointVerdict.tone}` },
                    h('span', { className: 'kc-verdict-dot' }),
                    h('span', null, jointVerdict.text),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: `kc-focus-toggle ${focusImpactedOnly ? 'is-active' : ''}`,
                      onClick: () => setFocusImpactedOnly((prev) => !prev),
                      title: '收拢无关模块，仅看联合影响链路',
                    },
                    '仅看影响',
                  ),
                  Boolean(session?.applyEnabled) &&
                    activeSelectedIds.some((id) => id.startsWith('host:')) &&
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'kc-focus-toggle',
                        disabled: reloadBusy,
                        onClick: () => reloadSelectedHostNodes(activeSelectedIds),
                        title: '原地热重载当前选中的 Host 模块（有磁盘改动则加载新代码，无改动则原子重载插件实例；触及底层核心会自动拦截并提示改用蓝绿滚动）',
                      },
                      reloadBusy
                        ? '重载中...'
                        : `重载已选 (${activeSelectedIds.filter((id) => id.startsWith('host:')).length})`,
                    ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'kc-clear-btn',
                      onClick: () => {
                        setSelectedIds([])
                        setFocusImpactedOnly(false)
                        setApplyPopOpen(false)
                        setApplyReceipt(null)
                      },
                    },
                    '清除',
                  ),
                )
              : overviewStats &&
                  h(
                    'div',
                    { className: 'kc-overview-readout' },
                    h('span', { title: '当前视图下的模块总数' }, h('strong', null, String(overviewStats.total)), ' 个模块'),
                    h('span', { className: 'kc-overview-sep' }, '·'),
                    h(
                      'span',
                      { title: '被其它模块依赖，改它时会顺带重载下游关联模块' },
                      h('strong', null, String(overviewStats.hubCount)),
                      ' 个有牵连',
                    ),
                    h('span', { className: 'kc-overview-sep' }, '·'),
                    h(
                      'span',
                      {
                        style: { color: overviewStats.trigger233Count > 0 ? 'var(--kc-red)' : undefined },
                        title: '属于或牵连底层核心，单进程无法热切，改它需要蓝绿滚动拉起新进程',
                      },
                      h('strong', { style: { color: 'inherit' } }, String(overviewStats.trigger233Count)),
                      ' 个需蓝绿滚动',
                    ),
                  ),
          ),

          // Right: Scope Switch (Host / Web / 全) + Probe + Settings Gear + Backstage Drawer + Confirm Action
          h(
            'div',
            { className: 'kc-topbar-right' },
            h(
              'div',
              { className: 'kc-scope-switch', role: 'tablist', title: '拓扑作用域' },
              [
                ['host', 'Host'],
                ['browser', 'Web'],
                ['all', '全'],
              ].map(([val, lbl]) =>
                h(
                  'button',
                  {
                    key: val,
                    type: 'button',
                    className: `kc-scope-btn ${scope === val ? 'is-active' : ''}`,
                    onClick: () => {
                      setScope(val)
                      setHoveredNode(null)
                    },
                  },
                  lbl,
                ),
              ),
            ),
            Boolean(session?.applyEnabled) &&
              h(
                'button',
                {
                  type: 'button',
                  className: 'kc-ghost-btn',
                  disabled: probeBusy,
                  onClick: triggerProbe,
                  title: '主动扫描已加载模块与磁盘文件差异（不依赖文件监听）',
                },
                probeBusy ? '探测中...' : '探测变更',
              ),
            Boolean(session?.applyEnabled) &&
              h(
                'button',
                {
                  type: 'button',
                  className: `kc-ghost-btn kc-gear-btn ${settingsPopOpen ? 'is-open' : ''}`,
                  onClick: (e) => {
                    e.stopPropagation()
                    setApplyPopOpen(false)
                    setBackstageOpen(false)
                    setSettingsPopOpen((prev) => !prev)
                  },
                  title: policy?.autoReload?.enabled
                    ? '热更新与探测设置（自动热重载已开启）'
                    : '热更新与探测设置',
                  'aria-label': '热更新与探测设置',
                },
                h(GearIcon, { size: 14 }),
                policy?.autoReload?.enabled && h('span', { className: 'kc-gear-dot' }),
              ),
            h(
              'button',
              {
                type: 'button',
                className: `kc-ghost-btn ${backstageOpen ? 'is-open' : ''}`,
                onClick: () => {
                  setApplyPopOpen(false)
                  setSettingsPopOpen(false)
                  setBackstageOpen((prev) => !prev)
                },
              },
              '后厨',
              hasBackstageAlert && h('span', { className: 'kc-alert-dot' }),
            ),
            Boolean(session?.applyEnabled) &&
              (pendingChanges.length > 0 || (needsBlueGreen && Boolean(session?.gatewayEnabled))) &&
              h(
                'button',
                {
                  type: 'button',
                  className: `kc-apply-btn ${needsBlueGreen ? 'is-danger' : pendingIsSlotCutover ? 'is-slot' : ''}`,
                  onClick: (e) => {
                    e.stopPropagation()
                    setSettingsPopOpen(false)
                    setApplyReceipt(null)
                    setRolloutReceipt(null)
                    setApplyPopOpen((prev) => {
                      const next = !prev
                      if (next && pendingChanges.length > 0) projectPendingBlastRadius(true)
                      return next
                    })
                  },
                },
                needsBlueGreen
                  ? session?.gatewayEnabled
                    ? pendingChanges.length > 0
                      ? `蓝绿滚动 (${pendingChanges.length})`
                      : '需要蓝绿滚动'
                    : `重启进程 (${pendingChanges.length})`
                  : pendingIsSlotCutover
                    ? `应用热切 (${pendingChanges.length})`
                    : `应用变更 (${pendingChanges.length})`,
              ),

            probeReceipt &&
              probeToastVisible &&
              !backstageOpen &&
              !applyPopOpen &&
              !settingsPopOpen &&
              h(
                'div',
                {
                  className: `kc-probe-toast ${probeReceipt.ok ? '' : 'is-err'}`,
                  onClick: (e) => e.stopPropagation(),
                },
                h('span', null, probeReceipt.text),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'kc-link-btn',
                    onClick: () => setProbeToastVisible(false),
                    title: '关闭提示',
                  },
                  '×',
                ),
              ),

            Boolean(session?.applyEnabled) &&
              settingsPopOpen &&
              h(HotReloadSettingsPanel, {
                session,
                policy,
                policyBusy,
                policyError,
                lastAutoReload,
                onUpdatePolicy: updatePolicy,
                onClose: () => setSettingsPopOpen(false),
              }),

            Boolean(session?.applyEnabled) &&
              (pendingChanges.length > 0 || (needsBlueGreen && Boolean(session?.gatewayEnabled))) &&
              applyPopOpen &&
              (() => {
                const c = preview?.counts || null
                const changedN = pendingResolution.nodeIds.length || pendingChanges.length
                const reloadN = c ? c.restartClosureTotal : (pendingPlan?.restartedEntries || []).length || changedN
                const keptN = c ? c.cutoverProtected : (pendingPlan?.protectedConsumers || []).length
                const shellN = (preview?.shellRebootTriggers || pendingPlan?.shellRebootTriggers || []).length
                const softN = c ? c.softRebound : 0
                const extraImpacted = (preview?.affectedNodes || [])
                  .filter((rec) => !pendingResolution.byNodeId.has(rec.id))
                  .map((rec) => ({
                    id: rec.id,
                    label: shortNodeId(rec.id),
                    role: getVisualRole(rec),
                  }))
                const activeReceipt = rolloutReceipt || applyReceipt
                const isDirectBlueGreen = needsBlueGreen && Boolean(session?.gatewayEnabled) && !pendingShellDanger
                return h(
                  'div',
                  { className: 'kc-apply-pop', onClick: (e) => e.stopPropagation() },
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
                    h(
                      'div',
                      { className: 'kc-apply-pop-title' },
                      needsBlueGreen
                        ? session?.gatewayEnabled
                          ? '需要蓝绿滚动（拉起新进程）'
                          : '需要重启进程生效'
                        : pendingIsSlotCutover || keptN > 0
                          ? '确认执行进程内代际热切？'
                          : '确认应用待生效变更（进程内）？',
                    ),
                    pendingResolution.nodeIds.length > 0 &&
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'kc-link-btn',
                          onClick: () => setFocusImpactedOnly((prev) => !prev),
                          title: '在左侧画布切换仅看爆破子图 / 全景对照',
                        },
                        focusImpactedOnly ? '切回全景' : '仅看爆破图',
                      ),
                  ),
                  needsBlueGreen &&
                    h(
                      'div',
                      { className: 'kc-bg-callout' },
                      h('div', { className: 'kc-bg-callout-title' }, '为什么这次不能只用进程内热切：'),
                      blueGreenReasons.map((r, idx) =>
                        h(
                          'div',
                          { key: r.code || idx },
                          h('strong', null, `${r.title}：`),
                          r.detail,
                        ),
                      ),
                      session?.gatewayEnabled &&
                        h(
                          'div',
                          { className: 'kc-bg-callout-note' },
                          '蓝绿滚动说明：新进程独立启动（旧会话不会阻碍启动），就绪后接管新流量；旧进程不限时等待在跑会话完成后空闲退出（仅第三代出现时才对更老代际启动限时关闭），新页面看已落盘历史、待旧回合松锁即可续写。',
                        ),
                    ),
                  pendingChanges.length > 0 &&
                    h(
                      'div',
                      { className: 'kc-apply-pop-blast' },
                      h(
                        'div',
                        { className: 'kc-blast-stat tone-blue' },
                        h('span', { className: 'kc-blast-stat-val' }, String(changedN)),
                        h('span', { className: 'kc-blast-stat-lbl' }, '变更源'),
                      ),
                      h(
                        'div',
                        { className: `kc-blast-stat ${reloadN > changedN ? 'tone-orange' : 'tone-green'}` },
                        h('span', { className: 'kc-blast-stat-val' }, String(reloadN)),
                        h('span', { className: 'kc-blast-stat-lbl' }, '重载模块'),
                      ),
                      h(
                        'div',
                        { className: `kc-blast-stat ${keptN > 0 ? 'tone-green' : 'tone-muted'}` },
                        h('span', { className: 'kc-blast-stat-val' }, String(keptN)),
                        h('span', { className: 'kc-blast-stat-lbl' }, softN > 0 ? `保活/软${softN}` : '槽位保活'),
                      ),
                      h(
                        'div',
                        { className: `kc-blast-stat ${shellN > 0 ? 'tone-red' : 'tone-muted'}` },
                        h('span', { className: 'kc-blast-stat-val' }, String(shellN)),
                        h('span', { className: 'kc-blast-stat-lbl' }, '需蓝绿滚动'),
                      ),
                    ),
                  pendingChanges.length > 0 &&
                    h(
                      'div',
                      { className: 'kc-apply-pop-targets' },
                      pendingResolution.entries.map((entry, idx) =>
                        h(
                          'button',
                          {
                            key: entry.change.id || idx,
                            type: 'button',
                            className: 'kc-apply-pop-target',
                            title: entry.nodeId ? `点击查看 ${entry.nodeId} 详情` : entry.change.target,
                            onClick: () => {
                              if (entry.nodeId) {
                                setDetailNodeId(entry.nodeId)
                                revealNode(entry.nodeId)
                              }
                            },
                          },
                          h('span', { className: 'kc-apply-pop-target-pkg' }, entry.label),
                          entry.relFiles.length > 0 &&
                            h('span', { className: 'kc-apply-pop-target-file' }, entry.relFiles.join(', ')),
                        ),
                      ),
                    ),
                  extraImpacted.length > 0 &&
                    h(
                      'div',
                      { className: 'kc-apply-pop-cascade' },
                      extraImpacted.slice(0, 14).map((item) =>
                        h(
                          'span',
                          {
                            key: item.id,
                            className: `kc-apply-pop-cascade-chip ${
                              item.role === 'shell-reboot'
                                ? 'is-danger'
                                : item.role === 'cutover-protected'
                                  ? 'is-protected'
                                  : item.role === 'cascade-restart'
                                    ? 'is-cascade'
                                    : ''
                            }`,
                            title: `${item.id} · ${ROLE_ZH[item.role] || item.role}`,
                          },
                          item.label,
                        ),
                      ),
                      extraImpacted.length > 14 &&
                        h('span', { className: 'kc-apply-pop-cascade-chip' }, `+${extraImpacted.length - 14} 项`),
                    ),
                  h('div', { className: 'kc-apply-pop-desc' }, confirmSentence),
                  activeReceipt &&
                    h(
                      'div',
                      {
                        className: `kc-apply-pop-receipt ${activeReceipt.ok ? '' : 'is-err'}`,
                        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
                      },
                      h('span', null, activeReceipt.text),
                      rolloutReceipt?.ok &&
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'kc-link-btn',
                            onClick: () => window.location.reload(),
                          },
                          '切入新版',
                        ),
                    ),
                  h(
                    'div',
                    { className: 'kc-apply-pop-actions' },
                    h(
                      'button',
                      { type: 'button', className: 'kc-action-btn', onClick: () => setApplyPopOpen(false) },
                      activeReceipt ? '关闭' : '取消',
                    ),
                    !activeReceipt &&
                      h(
                        'button',
                        {
                          type: 'button',
                          className: `kc-apply-btn ${needsBlueGreen ? 'is-danger' : pendingIsSlotCutover || keptN > 0 ? 'is-slot' : ''}`,
                          disabled: applyBusy || rolloutBusy,
                          onClick: () => (isDirectBlueGreen ? triggerRollout() : submitApply(null)),
                        },
                        applyBusy || rolloutBusy
                          ? needsBlueGreen
                            ? '蓝绿滚动中...'
                            : '执行中...'
                          : needsBlueGreen
                            ? session?.gatewayEnabled
                              ? '确认蓝绿滚动'
                              : '确认重启进程'
                            : '确认应用',
                      ),
                  ),
                )
              })(),
          ),
        ),

        // ==== CONTINUOUS SPATIAL TOPOLOGY CANVAS ====
        h(
          'div',
          {
            ref: canvasRef,
            className: `kc-canvas ${isPanning ? 'is-panning' : ''}`,
            onClick: () => {
              setSettingsPopOpen(false)
              setApplyPopOpen(false)
              setSearchOpen(false)
            },
            onPointerDown: handleCanvasPointerDown,
            onPointerMove: handleCanvasPointerMove,
            onPointerUp: handleCanvasPointerUp,
            onPointerCancel: handleCanvasPointerUp,
            onWheel: handleCanvasWheel,
          },
          loading && h('div', { className: 'kc-empty-center' }, '正在扫描全系统模块拓扑...'),
          !loading && errorMsg && h('div', { className: 'kc-empty-center', style: { color: 'var(--kc-red)' } }, errorMsg),

          !loading &&
            graph &&
            h(
              'div',
              {
                className: 'kc-world',
                style: {
                  transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
                },
              },

              // ---- Live Multi-Hop Causal Edges (Idle = 0 lines; Hover / Multi-Select = crisp curves) ----
              worldLayout.svgEdges.length > 0 &&
                h(
                  'svg',
                  {
                    className: 'kc-svg',
                    width: svgWidth,
                    height: svgHeight,
                    viewBox: `0 0 ${svgWidth} ${svgHeight}`,
                  },
                  worldLayout.svgEdges.map((edge) => {
                    const baseOpacity = edge.partialHidden ? 0.34 : 1
                    if (edge.kind === 'danger') {
                      return h('path', {
                        key: edge.key,
                        d: edge.d,
                        fill: 'none',
                        stroke: 'var(--kc-red)',
                        strokeWidth: 2,
                        strokeLinecap: 'round',
                        opacity: 0.78 * baseOpacity,
                      })
                    }
                    if (edge.kind === 'upstream') {
                      return h('path', {
                        key: edge.key,
                        d: edge.d,
                        fill: 'none',
                        stroke: 'var(--kc-blue)',
                        strokeWidth: 1.5,
                        strokeLinecap: 'round',
                        opacity: 0.62 * baseOpacity,
                      })
                    }
                    if (edge.kind === 'client') {
                      return h('path', {
                        key: edge.key,
                        d: edge.d,
                        fill: 'none',
                        stroke: 'var(--kc-purple)',
                        strokeWidth: 1.5,
                        strokeLinecap: 'round',
                        opacity: 0.56 * baseOpacity,
                      })
                    }
                    if (edge.kind === 'protected') {
                      return h('path', {
                        key: edge.key,
                        d: edge.d,
                        fill: 'none',
                        stroke: 'var(--kc-green)',
                        strokeWidth: 1.5,
                        strokeDasharray: '4 3',
                        opacity: 0.65 * baseOpacity,
                      })
                    }
                    if (edge.kind === 'soft') {
                      return h('path', {
                        key: edge.key,
                        d: edge.d,
                        fill: 'none',
                        stroke: 'var(--kc-cyan)',
                        strokeWidth: 1.25,
                        strokeDasharray: '4 3',
                        opacity: 0.48 * baseOpacity,
                      })
                    }
                    return h('path', {
                      key: edge.key,
                      d: edge.d,
                      fill: 'none',
                      stroke: 'var(--kc-orange)',
                      strokeWidth: 1.6,
                      strokeLinecap: 'round',
                      opacity: 0.52 * baseOpacity,
                    })
                  }),
                ),

              // ---- Sections & Topological Columns ----
              worldLayout.sections.map((item) => {
                if (item.kind === 'section-header') {
                  return h(
                    'div',
                    {
                      key: item.key,
                      className: 'kc-section-tag',
                      style: { left: item.x, top: item.y },
                    },
                    h('span', null, item.label),
                    h('span', { className: 'kc-section-line' }),
                  )
                }

                const col = item.col
                const model = scopeModels[col.scope]
                return h(
                  'div',
                  {
                    key: col.key,
                    className: 'kc-col',
                    style: { left: col.x, top: col.y, width: col.w },
                  },
                  h(
                    'div',
                    { className: 'kc-col-head', title: col.sub },
                    h(
                      'div',
                      { className: 'kc-col-title' },
                      h('span', { className: 'kc-col-label' }, col.label),
                      h(
                        'span',
                        { className: 'kc-col-count' },
                        focusImpactedOnly && col.items.length !== col.totalItems
                          ? `${col.items.length}/${col.totalItems}`
                          : String(col.items.length),
                      ),
                    ),
                    col.isOverflow &&
                      !focusImpactedOnly &&
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'kc-col-toggle',
                          onClick: (e) => {
                            e.stopPropagation()
                            setExpandedCols((prev) => ({ ...prev, [col.key]: !prev[col.key] }))
                          },
                        },
                        col.isExpanded ? '收起' : '展开',
                      ),
                  ),
                  h(TopologyColumnList, {
                    colKey: col.key,
                    items: col.items,
                    maxVisibleRows: MAX_COL_ROWS,
                    expanded: col.isExpanded,
                    onScrollTopChange: handleColScrollTop,
                    registerScroller,
                    renderRow: (n) => renderModuleRow(n, model),
                  }),
                  col.isOverflow &&
                    !col.isExpanded &&
                    h(
                      'div',
                      { className: 'kc-col-foot' },
                      col.hiddenBelow > 0
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: `kc-col-overflow-hit ${col.hiddenDanger ? 'is-danger' : ''}`,
                              onClick: (e) => {
                                e.stopPropagation()
                                setExpandedCols((prev) => ({ ...prev, [col.key]: true }))
                              },
                            },
                            `↓ 下方波及 +${col.hiddenBelow}`,
                          )
                        : h('span', null, `滚轮浏览 ${col.items.length} 项`),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'kc-col-foot-btn',
                          onClick: (e) => {
                            e.stopPropagation()
                            setExpandedCols((prev) => ({ ...prev, [col.key]: true }))
                          },
                        },
                        '展开全部',
                      ),
                    ),
                )
              }),
            ),

          // ---- Quiet Bottom-Left Micro Spatial Legend ----
          !loading &&
            graph &&
            h(
              'div',
              { className: 'kc-micro-legend' },
              h(
                'span',
                { className: 'kc-leg-item' },
                h('span', { className: 'kc-leg-line', style: { background: 'var(--kc-blue)' } }),
                '上游依赖',
              ),
              h(
                'span',
                { className: 'kc-leg-item' },
                h('span', { className: 'kc-leg-line', style: { background: 'var(--kc-orange)' } }),
                '牵连重载',
              ),
              h(
                'span',
                { className: 'kc-leg-item' },
                h('span', { className: 'kc-leg-line', style: { background: 'var(--kc-red)' } }),
                '需蓝绿滚动',
              ),
              liveSlotSet.size > 0 &&
                h(
                  'span',
                  { className: 'kc-leg-item' },
                  h('span', {
                    className: 'kc-leg-line',
                    style: { background: 'none', borderTop: '1.5px dashed var(--kc-green)', height: 0 },
                  }),
                  '槽位保活',
                ),
              h(
                'span',
                { className: 'kc-leg-item' },
                h('span', {
                  className: 'kc-leg-line',
                  style: { background: 'none', borderTop: '1.5px dashed var(--kc-cyan)', height: 0 },
                }),
                '软重挂',
              ),
            ),

          // ---- Zoom-Aware Floating Hover Summary (strictly within hovered column width) ----
          hoverTipData &&
            hoveredNode &&
            (() => {
              const canvasW = canvasRef.current?.clientWidth || 1000
              const canvasH = canvasRef.current?.clientHeight || 740
              const tipW = clamp(Math.round(hoveredNode.screenWidth || 190), 156, COL_W)
              const tipLeft = clamp(Math.round(hoveredNode.screenLeft), 8, canvasW - tipW - 8)
              const placeAbove = hoveredNode.screenTop > 136
              const posStyle = placeAbove
                ? { left: tipLeft, width: tipW, bottom: Math.max(10, Math.round(canvasH - hoveredNode.screenTop + 6)) }
                : { left: tipLeft, width: tipW, top: Math.round(hoveredNode.screenBottom + 6) }
              return h(
                'div',
                {
                  className: 'kc-hover-tip',
                  style: posStyle,
                },
                h(
                  'div',
                  { className: 'kc-hover-tip-pkg' },
                  h('span', null, hoverTipData.node.packageName),
                  hoverTipData.metrics.isExternal &&
                    h(
                      'span',
                      {
                        style: {
                          fontSize: 9.5,
                          fontWeight: 500,
                          color: 'var(--kc-purple)',
                          fontFamily: 'var(--kc-font-sans)',
                        },
                      },
                      hoverTipData.node.origin,
                    ),
                ),
                h(
                  'div',
                  { className: 'kc-hover-tip-line' },
                  [
                    hoverTipData.metrics.blastCount > 1
                      ? `爆炸范围 ${hoverTipData.metrics.blastCount} 模块`
                      : hoverTipData.metrics.protectedCount > 0
                        ? `槽位热切 · 截断保活 ${hoverTipData.metrics.protectedCount}`
                        : '安全叶子（仅自身）',
                    hoverTipData.metrics.softCount > 0 ? `软重挂 ${hoverTipData.metrics.softCount}` : '',
                    hoverTipData.metrics.directProviderCount > 0 ? `上游 ${hoverTipData.metrics.directProviderCount}` : '底层无硬上游',
                    hoverTipData.metrics.blockerCount > 0 ? `${hoverTipData.metrics.blockerCount} 处深耦` : '',
                  ]
                    .filter(Boolean)
                    .join(' · '),
                ),
                hoverTipData.metrics.triggers233 &&
                  h(
                    'div',
                    { className: 'kc-hover-tip-danger' },
                    `需蓝绿滚动：${hoverTipData.metrics.shellTargets.map((s) => shortPkgName(s.packageName)).join('、')}`,
                  ),
                h(
                  'div',
                  { className: 'kc-hover-tip-hint' },
                  hoverTipData.isSelected ? '点击移出 · 点 ⋯ 看详情' : '点击加入变更集 · ⋯ 详情',
                ),
              )
            })(),

          // ---- L1 Lightweight Floating Node Detail Popover ----
          detailNodeId &&
            h(NodePopover, {
              nodeId: detailNodeId,
              nodeById,
              scopeModels,
              graph,
              preview,
              selectedIds: activeSelectedIds,
              onClose: () => setDetailNodeId(null),
              onInspectNode: (id) => {
                setDetailNodeId(id)
                revealNode(id)
              },
              onToggleSelect: toggleSelectNode,
              onSetSingleSelect: setSingleSelectNode,
              onOpenBackstageAudit: (id) => {
                setBackstageFocusId(id)
                setBackstageTab('penetration')
                setBackstageOpen(true)
              },
            }),

          // ---- Quiet Bottom-Right Zoom Controls ----
          h(
            'div',
            { className: 'kc-zoom-bar', onClick: (e) => e.stopPropagation() },
            h('button', { type: 'button', className: 'kc-zoom-btn', onClick: () => zoomBy(1 / 1.15), title: '缩小' }, '−'),
            h(
              'button',
              {
                type: 'button',
                className: 'kc-zoom-btn',
                onClick: () => fitToView(worldLayout.bounds),
                title: '适配画布',
              },
              `${Math.round(transform.scale * 100)}%`,
            ),
            h('button', { type: 'button', className: 'kc-zoom-btn', onClick: () => zoomBy(1.15), title: '放大' }, '+'),
          ),
        ),

        // ==== L2 UNIFIED BACKSTAGE DRAWER ====
        h(BackstageDrawer, {
          open: backstageOpen,
          initialTab: backstageTab,
          focusNodeId: backstageFocusId,
          graph,
          preview,
          session,
          runtimeObservation,
          pendingChanges,
          pendingPlan,
          nodeById,
          decisions,
          onChangeDecisions: setDecisions,
          onClose: () => setBackstageOpen(false),
          onSelectNodeOnCanvas: (id) => {
            const sc = id.startsWith('browser:') ? 'browser' : 'host'
            setScope((prev) => (prev === 'all' || prev === sc ? prev : sc))
            setSelectedIds((prev) => (prev.includes(id) ? prev : [...prev, id]))
            setTimeout(() => revealNode(id), 80)
          },
          onRefreshGraph: () => loadGraph(true),
          refreshing,
          onApplyChanges: submitApply,
          applyBusy,
          applyReceipt,
          onTriggerRollout: triggerRollout,
          rolloutBusy,
          rolloutReceipt,
          blueGreenReasons,
          onProbeDiskChanges: triggerProbe,
          probeBusy,
          probeReceipt,
          policy,
          lastAutoReload,
          onOpenSettings: () => setSettingsPopOpen(true),
        }),
      )
    }

    return {
      name: 'dsh-kernel-console-client',
      inject: ['slots', 'layout'],
      apply(ctx) {
        let styleEl = null
        if (typeof document !== 'undefined' && document.head) {
          styleEl = document.createElement('style')
          styleEl.setAttribute(STYLE_ATTR, '1')
          styleEl.textContent = KERNEL_CONSOLE_CSS
          document.head.appendChild(styleEl)
        }

        const disposeMain = ctx.slots.inject('main', () =>
          ctx.slots.register(
            { name: 'main', key: PANEL_ID },
            () => h(KernelConsoleApp, { ctx }),
          ),
        )

        const disposePanelIcon = ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 17,
              label: () => '内核依赖网',
            },
            () => h(KernelWebIcon, { size: 16 }),
          ),
        )

        if (typeof window !== 'undefined') {
          window.__DSH_KERNEL_CONSOLE__ = {
            openMain: () => {
              try {
                if (ctx.layout && typeof ctx.layout.selectPanel === 'function') {
                  ctx.layout.selectPanel(PANEL_ID)
                  return true
                }
              } catch {}
              return false
            },
          }
        }

        ctx?.logger?.info?.('[dsh-kernel-console] Full-system topology & blast workbench active (sidebar order 17)')

        return () => {
          for (const d of [disposeMain, disposePanelIcon]) {
            try {
              if (typeof d === 'function') d()
            } catch {}
          }
          if (styleEl && styleEl.parentNode) {
            styleEl.parentNode.removeChild(styleEl)
          }
        }
      },
    }
  },
})
