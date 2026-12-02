/** Sidebar browser driver: Host tools plus the bridge that reaches the Desktop page. */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { BridgeCore } from './lib/bridge-core.js'
import { registerRoutes } from './lib/routes.js'
import { registerTools } from './lib/tools.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'sidebar-browser-driver'

/** Services required for the tools and the browser transport. */
export const inject = ['tools', 'connection']

/** Plugin config; schemastery fills every default. */
export const Config = z.object({
  // Volatile: an allowlist edit must reach a running plugin. An ordinary field restarts the
  // plugin, which unregisters every tool for a moment — the "unknown tool" gap callers see when
  // they add a host mid-turn. A volatile field is committed into the live reference instead.
  // The default allows every host; set an explicit list to restrict the agent.
  allowedHosts: z.array(String).default(['*']).volatile(),
  mode: z.string().default('act'),
  pollWaitMs: z.natural().default(20_000),
  commandTimeoutMs: z.natural().default(30_000),
  maxSnapshotChars: z.natural().default(8_000),
  maxTabs: z.natural().default(4),
  commandsPerTurn: z.natural().default(30),
  maxUploadBytes: z.natural().default(10 * 1024 * 1024),
  uploadRoots: z.array(String).default([]),
  screenshotDir: z.string().default('temp'),
  screenshotKeepAwake: z.boolean().default(true),
})

/** Whether a parsed config value is a volatile reference (`config.field.get()`). */
function isVolatile(value) {
  return typeof value === 'object' && value !== null && typeof value.get === 'function'
}

/**
 * Validate one allowlist snapshot: every entry must be a string.
 * @param {unknown} value - candidate list.
 * @returns {string[]}
 */
function hostList(value) {
  if (!Array.isArray(value) || value.some(host => typeof host !== 'string')) {
    throw new Error('sidebar-browser-driver: allowedHosts must be an array of strings')
  }
  return value
}

/** Validate the resolved config loudly at load, not at the first tool call. */
function resolveConfig(config) {
  // Read the allowlist through its reference so an edited host list applies to the next command.
  const allowedHosts = isVolatile(config.allowedHosts)
    ? () => hostList(config.allowedHosts.get() ?? ['*'])
    : () => hostList(config.allowedHosts ?? ['*'])
  allowedHosts()
  const { allowedHosts: _reference, ...rest } = config
  const resolved = {
    allowedHosts,
    mode: 'act',
    pollWaitMs: 20_000,
    commandTimeoutMs: 30_000,
    maxSnapshotChars: 8_000,
    maxTabs: 4,
    commandsPerTurn: 30,
    maxUploadBytes: 10 * 1024 * 1024,
    uploadRoots: [],
    screenshotDir: 'temp',
    screenshotKeepAwake: true,
    ...rest,
  }
  if (resolved.mode !== 'act' && resolved.mode !== 'read') {
    throw new Error('sidebar-browser-driver: mode must be "act" or "read"')
  }
  if (typeof resolved.screenshotDir !== 'string') {
    throw new Error('sidebar-browser-driver: screenshotDir must be "temp", "workspace", or a path')
  }
  if (!Array.isArray(resolved.uploadRoots) || resolved.uploadRoots.some(root => typeof root !== 'string')) {
    throw new Error('sidebar-browser-driver: uploadRoots must be an array of strings')
  }
  for (const key of ['pollWaitMs', 'commandTimeoutMs', 'maxSnapshotChars', 'maxTabs', 'commandsPerTurn', 'maxUploadBytes']) {
    if (!Number.isInteger(resolved[key]) || resolved[key] < 1) {
      throw new Error(`sidebar-browser-driver: ${key} must be a positive integer`)
    }
  }
  return resolved
}

/**
 * Parse the simple YAML frontmatter this plugin's own SKILL.md uses.
 * @param {string} raw - file content.
 * @returns {{name: string, description: string, whenToUse?: string, body: string} | undefined}
 */
function parseSkillFile(raw) {
  const text = raw.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  if (!text.startsWith('---\n')) return undefined
  const end = text.indexOf('\n---\n', 4)
  if (end < 0) return undefined
  const head = text.slice(4, end)
  const body = text.slice(end + 5).trim()
  const data = {}
  for (const line of head.split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    let value = line.slice(colon + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (key !== '' && value !== '') data[key] = value
  }
  if (typeof data.name !== 'string' || typeof data.description !== 'string') return undefined
  return {
    name: data.name,
    description: data.description,
    ...(typeof data.whenToUse === 'string' ? { whenToUse: data.whenToUse } : {}),
    body,
  }
}

/**
 * Register the bundled agent skill so `skill`/the catalog can load it with the plugin.
 * A missing skills service or an unreadable file must never prevent the tools from loading.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 */
function registerSkill(ctx) {
  const skills = ctx.get('skills')
  if (skills === undefined) return
  try {
    const packageDir = dirname(fileURLToPath(import.meta.url))
    const skillDir = join(packageDir, 'skills', 'sidebar-browser')
    const file = join(skillDir, 'SKILL.md')
    const parsed = parseSkillFile(readFileSync(file, 'utf8'))
    if (parsed === undefined) {
      ctx.logger?.warn?.('sidebar-browser-driver: skill frontmatter is incomplete; skill not registered')
      return
    }
    skills.register({
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse === undefined ? {} : { whenToUse: parsed.whenToUse }),
      content: parsed.body,
      source: 'bundled',
      path: file,
      resourceBase: { kind: 'directory', path: skillDir },
      invocation: { modelInvocable: true, userInvocable: true },
    })
  } catch (error) {
    ctx.logger?.warn?.(`sidebar-browser-driver: skill not registered: ${String(error)}`)
  }
}

/**
 * Register the browser tools and the exact `/api` routes for this plugin row.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {object} config - resolved row config.
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const core = new BridgeCore({
    pollWaitMs: resolved.pollWaitMs,
    commandTimeoutMs: resolved.commandTimeoutMs,
    commandsPerTurn: resolved.commandsPerTurn,
    allowedHosts: resolved.allowedHosts,
    screenshotKeepAwake: resolved.screenshotKeepAwake,
  })
  ctx.effect(() => registerRoutes(ctx, core))
  registerTools(ctx, core, resolved)
  registerSkill(ctx)
}
