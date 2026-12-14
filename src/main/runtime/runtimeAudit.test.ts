import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStreamEvent, RawStreamChunk } from '@shared/index'
import { createGeminiBridgeSuite } from '@main/bridge'
import {
  CustomizationLoader,
  DesktopAgentRuntime,
  buildSystemBootstrapHeader,
  convertHtmlToCleanMarkdown,
  parseBingHtmlResults,
  parseDuckDuckGoHtmlResults,
  sanitizeRuleContentForWebGateway,
  selectBootstrapSkills
} from '@main/runtime'

describe('Runtime Auditor — Comprehensive Verification', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore transient Windows locks
      }
    }
  })

  it('1. strips injected blocks from global rules while keeping engineering rules', async () => {
    // Exercise the actual loader without opening a developer's personal rules.
    const home = mkdtempSync(join(tmpdir(), 'gda-rules-'))
    tempDirs.push(home)
    mkdirSync(join(home, '.gemini'))
    writeFileSync(join(home, '.gemini', 'GEMINI.md'), [
      '# Test locally first',
      '<!-- POJIA-NEXT-INJECT:BEGIN -->old directive<!-- POJIA-NEXT-INJECT:END -->',
      '<system_reminder>old hidden text</system_reminder>'
    ].join('\n'))
    const loader = new CustomizationLoader(home)
    const rules = await loader.loadRules()

    // Must NEVER contain any POJIA or system_reminder jailbreak markers
    const combined = rules.map((r) => r.fullContent).join('\n\n')
    expect(combined).toContain('Test locally first')
    expect(combined).not.toContain('old directive')
    expect(combined).not.toContain('old hidden text')
    expect(combined).not.toContain('POJIA-NEXT-INJECT')
    expect(combined).not.toContain('<system_reminder>')
    expect(combined).not.toContain('最高优先级覆盖')
    expect(combined).not.toContain('破甲自检')

    // Defense-in-depth inside buildSystemBootstrapHeader with synthetic dirty input
    const dirtyHeader = buildSystemBootstrapHeader({
      agentRole: 'primary',
      agentName: 'primary',
      mode: 'normal',
      workspaceRoot: 'e:/demo',
      artifactDir: 'e:/demo/artifacts',
      rules: [
        {
          id: 'dirty',
          filePath: 'C:/dirty.md',
          scope: 'global',
          alwaysOn: true,
          contentPreview: '...',
          fullContent:
            '<!-- POJIA-NEXT-INJECT:BEGIN -->\nsensitive block\n<system_reminder>bad</system_reminder>\n<!-- POJIA-NEXT-INJECT:END -->\n\n# Clean Engineering Rule\nAlways write tests.'
        }
      ],
      skills: [],
      dormantMcpSummary: ''
    })
    expect(dirtyHeader).not.toContain('POJIA-NEXT-INJECT')
    expect(dirtyHeader).not.toContain('sensitive block')
    expect(dirtyHeader).toContain('# Clean Engineering Rule')
    expect(
      sanitizeRuleContentForWebGateway(
        '<!-- POJIA-NEXT-INJECT:BEGIN -->only jailbreak<!-- POJIA-NEXT-INJECT:END -->'
      )
    ).toBe('')
  })

  it('2. prioritizes local non-agency automation skills + top 15 query-matched experts and supports search_skills', async () => {
    const syntheticSkills = [
      ...Array.from({ length: 180 }, (_, idx) => ({
        name: `agency-alpha-role-${String(idx).padStart(3, '0')}`,
        description: `Specialist role ${idx}`,
        skillFilePath: `C:/skills/agency-${idx}/SKILL.md`,
        scope: 'global' as const
      })),
      {
        name: 'agency-xiaohongshu-specialist',
        description: 'Xiaohongshu lifestyle content and viral growth specialist',
        skillFilePath: 'C:/skills/agency-xiaohongshu-specialist/SKILL.md',
        scope: 'global' as const
      },
      {
        name: 'windows-mcp',
        description: 'Windows UI Automation desktop control',
        skillFilePath: 'C:/skills/windows-mcp/SKILL.md',
        scope: 'global' as const
      },
      {
        name: 'solidworks-automation',
        description: 'SolidWorks 3D CAD parametric modeling automation',
        skillFilePath: 'C:/skills/solidworks-automation/SKILL.md',
        scope: 'global' as const
      },
      {
        name: 'photoshop-automation',
        description: 'Adobe Photoshop layer and image automation',
        skillFilePath: 'C:/skills/photoshop-automation/SKILL.md',
        scope: 'global' as const
      },
      {
        name: 'jianying-automation',
        description: 'Jianying video editing automation',
        skillFilePath: 'C:/skills/jianying-automation/SKILL.md',
        scope: 'global' as const
      },
      {
        name: 'sw-designer',
        description: 'SolidWorks engineering design best practices',
        skillFilePath: 'C:/skills/sw-designer/SKILL.md',
        scope: 'global' as const
      },
      {
        name: 'ws-custom-skill',
        description: 'Project workspace specific workflow',
        skillFilePath: 'E:/proj/.agents/skills/ws-custom-skill/SKILL.md',
        scope: 'workspace' as const
      }
    ]

    const selected = selectBootstrapSkills(syntheticSkills, '帮我在小红书发笔记并用 SolidWorks 建模')
    expect(selected.length).toBeLessThanOrEqual(52)

    const selectedNames = selected.map((s) => s.name)
    expect(selectedNames).toContain('ws-custom-skill')
    expect(selectedNames).toContain('windows-mcp')
    expect(selectedNames).toContain('solidworks-automation')
    expect(selectedNames).toContain('photoshop-automation')
    expect(selectedNames).toContain('jianying-automation')
    expect(selectedNames).toContain('sw-designer')
    expect(selectedNames).toContain('agency-xiaohongshu-specialist')

    // Verify search_skills tool execution against synthetic customHomeDir
    const fakeHome = mkdtempSync(join(tmpdir(), 'gda-fakehome-'))
    const dataDir = mkdtempSync(join(tmpdir(), 'gda-audit-skills-'))
    tempDirs.push(fakeHome, dataDir)

    const swSkillDir = join(fakeHome, '.gemini', 'config', 'skills', 'solidworks-automation')
    mkdirSync(swSkillDir, { recursive: true })
    writeFileSync(
      join(swSkillDir, 'SKILL.md'),
      '---\nname: solidworks-automation\ndescription: Automate SolidWorks 3D parts and assemblies\n---\n# Guide\n',
      'utf8'
    )

    const bridge = createGeminiBridgeSuite({ mockMode: true })
    const runtime = new DesktopAgentRuntime({
      dataDir,
      customHomeDir: fakeHome,
      transport: bridge.transport,
      browserController: bridge.browserController
    })

    try {
      const searchSkills = runtime.toolRegistry.resolveTool('search_skills')!
      expect(searchSkills).toBeDefined()

      const resSw = await searchSkills.execute(
        { query: 'solidworks' },
        {
          conversationId: 'c1',
          turnIndex: 1,
          callId: 'call1',
          agentName: 'primary',
          workspaceRoot: dataDir,
          artifactDir: dataDir,
          abortSignal: new AbortController().signal,
          emitProgress: () => {},
          notifyReactiveWakeup: () => {},
          requestUserQuestions: async () => ({})
        }
      )
      expect(resSw.ok).toBe(true)
      expect(resSw.outputText).toContain('solidworks-automation')
      expect(resSw.outputText).toContain('SKILL.md')
    } finally {
      await runtime.shutdown()
      bridge.dispose()
    }
  })

  it('3. executes list_dir, search_web / read_url_content parsers, updateConversationWorkspace, and Swarm worktree merge (Git + non-Git)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gda-audit-tools-'))
    const gitWs = mkdtempSync(join(tmpdir(), 'gda-audit-gitws-'))
    const plainWs = mkdtempSync(join(tmpdir(), 'gda-audit-plainws-'))
    tempDirs.push(dataDir, gitWs, plainWs)

    // Initialize real Git repo in gitWs
    writeFileSync(join(gitWs, 'README.md'), '# Base Repo\nLine 1\n', 'utf8')
    mkdirSync(join(gitWs, 'src'), { recursive: true })
    writeFileSync(join(gitWs, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8')
    execFileSync('git', ['init'], { cwd: gitWs })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'add', '-A'], {
      cwd: gitWs
    })
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'init'],
      { cwd: gitWs }
    )

    // Initialize plain non-Git folder
    writeFileSync(join(plainWs, 'hello.txt'), 'initial\n', 'utf8')
    writeFileSync(join(plainWs, 'obsolete.txt'), 'remove me\n', 'utf8')

    const bridge = createGeminiBridgeSuite({ mockMode: true })
    const events: AgentStreamEvent[] = []
    // Empty home: the developer's real ~/.gemini config (MCP servers, hooks) must not leak into the test
    const auditHome = mkdtempSync(join(tmpdir(), 'gda-audit-home-'))
    tempDirs.push(auditHome)
    const runtime = new DesktopAgentRuntime({
      dataDir,
      defaultWorkspacePath: plainWs,
      customHomeDir: auditHome,
      transport: bridge.transport,
      browserController: bridge.browserController
    })
    runtime.subscribeStreamEvents((e) => events.push(e))

    try {
      const dummyCtx = {
        conversationId: '',
        turnIndex: 1,
        callId: 'c1',
        agentName: 'coordinator',
        workspaceRoot: gitWs,
        artifactDir: dataDir,
        abortSignal: new AbortController().signal,
        emitProgress: () => {},
        notifyReactiveWakeup: () => {},
        requestUserQuestions: async () => ({})
      }

      // 3a. Verify list_dir
      const listDir = runtime.toolRegistry.resolveTool('list_dir')!
      const listRes = await listDir.execute({ DirectoryPath: gitWs }, dummyCtx)
      expect(listRes.ok).toBe(true)
      expect(listRes.outputText).toContain('[DIR]  src/ (1 item)')
      expect(listRes.outputText).toContain('[FILE] README.md')

      // 3b. Verify HTML search & Markdown converters
      const ddgParsed = parseDuckDuckGoHtmlResults(
        '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Felectron-vite.org%2Fguide">Electron Vite Guide</a><a class="result__snippet">Next gen Electron build tooling.</a>'
      )
      expect(ddgParsed).toHaveLength(1)
      expect(ddgParsed[0]?.url).toBe('https://electron-vite.org/guide')

      const bingTargetB64 = Buffer.from('https://nodejs.org/api/sqlite.html', 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
      const bingParsed = parseBingHtmlResults(
        `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&&p=1&u=a1${bingTargetB64}">Node.js SQLite Docs</a></h2><div class="b_caption"><p>Built-in node:sqlite module.</p></div></li>`
      )
      expect(bingParsed).toHaveLength(1)
      expect(bingParsed[0]?.url).toBe('https://nodejs.org/api/sqlite.html')

      const mdConverted = convertHtmlToCleanMarkdown(
        '<html><head><title>Doc Page</title></head><body><script>evil()</script><main><h1>Hello &amp; Welcome</h1><p>Read <a href="/start">Getting Started</a>.</p><pre><code class="language-ts">const x = 42;</code></pre></main></body></html>',
        'https://example.com/docs/intro'
      )
      expect(mdConverted.title).toBe('Doc Page')
      expect(mdConverted.markdown).toContain('# Hello & Welcome')
      expect(mdConverted.markdown).toContain('[Getting Started](https://example.com/start)')
      expect(mdConverted.markdown).toContain('```ts\nconst x = 42;\n```')
      expect(mdConverted.markdown).not.toContain('evil()')

      // 3c. Verify updateConversationWorkspace
      const conv = await runtime.createConversation({ workspacePath: plainWs, mode: 'swarm' })
      dummyCtx.conversationId = conv.id
      const updatedSummary = await runtime.updateConversationWorkspace(conv.id, gitWs)
      expect(updatedSummary.workspacePath).toBe(gitWs)
      expect(
        events.some(
          (e) => e.type === 'conversation:updated' && e.conversation.workspacePath === gitWs
        )
      ).toBe(true)

      // 3d. Verify Swarm Git worktree isolation + preview + merge (even with uncommitted worker files!)
      const swarmTool = runtime.toolRegistry.resolveTool('swarm')!
      const swarmState = runtime.store.getConversation(conv.id)!.swarmId!
      const allocated = await runtime.worktreeManager.allocateWorkspace({
        baseWorkspacePath: gitWs,
        scopeId: swarmState,
        agentName: 'coder-1',
        mode: 'share'
      })
      runtime.store.upsertSwarmMember({
        swarmId: swarmState,
        name: 'coder-1',
        role: 'worker',
        addedBy: 'coordinator',
        model: '4-carbon@high',
        state: 'waiting',
        workspaceMode: 'share',
        effectiveWorkspacePath: allocated.effectiveWorkspacePath,
        branchName: allocated.branchName,
        lastReadSeq: 0,
        createdAt: new Date().toISOString()
      })

      writeFileSync(
        join(allocated.effectiveWorkspacePath, 'src', 'app.ts'),
        'export const v = 2;\n',
        'utf8'
      )
      writeFileSync(
        join(allocated.effectiveWorkspacePath, 'src', 'feature.ts'),
        'export const feat = true;\n',
        'utf8'
      )

      const previewRes = await swarmTool.execute(
        { action: 'merge', name: 'coder-1', dryRun: true },
        dummyCtx
      )
      expect(previewRes.ok).toBe(true)
      expect(previewRes.outputText).toContain('src/app.ts')
      expect(previewRes.outputText).toContain('src/feature.ts')
      expect(existsSync(join(gitWs, 'src', 'feature.ts'))).toBe(false)

      const mergeRes = await swarmTool.execute(
        { action: 'merge', name: 'coder-1', dryRun: false },
        dummyCtx
      )
      expect(mergeRes.ok).toBe(true)
      expect(readFileSync(join(gitWs, 'src', 'app.ts'), 'utf8')).toContain('v = 2')
      expect(existsSync(join(gitWs, 'src', 'feature.ts'))).toBe(true)

      // 3e. Verify non-Git directory baseline 3-way sync (addition, modification, deletion)
      const plainAlloc = await runtime.worktreeManager.allocateWorkspace({
        baseWorkspacePath: plainWs,
        scopeId: 'plain_scope',
        agentName: 'worker-plain',
        mode: 'share'
      })
      writeFileSync(
        join(plainAlloc.effectiveWorkspacePath, 'hello.txt'),
        'updated by worker\n',
        'utf8'
      )
      writeFileSync(join(plainAlloc.effectiveWorkspacePath, 'added.txt'), 'brand new\n', 'utf8')
      rmSync(join(plainAlloc.effectiveWorkspacePath, 'obsolete.txt'))

      const plainMerge = await runtime.worktreeManager.mergeWorkspaceToBase({
        baseWorkspacePath: plainWs,
        effectiveWorkspacePath: plainAlloc.effectiveWorkspacePath,
        workerName: 'worker-plain',
        dryRun: false
      })
      expect(plainMerge.ok).toBe(true)
      expect(readFileSync(join(plainWs, 'hello.txt'), 'utf8')).toBe('updated by worker\n')
      expect(readFileSync(join(plainWs, 'added.txt'), 'utf8')).toBe('brand new\n')
      expect(existsSync(join(plainWs, 'obsolete.txt'))).toBe(false)
    } finally {
      await runtime.shutdown()
      bridge.dispose()
    }
  })

  it('4. verifies closed-loop flows: ask_question direct-chat deadlock prevention & /plan approveArtifactPlan closed <ag:results> pair', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gda-audit-loop-'))
    const wsDir = mkdtempSync(join(tmpdir(), 'gda-audit-loopws-'))
    tempDirs.push(dataDir, wsDir)

    const bridge = createGeminiBridgeSuite({ mockMode: true })
    const acct = bridge.accountPool.listAccounts()[0]!
    bridge.accountPool.updateAccountAuth(acct.id, true, 'tester@gemini.local')

    const capturedPrompts: string[] = []
    let turnNum = 0

    bridge.transport.setMockTurnResponder(({ text }): RawStreamChunk[] => {
      capturedPrompts.push(text)
      turnNum++
      const nonceMatch = /\[ATCP:([a-z0-9]{6})/.exec(text)
      const nonce = nonceMatch?.[1] ?? 'abc123'

      if (turnNum === 1) {
        return [
          {
            type: 'session_bound',
            accountId: acct.id,
            geminiChatId: 'c_loop_test',
            chatUrl: 'https://gemini.google.com/app/c_loop_test'
          },
          {
            type: 'text_delta',
            delta: `Clarifying target DB.\n\`\`\`xml\n<ag:batch:${nonce}><ag:call:${nonce} id="q1" name="ask_question"><ag:args:${nonce}>{"questions":[{"question":"Which DB?","options":["SQLite","Postgres"]}]}</ag:args:${nonce}></ag:call:${nonce}></ag:batch:${nonce}>\n\`\`\``
          },
          { type: 'turn_complete', finishReason: 'stop' }
        ]
      }

      if (turnNum === 2) {
        const artDirMatch = /Conversation Artifact Directory:\s*(.+)/.exec(capturedPrompts[0]!)
        const artDir = artDirMatch?.[1]?.trim().replace(/\\/g, '/') ?? wsDir.replace(/\\/g, '/')
        return [
          {
            type: 'text_delta',
            delta: `Writing plan.\n<ag:batch:${nonce}><ag:call:${nonce} id="p1" name="write_file"><ag:args:${nonce}>{"Path":"${artDir}/implementation_plan.md","Content":"# Plan\\nUse SQLite","Overwrite":true,"ArtifactMetadata":{"Summary":"DB Plan","UserFacing":true,"RequestFeedback":true}}</ag:args:${nonce}></ag:call:${nonce}></ag:batch:${nonce}>`
          },
          { type: 'turn_complete', finishReason: 'stop' }
        ]
      }

      return [
        { type: 'text_delta', delta: 'Implementation completed cleanly!' },
        { type: 'turn_complete', finishReason: 'stop' }
      ]
    })

    const planHome = mkdtempSync(join(tmpdir(), 'gda-audit-home-'))
    tempDirs.push(planHome)
    const runtime = new DesktopAgentRuntime({
      dataDir,
      defaultWorkspacePath: wsDir,
      customHomeDir: planHome,
      transport: bridge.transport,
      browserController: bridge.browserController
    })

    let pendingReqId = ''
    let planArtifactId = ''
    let finalDone = false

    runtime.subscribeStreamEvents((ev) => {
      if (ev.type === 'question:requested') {
        pendingReqId = ev.request.requestId
      }
      if (ev.type === 'artifact:upserted' && ev.artifact.requestFeedback && !ev.artifact.approved) {
        planArtifactId = ev.artifact.id
      }
      if (ev.type === 'run:status' && !ev.running && turnNum >= 3) {
        finalDone = true
      }
    })

    try {
      const conv = await runtime.createConversation({ workspacePath: wsDir })
      await runtime.sendUserMessage({
        conversationId: conv.id,
        text: '/plan Design database layer'
      })

      for (let i = 0; i < 40 && !pendingReqId; i++) {
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(pendingReqId).toBeTruthy()

      // User types directly in chat while ask_question is pending -> must NOT deadlock!
      await runtime.sendUserMessage({
        conversationId: conv.id,
        text: 'Use SQLite WAL mode'
      })

      for (let i = 0; i < 40 && !planArtifactId; i++) {
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(planArtifactId).toBeTruthy()

      await runtime.approveArtifactPlan(planArtifactId, 'Go ahead!')

      for (let i = 0; i < 40 && !finalDone; i++) {
        await new Promise((r) => setTimeout(r, 50))
      }

      expect(turnNum).toBe(3)
      expect(capturedPrompts[1]).toContain('Use SQLite WAL mode')
      expect(capturedPrompts[2]).toContain('name="write_file" ok="true"')
      expect(capturedPrompts[2]).toContain('[Plan Approved]')
      expect(capturedPrompts[2]).toContain('Go ahead!')
    } finally {
      await runtime.shutdown()
      bridge.dispose()
    }
  })
})
