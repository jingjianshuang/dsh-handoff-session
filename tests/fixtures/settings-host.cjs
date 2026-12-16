// Invoked in an isolated child by runtime-settings.test.mjs, never against a user's profile.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { basename, dirname, join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')

const EXISTING = {
  turnsWatch: 8, turnsSoft: 80, turnsUrgent: 120,
  stepsWatch: 160, stepsSoft: 2400, stepsUrgent: 4800,
  contextWatch: 0.30, contextSoft: 0.70, contextUrgent: 0.92,
}
const EXISTING_EFFECTIVE = { ...EXISTING, turnsEnabled: true }
const SAVED = {
  turnsWatch: 10, turnsSoft: 25, turnsUrgent: 55,
  stepsWatch: 2, stepsSoft: 5, stepsUrgent: 8,
  contextWatch: 0.20, contextSoft: 0.35, contextUrgent: 0.50,
  turnsEnabled: false,
}
const SAVED_EFFECTIVE = { ...SAVED, turnsEnabled: false }
const OTHER = {
  language: 'en', handoffDir: 'custom-handoff-dir', handoffPrompt: 'custom {turn}',
  autoOpenNewSession: false, concludeTurn: false, transcript: false,
  transcriptMaxChars: 10000, transcriptReasoning: true, transcriptToolOutput: false,
  subagents: 'keep', subagentTakeover: false, subagentMaxItems: 3, subagentChars: 750,
}
const ns = 'session-handoff'
const wireKey = 'sessionHandoffPressure'
const version = '0.3.0-rc.2'
const pkgName = 'dsh-handoff-session'
const readJson = (path) => JSON.parse(fs.readFileSync(path, 'utf8'))
const writeJson = (path, value) => fs.writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const documentState = ({ revision, value, user }) => ({ revision, value, user })

function prepareProfile(dir, extraServices = []) {
  const repo = resolve(__dirname, '../..')
  const manifest = readJson(join(repo, 'package.json'))
  assert.equal(manifest.name, pkgName)
  const dest = join(dir, 'node_modules', pkgName)
  // Use only files declared for distribution; no node_modules copy, global install, or registry access.
  for (const relative of ['package.json', ...fs.globSync(manifest.files, { cwd: repo })]) {
    const from = join(repo, relative), to = join(dest, relative)
    if (!fs.statSync(from).isFile()) continue
    fs.mkdirSync(dirname(to), { recursive: true })
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
  }
  writeJson(join(dir, 'package.json'), {
    name: 'dsh-handoff-integration', private: true,
    dependencies: { [pkgName]: manifest.version }, dsh: { profile: { bundles: [pkgName] } },
  })
  writeJson(join(dir, 'cordis.patch.yml'), [{ id: ns, name: pkgName, config: { ...OTHER, ...EXISTING } }])
  const services = [
    'system-prompt', 'tools', 'tool-registry-native',
    { id: 'session', name: '@deepseek-ai/dsh-session-store' },
    'session-data-persisted', 'session-projection',
    'config-editor', 'settings', 'api-settings-controller',
  ]
  writeJson(join(dir, 'cordis.yml'), [...new Set([...services, ...extraServices])].map(service =>
    typeof service === 'string' ? { id: service, name: `@deepseek-ai/dsh-${service}` } : service))
}

async function makeSession(ctx) {
  const data = await ctx.sessionData.create('settings-test', { cwd: process.cwd() })
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  session.append('turn/start', { turn: 34 })
  for (let step = 1; step <= 4; ++step) session.append('step/start', { turn: 34, step })
  session.append('request/context', { contextWindow: 1000 })
  session.append('assistant/message', {
    turn: 34, step: 4, stream: [],
    message: { id: 'fixture-message', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'none' }, content: [] },
    usage: { inputTokens: 600, outputTokens: 1, totalTokens: 601 },
  }, { surfaceOp: 'append' })
  return session
}

