// Real rc.5 commands, storage-json, projection and request refresh in a temporary profile.
// The parent supplies a sanitized environment and bounds each fresh process to 90 seconds.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { basename, dirname, join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { prepareProfile, EXISTING, EXISTING_EFFECTIVE, SAVED, SAVED_EFFECTIVE, OTHER, ns, wireKey, version, pkgName, readJson } = require('./settings-host.cjs')

const COMMAND = 'session-handoff-thresholds'
const SESSION_NUMERIC = {
  turnsWatch: 2, turnsSoft: 3, turnsUrgent: 4,
  stepsWatch: 10, stepsSoft: 20, stepsUrgent: 30,
  contextWatch: 0.7, contextSoft: 0.8, contextUrgent: 0.9,
}
const SESSION = { ...SESSION_NUMERIC, turnsEnabled: false }
const SECOND = {
  turnsWatch: 2, turnsSoft: 3, turnsUrgent: 6,
  stepsWatch: 1, stepsSoft: 2, stepsUrgent: 3,
  contextWatch: 0.05, contextSoft: 0.1, contextUrgent: 0.2,
}
const SECOND_EFFECTIVE = { ...SECOND, turnsEnabled: true }
const ids = ['scope-session-a', 'scope-session-b']
const pressureBlock = assembly => assembly.contexts.find(row => row.name === 'session-handoff-pressure')?.text

async function createSession(ctx, id, cwd, contextWindow) {
  const data = await ctx.sessionData.create(id, { cwd })
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  session.append('turn/start', { turn: 34 })
  for (let step = 1; step <= 4; ++step) session.append('step/start', { turn: 34, step })
  session.append('request/context', { contextWindow })
  session.append('assistant/message', {
    turn: 34, step: 4, stream: [],
    message: { id: `${id}-message`, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: id }, content: [] },
    usage: { inputTokens: 600, outputTokens: 1, totalTokens: 601 },
  }, { surfaceOp: 'append' })
  return session
}

