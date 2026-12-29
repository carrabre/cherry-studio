import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import type * as ShellEnv from '@main/utils/shellEnv'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'

import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import type { AgentRuntimeUserInput } from '../../types'
import { AcpConnection } from '../AcpConnection'

const mocks = vi.hoisted(() => ({
  acquireCapability: vi.fn(),
  acquireBrowser: vi.fn(async () => undefined),
  persistedHashes: new Map<string, string>()
}))

vi.mock('@data/services/AgentSessionContextService', () => ({
  agentSessionContextService: {
    setInjectedPromptHash: vi.fn((id: string, hash: string) => {
      mocks.persistedHashes.set(id, hash)
      return { id, runtimeKind: 'local', localProviderId: 'local-backend', runtimeMeta: { injectedPromptHash: hash } }
    })
  }
}))

vi.mock('../../../agentSession/localContext', () => ({
  localContext: (
    _sessionId: string,
    _agentId: string,
    _anchorId: string,
    target: { kind: string; context?: { id: string; runtimeMeta?: { injectedPromptHash?: string } } }
  ) => {
    const id = target.context?.id ?? 'local-context'
    const hash = mocks.persistedHashes.get(id) ?? target.context?.runtimeMeta?.injectedPromptHash
    return {
      id,
      runtimeKind: 'local',
      localProviderId: 'local-backend',
      ...(hash ? { runtimeMeta: { injectedPromptHash: hash } } : {})
    }
  },
  localBindingMatches: () => true,
  computeLocalAgentProfileSignature: () => '',
  bindLocalContext: (id: string, nativeThreadId: string) => {
    const hash = mocks.persistedHashes.get(id)
    return {
      id,
      runtimeKind: 'local',
      localProviderId: 'local-backend',
      nativeThreadId,
      ...(hash ? { runtimeMeta: { injectedPromptHash: hash } } : {})
    }
  }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ FileManager: { read: vi.fn(), getPhysicalPath: vi.fn() } })
})

vi.mock('@main/utils/shellEnv', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellEnv>()),
  getRawShellEnv: async () => ({ ...process.env })
}))

vi.mock('../../../mcp/localAgentBrowserBridge', () => ({
  LOCAL_AGENT_AUTOMATION_SERVER_NAME: 'automation',
  acquireLocalAgentBrowserLease: mocks.acquireBrowser
}))

vi.mock('../../../mcp/localAgentCapabilityBridge', () => ({
  acquireLocalAgentCapabilityLeases: mocks.acquireCapability
}))

const FAKE_ACP_SCRIPT = `
import { appendFileSync } from 'node:fs'
import readline from 'node:readline'

const mode = process.argv[2] ?? 'native'
const wirePath = process.argv[3]
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  appendFileSync(wirePath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    appendFileSync(
      wirePath,
      JSON.stringify({
        envSnapshot: {
          OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
          QWEN_HOME: process.env.QWEN_HOME ?? null
        }
      }) + '\\n'
    )
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'FakeACP', version: '1.0.0' },
        agentCapabilities:
          mode === 'native'
            ? { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { systemPrompt: {} } }
            : { loadSession: true, mcpCapabilities: { http: false }, sessionCapabilities: {} }
      }
    })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'acp-native-1' } })
  } else if (msg.method === 'session/load') {
    send({ id: msg.id, result: { sessionId: msg.params.sessionId } })
  } else if (msg.method === 'session/prompt') {
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`