function assertPresentation(wire, assembly, limits, expectedLevel, metricLevels) {
  assert.ok(wire, 'no client-visible pressure projection in the mounted loader tree')
  assert.equal(wire.settingsNs, ns)
  assert.equal(wire.handoffPrompt, OTHER.handoffPrompt)
  assert.equal(wire.autoOpenNewSession, OTHER.autoOpenNewSession)
  assert.equal(wire.level, expectedLevel)
  assert.deepEqual(wire.metrics.map(({ id, value, watch, soft, urgent, enabled = true, level }) => [id, value, watch, soft, urgent, enabled, level]), [
    ['turns', 34, limits.turnsWatch, limits.turnsSoft, limits.turnsUrgent, limits.turnsEnabled !== false, metricLevels[0]],
    ['steps', 4, limits.stepsWatch, limits.stepsSoft, limits.stepsUrgent, true, metricLevels[1]],
    ['context', 0.6, limits.contextWatch, limits.contextSoft, limits.contextUrgent, true, metricLevels[2]],
  ])
  const block = assembly.contexts.find(entry => entry.name === 'session-handoff-pressure')?.text
  assert.ok(block, 'no pressure block at request admission')
  assert.match(block, new RegExp(`^level: ${expectedLevel}$`, 'm'))
  if (limits.turnsEnabled === false) assert.doesNotMatch(block, /^signals:.*turn /m, 'disabled turn metric leaked into pressure signals')
  assert.ok(block.includes(`turn>=${limits.turnsSoft}${limits.turnsEnabled === false ? ' (disabled)' : ''}, step>=${limits.stepsSoft}, context>=${Math.round(limits.contextSoft * 100)}%`), block)
  assert.ok(block.includes(`turn>=${limits.turnsUrgent}${limits.turnsEnabled === false ? ' (disabled)' : ''}, step>=${limits.stepsUrgent}, context>=${Math.round(limits.contextUrgent * 100)}%`), block)
}