async function main(phase) {
  assert.ok(['scope-save', 'scope-restart', 'scope-restart-cleared'].includes(phase), 'run node --test tests/runtime-settings.test.mjs')
  const cwd = process.cwd(), temp = dirname(cwd), home = join(temp, 'home'), dir = join(home, 'profiles', 'integration')
  assert.match(basename(temp), /^dsh-handoff-settings-/)
  assert.equal(cwd, join(temp, 'work'))
  assert.equal(process.env.DSH_HOME, home)
  assert.equal(process.env.DSH_PROFILE_DIR, dir)
  const installAnchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
  assert.equal(readJson(installAnchor).version, version)
  const storageRoot = join(dir, 'data'), proofPath = join(temp, 'scope-proof.json')
  const workspaces = ids.map(id => join(cwd, id))
  for (const path of workspaces) fs.mkdirSync(path, { recursive: true })
  if (phase === 'scope-save') prepareProfile(dir, [
    'commands', 'fs', 'working-directory', 'storage', 'session-data-persisted', 'session-projection',
    'tool-registry-native',
    { id: 'storage-json', name: '@deepseek-ai/dsh-storage-json', config: { root: storageRoot } },
    { id: 'storage-domain', name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'json' } },
  ])
  const req = createRequire(installAnchor)
  const app = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-app-boot')).href)
  const { isRemoteJsonValue } = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-typert-protocol')).href)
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
    assert.deepEqual(ctx.storage.backend.names(), ['json'], 'must use the actual filesystem backend')
    const sessions = []
    for (const [index, id] of ids.entries()) {
      sessions.push(await createSession(ctx, id, workspaces[index], index ? 2000 : 1000))
    }
    const agents = sessions.map(session => ({ id: session.id, session, ctx }))
    const [a, b] = agents
    assert.ok(ctx.commands.find(a, COMMAND), 'session command was not registered in the actual Host')
    const requests = agents.map(agent => ({ agent, session: agent.session, scope: agent }))
    const original = await Promise.all(requests.map(request => ctx.systemPrompt.assemble(request)))
    const snapshot = agent => {
      const block = ctx.sessionProjections.getProjections(agent.session, [wireKey])
      // This is the same strict check used by forwarded api-session/added events.
      // JSON.stringify alone would silently hide undefined properties.
      assert.equal(isRemoteJsonValue(block), true, 'session projection must be lossless Remote JSON')
      assert.equal(Object.hasOwn(block.values[wireKey], 'cwd'), false,
        'wire view must not resurrect the removed threshold descriptor cwd')
      return block.values[wireKey]
    }
    const invoke = async (agent, request, expectedKind = 'success') => {
      const execution = await ctx.commands.execute(agent, `/${COMMAND} ${JSON.stringify(request)}`, [], new AbortController().signal)
      assert.ok(execution, 'real command dispatcher did not resolve the request')
      assert.equal(execution.result.kind, expectedKind, execution.result.text)
      const response = JSON.parse(execution.result.text)
      assert.equal(response.ok, expectedKind === 'success', execution.result.text)
      if (response.ok) {
        assert.equal(response.version, 1)
        assert.equal(response.available, true)
        assert.equal(response.ns, ns)
        assert.equal(response.sessionId, agent.session.id)
        assert.equal(Object.hasOwn(response, 'cwd'), false, 'session override identity must not depend on workspace cwd')
        assert.equal(typeof response.revision, 'string')
        assert.ok(response.revision.length)
        assert.ok(['number', 'string'].includes(typeof response.globalRevision))
      } else {
        assert.equal(typeof response.code, 'string')
      }
      return response
    }
    const describe = agent => invoke(agent, { action: 'describe' })
    const set = (agent, view, values, kind) => invoke(agent, { action: 'set', expectedRevision: view.revision, values }, kind)
    const clear = (agent, view, kind) => invoke(agent, { action: 'clear', expectedRevision: view.revision }, kind)
    const globalView = () => ctx.settingsController.describe().namespaces.find(row => row.ns === ns)
    const patchText = () => fs.readFileSync(profile.patchPath, 'utf8')
    const storageText = () => Object.fromEntries(fs.globSync('**/*.json', { cwd: storageRoot }).map(path => [path, fs.readFileSync(join(storageRoot, path), 'utf8')]))
    const checkStored = limits => {
      const stored = app.loadProfileDirectory('dsh', dir, installAnchor).patches.find(row => row.id === ns).config
      assert.deepEqual(stored, { ...OTHER, ...limits })
    }
    const checkPresentation = async (agent, limits, source, expectedLevel, metricLevels) => {
      const index = agents.indexOf(agent)
      const view = await describe(agent), wire = snapshot(agent)
      assert.ok(wire, 'missing real session pressure projection')
      assert.equal(view.source, source)
      const effective = limits.turnsEnabled === undefined ? { ...limits, turnsEnabled: true } : limits
      assert.deepEqual(view.effective, effective)
      assert.deepEqual(view.override, source === 'session' ? effective : null)
      const { ok, marker, action, ...descriptor } = view
      assert.deepEqual(wire.sessionThresholds, descriptor, 'projection descriptor differs from the actual command descriptor')
      assert.equal(wire.level, expectedLevel)
      assert.deepEqual(wire.metrics.map(({ id, value, watch, soft, urgent, enabled = true, level }) => [id, value, watch, soft, urgent, enabled, level]), [
        ['turns', 34, limits.turnsWatch, limits.turnsSoft, limits.turnsUrgent, limits.turnsEnabled !== false, metricLevels[0]],
        ['steps', 4, limits.stepsWatch, limits.stepsSoft, limits.stepsUrgent, true, metricLevels[1]],
        ['context', index ? 0.3 : 0.6, limits.contextWatch, limits.contextSoft, limits.contextUrgent, true, metricLevels[2]],
      ])
      // Refresh the assembly admitted before all edits; there is no new model step or assembly.
      const block = pressureBlock(ctx.systemPrompt.refreshContext(original[index], requests[index]))
      assert.ok(block, 'missing request-admission pressure context')
      assert.match(block, new RegExp(`^level: ${expectedLevel}$`, 'm'))
      if (effective.turnsEnabled === false) assert.doesNotMatch(block, /^signals:.*turn /m, 'disabled turn metric leaked into pressure signals')
      for (const [tier, key] of [['watch', 'Watch'], ['recommended', 'Soft'], ['urgent', 'Urgent']]) {
        assert.ok(block.includes(`${tier} at turn>=${limits[`turns${key}`]}${limits.turnsEnabled === false ? ' (disabled)' : ''}, step>=${limits[`steps${key}`]}, context>=${Math.round(limits[`context${key}`] * 100)}%`), block)
      }
      assert.equal(wire.metrics.find(row => row.id === 'context').value, 600 / (index ? 2000 : 1000))
      return view
    }
    const rejectUnchanged = async (agent, view, request) => {
      const disk = storageText(), patch = patchText()
      await invoke(agent, request, 'error')
      const current = await describe(agent)
      const comparable = ({ action, marker, ok, ...descriptor }) => descriptor
      assert.deepEqual(comparable(current), comparable(view), 'rejected mutation changed effective values or revision')
      assert.deepEqual(storageText(), disk, 'rejected mutation changed the storage record')
      assert.equal(patchText(), patch, 'session mutation changed global profile settings')
    }

    if (phase === 'scope-save') {
      checkStored(EXISTING)
      const initialPatch = patchText()
      const aWindow1 = await checkPresentation(a, EXISTING, 'global', 'watch', ['watch', 'low', 'watch'])
      const aWindow2 = await describe(a)
      const bInitial = await checkPresentation(b, EXISTING, 'global', 'watch', ['watch', 'low', 'watch'])
      assert.equal(aWindow1.revision, aWindow2.revision, 'two windows of one session must see one revision')
      assert.notEqual(aWindow1.revision, bInitial.revision, 'empty records must be bound to session identity')
      const { contextUrgent, ...missingField } = SESSION
      for (const values of [
        { ...SESSION, turnsWatch: -1 }, { ...SESSION, stepsSoft: 7.5 },
        { ...SESSION_NUMERIC, contextUrgent: 1.01 }, { ...SESSION_NUMERIC, turnsWatch: 41 },
        { ...SESSION, stepsWatch: null }, missingField, { ...SESSION, foreign: 1 },
      ]) await rejectUnchanged(a, aWindow1, { action: 'set', expectedRevision: aWindow1.revision, values })
      // Reject one write at the actual opened JSON unit, then restore it. The real
      // storage-domain must not publish failed writes into its in-memory table.
      const openedUnits = ctx.storage.backend.get('json').open
      assert.equal(openedUnits.size, 1)
      const unit = [...openedUnits.values()][0], originalPut = unit.putRecord
      let attempted = 0
      unit.putRecord = async () => { ++attempted; throw new Error('fixture: one rejected durable write') }
      try {
        const failed = await invoke(a, { action: 'set', expectedRevision: aWindow1.revision, values: SESSION }, 'error')
        assert.equal(failed.code, 'persistence-failed')
        assert.equal(attempted, 1)
        assert.deepEqual(await describe(a), aWindow1, 'failed backend write changed in-memory settings')
        assert.deepEqual(storageText(), {}, 'failed first save left a visible storage record')
        assert.equal(patchText(), initialPatch)
      } finally { unit.putRecord = originalPut }
      const aSaved = await set(a, aWindow1, SESSION)
      assert.notEqual(aSaved.revision, aWindow1.revision)
      assert.equal(patchText(), initialPatch, 'session save must not write global Config')
      await checkPresentation(a, SESSION, 'session', 'low', ['urgent', 'low', 'low'])
      await checkPresentation(b, EXISTING, 'global', 'watch', ['watch', 'low', 'watch'])
      await rejectUnchanged(a, await describe(a), { action: 'set', expectedRevision: aWindow2.revision, values: SECOND })
      await rejectUnchanged(a, await describe(a), { action: 'clear', expectedRevision: aWindow2.revision })
      await rejectUnchanged(b, bInitial, { action: 'set', expectedRevision: aSaved.revision, values: SECOND })

      const globalBefore = globalView()
      await ctx.settingsController.update(ns, SAVED, globalBefore.revision)
      checkStored(SAVED)
      await checkPresentation(a, SESSION, 'session', 'low', ['urgent', 'low', 'low'])
      await checkPresentation(b, SAVED_EFFECTIVE, 'global', 'watch', ['recommended', 'watch', 'watch'])
      const afterGlobalPatch = patchText()
      const beforeClear = await describe(a), cleared = await clear(a, beforeClear)
      assert.notEqual(cleared.revision, beforeClear.revision)
      assert.equal(patchText(), afterGlobalPatch)
      await checkPresentation(a, SAVED, 'global', 'urgent', ['recommended', 'watch', 'urgent'])
      await rejectUnchanged(a, cleared, { action: 'set', expectedRevision: beforeClear.revision, values: SECOND })
      const savedAgain = await set(a, cleared, SESSION)
      const clearedAgain = await clear(a, savedAgain)
      assert.notEqual(clearedAgain.revision, cleared.revision, 'clear must retain a fresh durable tombstone; ABA returned an old revision')
      await rejectUnchanged(a, clearedAgain, { action: 'set', expectedRevision: cleared.revision, values: SECOND })
      await rejectUnchanged(a, clearedAgain, { action: 'clear', expectedRevision: cleared.revision })
      const final = await set(a, clearedAgain, SECOND)
      await checkPresentation(a, SECOND_EFFECTIVE, 'session', 'urgent', ['urgent', 'urgent', 'urgent'])
      await rejectUnchanged(a, final, { action: 'clear', expectedRevision: clearedAgain.revision })
      await checkPresentation(b, SAVED_EFFECTIVE, 'global', 'watch', ['recommended', 'watch', 'watch'])
      assert.ok(Object.values(storageText()).some(text => {
        const record = JSON.parse(text).record
        return record?.sessionId === a.session.id && !Object.hasOwn(record, 'cwd')
          && JSON.stringify(record.values) === JSON.stringify(SECOND_EFFECTIVE) && typeof record.revision === 'string'
      }), 'successful session save was not written to storage-json')
      fs.writeFileSync(proofPath, JSON.stringify({ ids, workspaces, setRevision: final.revision, staleRevision: clearedAgain.revision, pid: process.pid }))
    } else {
      const proof = readJson(proofPath)
      assert.notEqual(process.pid, proof.pid, 'restart must use a fresh OS process')
      assert.deepEqual(ids, proof.ids)
      assert.deepEqual(workspaces, proof.workspaces)
      checkStored(SAVED)
      const before = await describe(a)
      if (phase === 'scope-restart') {
        assert.equal(before.revision, proof.setRevision, 'fresh process did not reload the same durable record')
        await checkPresentation(a, SECOND_EFFECTIVE, 'session', 'urgent', ['urgent', 'urgent', 'urgent'])
        await checkPresentation(b, SAVED_EFFECTIVE, 'global', 'watch', ['recommended', 'watch', 'watch'])
        await rejectUnchanged(a, before, { action: 'clear', expectedRevision: proof.staleRevision })
        const profileBefore = patchText(), cleared = await clear(a, before)
        assert.notEqual(cleared.revision, before.revision)
        assert.equal(patchText(), profileBefore)
        await checkPresentation(a, SAVED, 'global', 'urgent', ['recommended', 'watch', 'urgent'])
        await rejectUnchanged(a, cleared, { action: 'set', expectedRevision: proof.setRevision, values: SESSION })
        fs.writeFileSync(proofPath, JSON.stringify({ ...proof, clearRevision: cleared.revision, pid: process.pid }))
      } else {
        assert.equal(before.revision, proof.clearRevision, 'restart lost the durable clear tombstone')
        await checkPresentation(a, SAVED, 'global', 'urgent', ['recommended', 'watch', 'urgent'])
        await checkPresentation(b, SAVED_EFFECTIVE, 'global', 'watch', ['recommended', 'watch', 'watch'])
        await rejectUnchanged(a, before, { action: 'set', expectedRevision: proof.setRevision, values: SESSION })
        const saved = await set(a, before, SESSION), cleared = await clear(a, saved)
        assert.notEqual(cleared.revision, before.revision, 'restart set/clear must not recreate the earlier empty revision')
        await rejectUnchanged(a, cleared, { action: 'clear', expectedRevision: before.revision })
        await checkPresentation(a, SAVED, 'global', 'urgent', ['recommended', 'watch', 'urgent'])
      }
    }
    for (const session of sessions) {
      assert.equal([...session.snapshotEvents()].filter(event => event.type === 'step/start').length, 4, 'settings refresh unexpectedly required another model step')
      assert.ok([...session.snapshotEvents()].some(event => event.type === 'command/done'), 'real command lifecycle was not recorded')
    }
  } finally {
    await ctx.fiber.dispose()
  }
  console.log(`verified ${phase} on ${version}`)
}

main(process.argv[2]).catch(error => {
  console.error(error)
  process.exitCode = 1
})
