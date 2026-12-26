import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import {
  SessionStore,
  buildFileHandoff,
  buildSessionHandoff,
  computeProseDiff,
  extractBeforeAfter,
  isProseFile,
  normalizeFilePath
} from './core.mjs'

type StateInput = {
  query?: string
  agent?: string
  includeSubagents?: boolean
  includeNoise?: boolean
  selectedSessionId?: string
  selectedFilePath?: string
}

type FileRow = {
  filePath: string
  baseName: string
  dirName: string
  count: number
  agents: string[]
  latestAt: number
  latestTitle: string
}

const VALID_AGENTS = new Set(['all', 'claude', 'codex', 'gemini', 'antigravity', 'dsh'])

function splitPathParts(rawPath: string): { baseName: string; dirName: string } {
  const norm = String(rawPath || '').replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/')
  if (idx < 0) return { baseName: norm, dirName: '' }
  return {
    baseName: norm.slice(idx + 1) || norm,
    dirName: norm.slice(0, idx)
  }
}

function parseExtraLogDirs(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  return raw
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function safeStr(val: unknown, maxLen = 240): string {
  const s = typeof val === 'string' ? val : ''
  return s.length > maxLen ? s.slice(0, maxLen) : s
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const store = new SessionStore()
  const subs: Disposable[] = []
  let lastLoadedAt = 0
  let cachedWorkspace: { displayName: string; branch: string } | null = null

  const updateStatusBar = async (): Promise<void> => {
    if (!orca.host.has('statusBar.update')) return
    const summary = store.getSummary()
    const vis = store.getVisibleSessions({ includeSubagents: false, includeNoise: false })
    const text = `PatchTrail · ${vis.visible.length}s / ${summary.totalEdits}e`.slice(0, 64)
    const tooltip = `PatchTrail (只读): ${vis.visible.length} 可见会话 / ${summary.totalSessions} 总会话 / ${summary.totalEdits} 处文件改写`.slice(0, 256)
    try {
      await orca.host.call('statusBar.update', {
        id: 'status',
        text,
        icon: 'layers',
        tone: 'neutral',
        tooltip
      })
    } catch (err) {
      orca.log('statusBar.update failed: ' + String(err))
    }
  }

  const loadIndex = async (): Promise<void> => {
    let extraDirs: string[] = []
    try {
      const settingsRes = await orca.settings.get()
      extraDirs = parseExtraLogDirs((settingsRes as Record<string, unknown> | null)?.extraLogDirs)
    } catch {
      extraDirs = []
    }
    const summary = store.loadFromLocalLogs(extraDirs)
    lastLoadedAt = Math.max(Date.now(), lastLoadedAt + 1)
    orca.log(
      `Indexed ${summary.totalSessions} sessions (${summary.totalEdits} edits) from ${summary.scannedFiles} log files.`
    )
    if (Array.isArray(summary.warnings) && summary.warnings.length > 0) {
      for (const w of summary.warnings) orca.log(`Warning: ${w}`)
    }
    await updateStatusBar()
  }

  const readTopFiles = (query: string, agentFilter: string, limit = 80): FileRow[] => {
    const all = store.getVisibleSessions({ includeSubagents: true, includeNoise: true }).visible
    const map = new Map<
      string,
      {
        filePath: string
        count: number
        agents: Set<string>
        latestAt: number
        latestTitle: string
      }
    >()

    for (const s of all) {
      for (const e of s.edits) {
        if (agentFilter !== 'all' && e.agent !== agentFilter) continue
        const key = e.normalizedPath || normalizeFilePath(e.filePath)
        if (!key) continue
        const existing = map.get(key)
        if (!existing) {
          map.set(key, {
            filePath: e.filePath,
            count: 1,
            agents: new Set([e.agent]),
            latestAt: e.timestamp || s.updatedAt || 0,
            latestTitle: s.title
          })
        } else {
          existing.count++
          existing.agents.add(e.agent)
          if ((e.timestamp || 0) >= existing.latestAt) {
            existing.latestAt = e.timestamp || existing.latestAt
            existing.latestTitle = s.title
            existing.filePath = e.filePath
          }
        }
      }
    }

    const q = query.trim().toLowerCase()
    const rows: FileRow[] = []
    for (const item of map.values()) {
      if (q && !item.filePath.toLowerCase().includes(q) && !item.latestTitle.toLowerCase().includes(q)) {
        continue
      }
      const { baseName, dirName } = splitPathParts(item.filePath)
      rows.push({
        filePath: item.filePath,
        baseName,
        dirName,
        count: item.count,
        agents: Array.from(item.agents),
        latestAt: item.latestAt,
        latestTitle: item.latestTitle
      })
    }

    rows.sort((a, b) => (b.latestAt - a.latestAt) || (b.count - a.count))
    return rows.slice(0, limit)
  }

  const fileEdits = (filePath: string, agent: string) => {
    const events = store.getFileBlame(filePath)
    return agent === 'all' ? events : events.filter((event: { agent: string }) => event.agent === agent)
  }

  const buildState = (rawInput: unknown) => {
    const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as StateInput
    const query = safeStr(input.query, 200)
    const rawAgent = safeStr(input.agent, 32).toLowerCase()
    const agent = VALID_AGENTS.has(rawAgent) ? rawAgent : 'all'
    const includeSubagents = Boolean(input.includeSubagents)
    const includeNoise = Boolean(input.includeNoise)
    const visibility = { includeSubagents, includeNoise }

    const summary = store.getSummary()
    const visStats = store.getVisibleSessions(visibility)
    const matched = store.searchSessions(query, agent as any, visibility).slice(0, 120)

    const sessions = matched.map((s) => ({
      id: s.id,
      agent: s.agent,
      title: s.title,
      cwd: s.cwd,
      branch: s.branch,
      startedAt: s.startedAt,
      updatedAt: s.updatedAt,
      turns: s.turns,
      editCount: s.edits.length,
      totalTokens:
        (s.tokens?.inputTokens || 0) +
        (s.tokens?.outputTokens || 0),
      isSubagent: Boolean(s.isSubagent),
      isNoise: Boolean(s.isNoise)
    }))

    const topFiles = readTopFiles(query, agent, 80)

    const selectedRaw = matched.find((s) => s.id === input.selectedSessionId) ?? matched[0]

    const serializeEdit = (e: any) => {
      const pair = extractBeforeAfter(e.beforeSnippet, e.afterSnippet, e.patchText)
      return {
        id: e.id,
        agent: e.agent,
        sessionId: e.sessionId,
        sessionTitle: safeStr(e.sessionTitle, 120),
        filePath: e.filePath,
        tool: e.tool,
        inferred: Boolean(e.inferred),
        timestamp: e.timestamp,
        promptSummary: safeStr(e.promptSummary, 220),
        patchText: safeStr(e.patchText, 1800),
        isProse: isProseFile(e.filePath),
        proseDiff: computeProseDiff(pair.before, pair.after)
      }
    }

    const selectedSession = selectedRaw
      ? {
          id: selectedRaw.id,
          agent: selectedRaw.agent,
          title: selectedRaw.title,
          cwd: selectedRaw.cwd,
          branch: selectedRaw.branch,
          startedAt: selectedRaw.startedAt,
          updatedAt: selectedRaw.updatedAt,
          turns: selectedRaw.turns,
          editCount: selectedRaw.edits.length,
          tokens: selectedRaw.tokens,
          isSubagent: Boolean(selectedRaw.isSubagent),
          isNoise: Boolean(selectedRaw.isNoise),
          userPrompts: selectedRaw.userPrompts.slice(-12),
          edits: selectedRaw.edits.slice(-40).map(serializeEdit)
        }
      : null

    const selectedFile = topFiles.find((file) => file.filePath === input.selectedFilePath) ?? topFiles[0]
    const targetFilePath = selectedFile?.filePath ?? ''
    const selectedFileBlame = targetFilePath
      ? fileEdits(targetFilePath, agent).slice(0, 40).map(serializeEdit)
      : []

    return {
      summary,
      visibleCount: visStats.visible.length,
      filteredSubagents: visStats.filteredSubagents,
      filteredNoise: visStats.filteredNoise,
      lastLoadedAt,
      workspace: cachedWorkspace,
      sessions,
      topFiles,
      selectedSession,
      selectedFilePath: targetFilePath,
      selectedFileBlame
    }
  }

  const checkHandoffIndex = (loadedAt?: number) => {
    if (loadedAt !== undefined && loadedAt !== lastLoadedAt) {
      throw new Error('索引已更新，请重新选择交接内容。')
    }
  }

  await loadIndex()

  if (orca.host.has('workspace.readContext')) {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      if (ctx) {
        cachedWorkspace = {
          displayName: ctx.displayName || '',
          branch: ctx.branch || ''
        }
      }
    } catch {
      // Optional context only
    }
  }

  subs.push(
    orca.panels.handle('patchtrail.state', async (input) => {
      return buildState(input)
    }),
    orca.panels.handle('patchtrail.refresh', async (input) => {
      await loadIndex()
      const state = buildState(input)
      orca.panels.post('patchtrail.updated', {
        lastLoadedAt,
        totalSessions: state.summary.totalSessions,
        totalEdits: state.summary.totalEdits
      })
      return state
    }),
    orca.panels.handle('patchtrail.handoffSession', async (rawInput) => {
      const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as {
        sessionId?: string
        lastLoadedAt?: number
      }
      checkHandoffIndex(input.lastLoadedAt)
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
      const session = sessionId ? store.getSessionById(sessionId) : undefined
      if (!session) {
        const err = new Error('Session not found') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const pack = buildSessionHandoff(session)
      return {
        title: session.title,
        agent: session.agent,
        markdown: pack.markdown,
        redactedCount: pack.redactedCount
      }
    }),
    orca.panels.handle('patchtrail.handoffFile', async (rawInput) => {
      const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as {
        filePath?: string
        agent?: string
        lastLoadedAt?: number
      }
      checkHandoffIndex(input.lastLoadedAt)
      const filePath = typeof input.filePath === 'string' ? input.filePath : ''
      if (!filePath) {
        const err = new Error('Missing filePath') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const events = fileEdits(filePath, input.agent ?? 'all')
      if (events.length === 0) throw new Error('未找到该文件的匹配改写记录。')
      const pack = buildFileHandoff(filePath, events)
      return {
        filePath,
        eventCount: events.length,
        markdown: pack.markdown,
        redactedCount: pack.redactedCount
      }
    }),
    orca.commands.register('patchtrail.openPanel', async () => {
      try {
        await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
        return 'PatchTrail panel toggled in the right sidebar.'
      } catch (err) {
        return 'Cannot toggle right sidebar: ' + String(err)
      }
    }),
    orca.commands.register('patchtrail.refresh', async () => {
      await loadIndex()
      const s = store.getSummary()
      orca.panels.post('patchtrail.updated', {
        lastLoadedAt,
        totalSessions: s.totalSessions,
        totalEdits: s.totalEdits
      })
      return `PatchTrail refreshed: ${s.totalSessions} sessions, ${s.totalEdits} edits.`
    }),
    orca.events.on('workspace.changed', (payload) => {
      const ctx = payload?.context
      cachedWorkspace = ctx
        ? { displayName: ctx.displayName || '', branch: ctx.branch || '' }
        : null
      orca.panels.post('patchtrail.updated', {
        lastLoadedAt,
        workspace: cachedWorkspace
      })
    })
  )

  void subs
}

export function deactivate(): void {
  // No persistent background handles or timers to tear down.
}