function userInput(id: string, text: string): AgentRuntimeUserInput {
  return {
    message: { id, role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
  } as unknown as AgentRuntimeUserInput
}

describe('AcpConnection custom local profile wire payloads', () => {
  let cwd: string
  let scriptPath: string
  let wirePath: string
  const connections: AcpConnection[] = []

  beforeEach(async () => {
    BaseService.resetInstances()
    cwd = await mkdtemp(path.join(tmpdir(), 'acp-custom-profile-'))
    scriptPath = path.join(cwd, 'fake-acp.mjs')
    wirePath = path.join(cwd, 'wire.jsonl')
    await writeFile(scriptPath, FAKE_ACP_SCRIPT, 'utf8')
    appendFileSync(wirePath, '', 'utf8')
    vi.mocked(application.getPath).mockReturnValue(cwd)
  })

  afterEach(async () => {
    await Promise.all(connections.splice(0).map((connection) => connection.close()))
    MockApplicationUtils.resetServices()
    mocks.persistedHashes.clear()
    vi.clearAllMocks()
    await rm(cwd, { recursive: true, force: true })
  })

  async function readWire() {
    const raw = await readFile(wirePath, 'utf8')
    return raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            method?: string
            params?: Record<string, unknown>
            envSnapshot?: { OPENCODE_CONFIG_CONTENT: string | null; QWEN_HOME: string | null }
          }
      )
  }

  function makeConnection(mode: 'native' | 'fallback', sessionId: string) {
    const config: LocalAgentConfiguration = {
      presetId: 'devin',
      enabled: true,
      executableOverride: process.execPath,
      args: [scriptPath, mode, wirePath],
      env: {}
    }
    const launch = localLaunch(config, `provider-${mode}`)
    const connection = new AcpConnection(sessionId, `agent-${mode}`, launch.config, launch.target, false)
    connections.push(connection)
    return connection
  }

  it('sends native systemPrompt and HTTP MCP when advertised', async () => {
    const dispose = vi.fn(async () => {})
    mocks.acquireCapability.mockResolvedValue({
      leases: [
        {
          name: 'cherry_skills',
          url: 'http://127.0.0.1:4600/skills',
          token: 'tok-1',
          headers: { authorization: 'Bearer tok-1' },
          dispose
        }
      ],
      dispose
    })

    const connection = makeConnection('native', 's-native')
    await connection.start(cwd, undefined, false, undefined, { systemPrompt: 'Native prompt.' })
    await connection.send(userInput('m1', 'Hello'))
    await connection.close()

    const frames = await readWire()
    const newSession = frames.find((frame) => frame.method === 'session/new')
    const prompt = frames.find((frame) => frame.method === 'session/prompt')
    expect(newSession?.params?.systemPrompt).toEqual({
      mode: 'append',
      content: [{ type: 'text', text: 'Native prompt.' }]
    })
    expect(newSession?.params?.mcpServers).toEqual([
      {
        type: 'http',
        name: 'cherry_skills',
        url: 'http://127.0.0.1:4600/skills',
        headers: [{ name: 'Authorization', value: 'Bearer tok-1' }]
      }
    ])
    expect(JSON.stringify(prompt?.params?.prompt)).not.toContain('<agent_instructions>')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('falls back to stdio shim MCP and first-turn instructions only when not resuming', async () => {
    const dispose = vi.fn(async () => {})
    mocks.acquireCapability.mockResolvedValue({
      leases: [
        {
          name: 'cherry_skills',
          url: 'http://127.0.0.1:4600/skills',
          token: 'tok-1',
          headers: { authorization: 'Bearer tok-1' },
          dispose
        }
      ],
      dispose
    })

    const fresh = makeConnection('fallback', 's-fallback')
    await fresh.start(cwd, undefined, false, undefined, {
      systemPrompt: 'Fallback prompt.',
      allowSystemPromptFallback: true
    })
    await fresh.send(userInput('m1', 'Turn 1'))
    await fresh.send(userInput('m2', 'Turn 2'))
    await fresh.close()

    const firstFrames = await readWire()
    const newSession = firstFrames.find((frame) => frame.method === 'session/new')
    const freshPrompts = firstFrames.filter((frame) => frame.method === 'session/prompt')
    expect(newSession?.params?.systemPrompt).toBeUndefined()
    expect(newSession?.params?.mcpServers).toEqual([
      expect.objectContaining({
        name: 'cherry_skills',
        env: expect.arrayContaining([
          { name: 'CHERRY_MCP_URL', value: 'http://127.0.0.1:4600/skills' },
          { name: 'CHERRY_MCP_TOKEN', value: 'tok-1' }
        ])
      })
    ])
    expect(freshPrompts).toHaveLength(2)
    expect(JSON.stringify(freshPrompts[0]?.params?.prompt)).toContain(
      '<agent_instructions>\\nFallback prompt.\\n</agent_instructions>'
    )
    expect(JSON.stringify(freshPrompts[1]?.params?.prompt)).not.toContain('<agent_instructions>')

    const resumed = makeConnection('fallback', 's-resume')
    resumed['target'] = {
      ...resumed['target'],
      kind: 'resume',
      context: {
        id: 'local-context',
        runtimeKind: 'local',
        localProviderId: 'local-backend',
        nativeThreadId: 'acp-native-1',
        runtimeMeta: { injectedPromptHash: mocks.persistedHashes.get('local-context') }
      } as never
    }
    resumed['context'] = resumed['target'].context
    await resumed.start(cwd, 'acp-native-1', false, undefined, {
      systemPrompt: 'Fallback prompt.',
      allowSystemPromptFallback: true
    })
    await resumed.send(userInput('m3', 'Resumed unchanged'))
    await resumed.close()

    const resumedUpdated = makeConnection('fallback', 's-resume-updated')
    resumedUpdated['target'] = {
      ...resumedUpdated['target'],
      kind: 'resume',
      context: {
        id: 'local-context',
        runtimeKind: 'local',
        localProviderId: 'local-backend',
        nativeThreadId: 'acp-native-1',
        runtimeMeta: { injectedPromptHash: mocks.persistedHashes.get('local-context') }
      } as never
    }
    resumedUpdated['context'] = resumedUpdated['target'].context
    await resumedUpdated.start(cwd, 'acp-native-1', false, undefined, {
      systemPrompt: 'Updated fallback prompt.',
      allowSystemPromptFallback: true
    })
    await resumedUpdated.send(userInput('m4', 'Resumed updated'))
    await resumedUpdated.close()

    const allFrames = await readWire()
    const loadSession = allFrames.find((frame) => frame.method === 'session/load')
    const allPrompts = allFrames.filter((frame) => frame.method === 'session/prompt')
    expect(loadSession).toBeDefined()
    expect(allPrompts).toHaveLength(4)
    expect(JSON.stringify(allPrompts[2]?.params?.prompt)).not.toContain('<agent_instructions>')
    expect(JSON.stringify(allPrompts[3]?.params?.prompt)).toContain('update=\\"supersedes-prior\\"')
    expect(JSON.stringify(allPrompts[3]?.params?.prompt)).toContain('Updated fallback prompt.')
  })

  it('delivers localSkillMount env overrides to the ACP child process without mutating connection.localRuntime.env', async () => {
    mocks.acquireCapability.mockResolvedValue({ leases: [], dispose: vi.fn(async () => {}) })

    const oc = makeConnection('native', 's-oc-mount')
    const configContent = JSON.stringify({ skills: { paths: ['/tmp/cherry-mounted-skills'] } })
    await oc.start(cwd, undefined, false, undefined, {
      localSkillMount: {
        mode: 'config-content',
        skillsDir: '/tmp/cherry-mounted-skills',
        envOverrides: { OPENCODE_CONFIG_CONTENT: configContent }
      }
    })
    await oc.close()

    const qwen = makeConnection('native', 's-qwen-mount')
    await qwen.start(cwd, undefined, false, undefined, {
      localSkillMount: {
        mode: 'home-overlay',
        envOverrides: { QWEN_HOME: '/tmp/cherry-qwen-overlay' }
      }
    })
    await qwen.close()

    expect(oc.localRuntime.env).toEqual({})
    expect(qwen.localRuntime.env).toEqual({})

    const snapshots = (await readWire()).flatMap((frame) => (frame.envSnapshot ? [frame.envSnapshot] : []))
    expect(snapshots).toEqual([
      { OPENCODE_CONFIG_CONTENT: configContent, QWEN_HOME: null },
      { OPENCODE_CONFIG_CONTENT: null, QWEN_HOME: '/tmp/cherry-qwen-overlay' }
    ])
  })
})