async function main(phase) {
  assert.ok(phase === 'save' || phase === 'restart', 'run node --test tests/runtime-settings.test.mjs')
  const cwd = process.cwd(), temp = dirname(cwd), home = join(temp, 'home'), dir = join(home, 'profiles', 'integration')
  assert.match(basename(temp), /^dsh-handoff-settings-/)
  assert.equal(cwd, join(temp, 'work'))
  assert.equal(process.env.DSH_HOME, home)
  assert.equal(process.env.DSH_PROFILE_DIR, dir)
  const installAnchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
  assert.equal(readJson(installAnchor).version, version, 'integration requires the specified DSH release')
  const req = createRequire(installAnchor)
  const app = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-app-boot')).href)
  const { isRemoteJsonValue } = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-typert-protocol')).href)
  if (phase === 'save') prepareProfile(dir)
  const profile = app.loadProfileDirectory('dsh', dir, installAnchor)
  assert.deepEqual(profile.skippedBundles, [])
  assert.deepEqual(profile.layers.map(layer => layer.packageName), [pkgName])
  const profileContext = {
    name: profile.name, dir, cwd, home, installAnchor, patchPath: profile.patchPath,
    startedBundles: [pkgName], overlayPaths: [], telemetryDisabledEnv: '1',
  }
  const resolution = await app.createRuntimeResolution({ home, installAnchor, profile })
  const ctx = await app.boot('dsh', join(dir, 'cordis.yml'), app.readProfilePatches('dsh', profileContext, profile), async root => {
    root.provide('profileContext', profileContext)
    await root.plugin(app.PluginPackages, { resolution })
  })
  try {
    const controller = ctx.settingsController
    const describe = () => {
      const page = controller.describe()
      assert.equal(page.writable, true)
      const found = page.namespaces.filter(row => row.ns === ns)
      assert.equal(found.length, 1, 'expected one writable namespace from the actual bundle entry')
      return found[0]
    }
    const checkStored = (limits, legacy = false) => {
      const persisted = app.loadProfileDirectory('dsh', dir, installAnchor).patches.find(row => row.id === ns).config
      const { turnsEnabled, ...legacyValues } = limits
      assert.deepEqual(persisted, { ...OTHER, ...(legacy ? legacyValues : limits) })
    }
    const a = describe(), b = describe()
    const limits = phase === 'save' ? EXISTING_EFFECTIVE : SAVED_EFFECTIVE
    const { refs, uid } = a.schema
    const fields = refs[uid].dict
    assert.deepEqual(Object.keys(fields).sort(), [...Object.keys(EXISTING), 'turnsEnabled'].sort())
    // rc.5 strips the volatile marker from the client-facing form. Verify both sides.
    const entry = ctx.configEditor.entries().find(row => row.options.id === ns)
    for (const [key, ref] of Object.entries(fields)) {
      assert.equal(entry.fiber.runtime.Config.dict[key].meta.volatile, true)
      assert.equal(refs[ref].type, key === 'turnsEnabled' ? 'boolean' : 'number')
    }
    assert.equal(a.applies, 'live')
    assert.deepEqual(a.value, limits)
    assert.deepEqual(a.user, phase === 'save' ? EXISTING : SAVED_EFFECTIVE,
      'legacy profile config keeps the flag absent but the effective Client value defaults it to true')
    checkStored(limits, phase === 'save')
    const session = await makeSession(ctx)
    const agent = { id: session.id, session, ctx }
    const request = { agent, session, scope: agent }
    const snapshot = () => {
      const block = ctx.sessionProjections.getProjections(session, [wireKey])
      assert.equal(isRemoteJsonValue(block), true,
        'global-only projection must pass the actual Remote lossless JSON guard')
      return block.values[wireKey]
    }
    const before = await ctx.systemPrompt.assemble(request), beforeWire = snapshot()
    const target = beforeWire?.settingsNs
    assert.equal(target, ns, 'the panel must address the namespace supplied by the Host projection')
    if (phase === 'save') {
      assert.equal(a.revision, b.revision)
      const raw = () => fs.readFileSync(profile.patchPath, 'utf8')
      const original = raw()
      for (const patch of [{ turnsWatch: EXISTING.turnsSoft + 1 }, { stepsSoft: EXISTING.stepsSoft + 0.5 }, { contextUrgent: 1.01 }, { turnsEnabled: 1 }]) {
        await assert.rejects(controller.update(target, patch, a.revision), { code: 'settings/rejected' })
        assert.equal(raw(), original, 'invalid edit changed the profile file')
        assert.deepEqual(documentState(describe()), documentState(a), 'invalid edit changed the active values or revision')
      }
      const patch = Object.fromEntries(Object.entries(SAVED).filter(([key, value]) => value !== a.value[key]))
      const saved = await controller.update(target, patch, a.revision)
      assert.ok(saved.revision > a.revision)
      assert.deepEqual(saved.value, SAVED_EFFECTIVE)
      assert.deepEqual(saved.user, SAVED_EFFECTIVE)
      const afterSave = raw()
      await assert.rejects(controller.update(target, { turnsSoft: 40 }, b.revision), { code: 'settings/conflict' })
      assert.equal(raw(), afterSave, 'stale second window changed the profile file')
      assert.deepEqual(documentState(describe()), documentState(saved))
      checkStored(SAVED_EFFECTIVE)
      // This is the actual request admission refresh on an assembly accepted before the save.
      // Keep the same Session/events so only the settings edit can change the level.
      assertPresentation(beforeWire, before, limits, 'watch', ['watch', 'low', 'watch'])
      assertPresentation(snapshot(), ctx.systemPrompt.refreshContext(before, request), SAVED_EFFECTIVE, 'urgent', ['recommended', 'watch', 'urgent'])
    } else {
      assertPresentation(beforeWire, before, SAVED_EFFECTIVE, 'urgent', ['recommended', 'watch', 'urgent'])
    }
  } finally {
    await ctx.fiber.dispose()
  }
  console.log(`verified ${phase} on ${version}`)
}

module.exports = { prepareProfile, EXISTING, EXISTING_EFFECTIVE, SAVED, SAVED_EFFECTIVE, OTHER, ns, wireKey, version, pkgName, readJson, writeJson }

if (require.main === module) main(process.argv[2]).catch(error => {
  console.error(error)
  process.exitCode = 1
})
