import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import {
  buildLocalAgentSkillPromptAppendix,
  expandCustomLocalSkillPrompt,
  prepareLocalAgentSkillMount
} from '../localAgentSkillMount'

describe('prepareLocalAgentSkillMount', () => {
  let root: string
  let agentsDataRoot: string
  let homeDir: string
  let cherrySkillDir: string
  let overrideSkillDir: string

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-skill-mount-'))
    agentsDataRoot = path.join(root, 'agents')
    homeDir = path.join(root, 'home')
    cherrySkillDir = path.join(root, 'cherry-skills', 'react-review')
    overrideSkillDir = path.join(root, 'cherry-skills', 'shared-skill')
    await fs.mkdir(cherrySkillDir, { recursive: true })
    await fs.mkdir(overrideSkillDir, { recursive: true })
    await fs.writeFile(path.join(cherrySkillDir, 'SKILL.md'), '# Cherry React Review', 'utf8')
    await fs.writeFile(path.join(overrideSkillDir, 'SKILL.md'), '# Cherry Override', 'utf8')
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  it('returns none when no skills are attached', async () => {
    await expect(
      prepareLocalAgentSkillMount({
        agentId: 'agent-1',
        presetId: 'claude',
        baseEnv: {},
        skills: [],
        agentsDataRoot,
        homeDir
      })
    ).resolves.toEqual({ mode: 'none' })
  })

  it('stages a Claude local plugin directory and prunes stale links', async () => {
    const staleDir = path.join(agentsDataRoot, 'agent-claude', 'local-skill-plugin', 'skills', 'stale-skill')
    await fs.mkdir(staleDir, { recursive: true })

    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-claude',
      presetId: 'claude',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })

    expect(result.mode).toBe('claude-plugin')
    if (result.mode !== 'claude-plugin') return
    const manifest = JSON.parse(
      await fs.readFile(path.join(result.pluginPath, '.claude-plugin', 'plugin.json'), 'utf8')
    )
    expect(manifest.name).toBe('cherry-agent-skills')
    const entries = await fs.readdir(path.join(result.pluginPath, 'skills'))
    expect(entries).toEqual(['react-review'])
    expect(await fs.readFile(path.join(result.pluginPath, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry React Review'
    )
  })

  it('skips Claude plugin skills already discoverable natively when interactive, and stages all when headless', async () => {
    const nativeClaudeSkill = path.join(homeDir, '.claude', 'skills', 'react-review')
    const nativeAgentsSkill = path.join(homeDir, '.agents', 'skills', 'shared-skill')
    await fs.mkdir(nativeClaudeSkill, { recursive: true })
    await fs.mkdir(nativeAgentsSkill, { recursive: true })
    await fs.writeFile(path.join(nativeClaudeSkill, 'SKILL.md'), '# Native React', 'utf8')
    await fs.writeFile(path.join(nativeAgentsSkill, 'SKILL.md'), '# Native Shared', 'utf8')

    const skills = [
      {
        id: 's1',
        name: 'React Review',
        folderName: 'react-review',
        description: 'Review React code',
        directory: cherrySkillDir
      },
      {
        id: 's2',
        name: 'Shared Skill',
        folderName: 'shared-skill',
        description: 'Already in ~/.agents/skills',
        directory: overrideSkillDir
      }
    ]

    const interactiveAllNative = await prepareLocalAgentSkillMount({
      agentId: 'agent-claude-dedupe',
      presetId: 'claude',
      baseEnv: {},
      skills,
      agentsDataRoot,
      homeDir,
      headless: false
    })
    expect(interactiveAllNative).toEqual({ mode: 'none' })

    const cherryOnlyDir = path.join(root, 'cherry-skills', 'cherry-only')
    await fs.mkdir(cherryOnlyDir, { recursive: true })
    await fs.writeFile(path.join(cherryOnlyDir, 'SKILL.md'), '# Cherry Only', 'utf8')
    const partial = await prepareLocalAgentSkillMount({
      agentId: 'agent-claude-dedupe',
      presetId: 'claude',
      baseEnv: {},
      skills: [
        ...skills,
        {
          id: 's3',
          name: 'Cherry Only',
          folderName: 'cherry-only',
          description: 'Only in Cherry',
          directory: cherryOnlyDir
        }
      ],
      agentsDataRoot,
      homeDir,
      headless: false
    })
    expect(partial.mode).toBe('claude-plugin')
    if (partial.mode === 'claude-plugin') {
      expect(await fs.readdir(path.join(partial.pluginPath, 'skills'))).toEqual(['cherry-only'])
    }

    const headless = await prepareLocalAgentSkillMount({
      agentId: 'agent-claude-dedupe',
      presetId: 'claude',
      baseEnv: {},
      skills,
      agentsDataRoot,
      homeDir,
      headless: true
    })
    expect(headless.mode).toBe('claude-plugin')
    if (headless.mode === 'claude-plugin') {
      expect((await fs.readdir(path.join(headless.pluginPath, 'skills'))).sort()).toEqual([
        'react-review',
        'shared-skill'
      ])
    }
  })

  it('builds a CODEX_HOME overlay merging native and Cherry skills with Cherry override precedence', async () => {
    const realCodexHome = path.join(homeDir, '.codex')
    const nativeSharedSkill = path.join(realCodexHome, 'skills', 'shared-skill')
    const nativeOnlySkill = path.join(realCodexHome, 'skills', 'native-only')
    await fs.mkdir(nativeSharedSkill, { recursive: true })
    await fs.mkdir(nativeOnlySkill, { recursive: true })
    await fs.writeFile(path.join(realCodexHome, 'auth.json'), '{"token":"abc"}', 'utf8')
    await fs.writeFile(path.join(nativeSharedSkill, 'SKILL.md'), '# Native Shared', 'utf8')
    await fs.writeFile(path.join(nativeOnlySkill, 'SKILL.md'), '# Native Only', 'utf8')

    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-codex',
      presetId: 'codex',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        },
        {
          id: 's2',
          name: 'Shared Skill',
          folderName: 'shared-skill',
          description: 'Override native skill',
          directory: overrideSkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })

    expect(result.mode).toBe('home-overlay')
    if (result.mode !== 'home-overlay') return
    const overlayHome = result.envOverrides.CODEX_HOME
    expect(overlayHome).toBeTruthy()
    expect(await fs.readFile(path.join(overlayHome, 'auth.json'), 'utf8')).toBe('{"token":"abc"}')
    expect(await fs.readFile(path.join(overlayHome, 'skills', 'native-only', 'SKILL.md'), 'utf8')).toBe('# Native Only')
    expect(await fs.readFile(path.join(overlayHome, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry React Review'
    )
    expect(await fs.readFile(path.join(overlayHome, 'skills', 'shared-skill', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry Override'
    )
  })

  it('falls back to MCP skills bridge for presets without a native skillMount spec', async () => {
    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-acp',
      presetId: 'devin',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })
    expect(result).toEqual({ mode: 'fallback', reason: 'no-native-mount-spec' })

    const appendix = buildLocalAgentSkillPromptAppendix([
      {
        id: 's1',
        name: 'React Review',
        folderName: 'react-review',
        description: 'Review React code',
        directory: cherrySkillDir
      }
    ])
    expect(appendix).toContain('<attached_skills>')
    expect(appendix).toContain('cherry_skills')
    expect(appendix).toContain('React Review')
  })

  it('expands slash commands and composer skill chips for bridge and native modes and skips unmatched skills', async () => {
    const attached = [
      {
        id: 's1',
        name: 'React Review',
        folderName: 'react-review',
        description: 'Review React code',
        directory: cherrySkillDir
      }
    ]
    const makeMessage = (text: string, metadata?: Record<string, unknown>) =>
      ({
        id: 'm1',
        role: 'user',
        data: { parts: [{ type: 'text', text, ...(metadata ? { providerMetadata: metadata } : {}) }] }
      }) as unknown as AgentSessionMessageEntity

    const firstText = (message: AgentSessionMessageEntity) => {
      const part = message.data.parts?.[0]
      if (!part || part.type !== 'text') throw new Error('Expected text part')
      return part.text
    }

    const slashBridge = await expandCustomLocalSkillPrompt(
      makeMessage('/skill:react-review check hooks'),
      attached,
      true
    )
    expect(firstText(slashBridge)).toContain('`cherry_skills` MCP server')
    expect(firstText(slashBridge)).toContain('"react-review"')
    expect(firstText(slashBridge)).toContain('check hooks')

    const slashNative = await expandCustomLocalSkillPrompt(
      makeMessage('/skill:react-review check hooks'),
      attached,
      false
    )
    expect(firstText(slashNative)).toContain(JSON.stringify(path.join(cherrySkillDir, 'SKILL.md')))
    expect(firstText(slashNative)).toContain('check hooks')

    const chipMessage = makeMessage('Use /react-review here', {
      cherry: {
        composer: {
          version: 1,
          tokens: [
            {
              index: 0,
              kind: 'skill',
              id: 'skill:react-review',
              label: 'React Review',
              promptText: '/react-review',
              textOffset: 4
            }
          ]
        }
      }
    })
    const chipBridge = await expandCustomLocalSkillPrompt(chipMessage, attached, true)
    expect(firstText(chipBridge)).toContain('`cherry_skills` MCP server')
    expect(firstText(chipBridge)).toContain('Use ')
    expect(firstText(chipBridge)).toContain(' here')

    const chipNative = await expandCustomLocalSkillPrompt(chipMessage, attached, false)
    expect(firstText(chipNative)).toContain(JSON.stringify(path.join(cherrySkillDir, 'SKILL.md')))

    const unmatched = makeMessage('/skill:workspace-only run')
    await expect(expandCustomLocalSkillPrompt(unmatched, attached, true)).resolves.toBe(unmatched)
  })

  it.each([
    { presetId: 'opencode', envVar: 'OPENCODE_CONFIG_CONTENT' },
    { presetId: 'kilo', envVar: 'KILO_CONFIG_CONTENT' }
  ] as const)(
    'stages mounted-skills and merges $envVar paths without losing existing JSONC config',
    async ({ presetId, envVar }) => {
      const staleDir = path.join(agentsDataRoot, `agent-${presetId}`, 'mounted-skills', 'stale-skill')
      await fs.mkdir(staleDir, { recursive: true })

      const first = await prepareLocalAgentSkillMount({
        agentId: `agent-${presetId}`,
        presetId,
        baseEnv: {
          [envVar]:
            '{ // existing user override\n"share": "disabled", "skills": { "urls": ["https://example.com/skills"], "paths": ["/team/skills"], }, }'
        },
        skills: [
          {
            id: 's1',
            name: 'React Review',
            folderName: 'react-review',
            description: 'Review React code',
            directory: cherrySkillDir
          }
        ],
        agentsDataRoot,
        homeDir
      })

      expect(first.mode).toBe('config-content')
      if (first.mode !== 'config-content') return
      expect(await fs.readdir(first.skillsDir)).toEqual(['react-review'])
      expect(await fs.readFile(path.join(first.skillsDir, 'react-review', 'SKILL.md'), 'utf8')).toBe(
        '# Cherry React Review'
      )
      const parsed = JSON.parse(first.envOverrides[envVar])
      expect(parsed).toEqual({
        share: 'disabled',
        skills: {
          urls: ['https://example.com/skills'],
          paths: ['/team/skills', first.skillsDir]
        }
      })

      // Idempotent merge avoids duplicating skillsDir.
      const second = await prepareLocalAgentSkillMount({
        agentId: `agent-${presetId}`,
        presetId,
        baseEnv: first.envOverrides,
        skills: [
          {
            id: 's1',
            name: 'React Review',
            folderName: 'react-review',
            description: 'Review React code',
            directory: cherrySkillDir
          }
        ],
        agentsDataRoot,
        homeDir
      })
      expect(second.mode).toBe('config-content')
      if (second.mode !== 'config-content') return
      expect(JSON.parse(second.envOverrides[envVar]).skills.paths).toEqual(['/team/skills', first.skillsDir])
    }
  )

  it('falls back cleanly when existing OPENCODE_CONFIG_CONTENT is invalid JSON', async () => {
    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-oc-bad',
      presetId: 'opencode',
      baseEnv: { OPENCODE_CONFIG_CONTENT: '{not valid json' },
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })
    expect(result).toEqual({ mode: 'fallback', reason: 'invalid-existing-config-content' })
  })

  it.each([
    { presetId: 'qwen', envVar: 'QWEN_HOME', homeSegs: ['.qwen'], platform: 'darwin' as const },
    { presetId: 'kimi', envVar: 'KIMI_CODE_HOME', homeSegs: ['.kimi-code'], platform: 'darwin' as const },
    { presetId: 'copilot', envVar: 'COPILOT_HOME', homeSegs: ['.copilot'], platform: 'darwin' as const },
    { presetId: 'pi-acp', envVar: 'PI_CODING_AGENT_DIR', homeSegs: ['.pi', 'agent'], platform: 'darwin' as const },
    { presetId: 'omp', envVar: 'PI_CODING_AGENT_DIR', homeSegs: ['.omp', 'agent'], platform: 'darwin' as const },
    { presetId: 'mistral-vibe', envVar: 'VIBE_HOME', homeSegs: ['.vibe'], platform: 'darwin' as const },
    {
      presetId: 'codebuddy-code',
      envVar: 'CODEBUDDY_CONFIG_DIR',
      homeSegs: ['.codebuddy'],
      platform: 'darwin' as const
    },
    { presetId: 'zcode', envVar: 'ZCODE_HOME', homeSegs: ['.zcode'], platform: 'darwin' as const },
    { presetId: 'grok-build', envVar: 'GROK_HOME', homeSegs: ['.grok'], platform: 'darwin' as const },
    { presetId: 'hermes', envVar: 'HERMES_HOME', homeSegs: ['.hermes'], platform: 'darwin' as const },
    { presetId: 'hermes', envVar: 'HERMES_HOME', homeSegs: ['AppData', 'Local', 'hermes'], platform: 'win32' as const }
  ])(
    'builds a home-overlay for $presetId ($platform) via $envVar',
    async ({ presetId, envVar, homeSegs, platform }) => {
      const realHome = path.join(homeDir, ...homeSegs)
      const nativeSkill = path.join(realHome, 'skills', 'native-skill')
      await fs.mkdir(nativeSkill, { recursive: true })
      await fs.writeFile(path.join(nativeSkill, 'SKILL.md'), '# Native', 'utf8')
      await fs.writeFile(path.join(realHome, 'settings.json'), '{"ok":true}', 'utf8')

      const result = await prepareLocalAgentSkillMount({
        agentId: `agent-${presetId}-${platform}`,
        presetId,
        baseEnv: {},
        skills: [
          {
            id: 's1',
            name: 'React Review',
            folderName: 'react-review',
            description: 'Review React code',
            directory: cherrySkillDir
          }
        ],
        agentsDataRoot,
        homeDir,
        platform
      })

      expect(result.mode).toBe('home-overlay')
      if (result.mode !== 'home-overlay') return
      const overlayHome = result.envOverrides[envVar]
      expect(await fs.readFile(path.join(overlayHome, 'settings.json'), 'utf8')).toBe('{"ok":true}')
      expect(await fs.readFile(path.join(overlayHome, 'skills', 'native-skill', 'SKILL.md'), 'utf8')).toBe('# Native')
      expect(await fs.readFile(path.join(overlayHome, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
        '# Cherry React Review'
      )
    }
  )

  it('falls back when OMP uses a named profile and preserves CLI-created top-level overlay state', async () => {
    const ompNamed = await prepareLocalAgentSkillMount({
      agentId: 'agent-omp-named',
      presetId: 'omp',
      baseEnv: { OMP_PROFILE: 'work' },
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })
    expect(ompNamed).toEqual({ mode: 'fallback', reason: 'omp-named-profile' })

    const realQwenHome = path.join(homeDir, '.qwen')
    await fs.mkdir(path.join(realQwenHome, 'sessions'), { recursive: true })
    await fs.writeFile(path.join(realQwenHome, 'sessions', 'from-real.jsonl'), 'real', 'utf8')
    const staleRealEntry = path.join(realQwenHome, 'obsolete.json')
    await fs.writeFile(staleRealEntry, '{}', 'utf8')

    const overlayRoot = path.join(agentsDataRoot, 'agent-qwen-preserve', 'home-overlay-qwen_home')
    const cliSessionsDir = path.join(overlayRoot, 'sessions')
    await fs.mkdir(cliSessionsDir, { recursive: true })
    await fs.writeFile(path.join(cliSessionsDir, 'run-1.jsonl'), 'keep-me', 'utf8')
    await fs.mkdir(path.join(overlayRoot, 'logs'), { recursive: true })
    await fs.writeFile(path.join(overlayRoot, 'logs', 'cli.log'), 'log', 'utf8')
    await fs.symlink(staleRealEntry, path.join(overlayRoot, 'obsolete.json'), 'file')
    await fs.unlink(staleRealEntry)

    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-qwen-preserve',
      presetId: 'qwen',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })

    expect(result.mode).toBe('home-overlay')
    // CLI-created real dirs & files remain intact, missing realHome child is symlinked in, stale symlink is unlinked.
    expect(await fs.readFile(path.join(overlayRoot, 'sessions', 'run-1.jsonl'), 'utf8')).toBe('keep-me')
    expect(await fs.readFile(path.join(overlayRoot, 'sessions', 'from-real.jsonl'), 'utf8')).toBe('real')
    expect(await fs.readFile(path.join(overlayRoot, 'logs', 'cli.log'), 'utf8')).toBe('log')
    await expect(fs.lstat(path.join(overlayRoot, 'obsolete.json'))).rejects.toThrow()
  })
})
