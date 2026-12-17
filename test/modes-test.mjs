// 工作流 / 短期目标: the store, the route actions, and the per-agent prompt
// sections the composer chips switch.
//
// The point of these tests is the split the feature exists for: definitions are
// global, the PICK is per session, and the injected text follows the pick — not
// the other way round. A goal has no default at all, which is checked explicitly
// because "no goal" must cost zero prompt bytes.

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'umem-modes-'))
process.env.DSH_HOME = home

const { apply } = await import('../index.js')

const dir = join(home, 'memory')
const request = (payload) => ({ json: async () => payload })

// One record per agent: the two sections it was given, and the text each would
// inject RIGHT NOW (the closures read the live pick).
const sections = new Map()
const sectionText = (agent, name) => {
  const list = sections.get(agent) || []
  const hit = list.find((entry) => entry.name === name)
  return hit === undefined ? null : hit.text()
}

const makeAgent = (id, log) => {
  const agent = { id, session: { id }, ctx: null }
  agent.ctx = {
    inject(services, cb) {
      cb({
        systemPrompt: {
          section(def) {
            const list = sections.get(agent) || []
            list.push(def)
            sections.set(agent, list)
            return () => {}
          },
        },
      })
      return { dispose() { if (Array.isArray(log)) log.push(1) } }
    },
  }
  return agent
}

const disposed = []
const agentA = makeAgent('sess-a', disposed)
const agentB = makeAgent('sess-b')
const handlers = new Map()
let route = null
const box = { tools: [], disposers: [] }

const ctx = {
  logger: { info() {}, warn() {} },
  effect(fn) {
    box.disposers.push(fn())
  },
  systemPrompt: { section() { return () => {} } },
  tools: { register(def) { box.tools.push(def); return () => {} } },
  agents: { list: () => [agentA] },
  on(event, handler) {
    handlers.set(event, handler)
    return () => {}
  },
  inject(services, cb) {
    cb({
      get(name) {
        if (name === 'connection') {
          return { fetch: { register(def) { route = def; return () => {} } } }
        }
        if (name === 'tools') return { register(def) { box.tools.push(def); return () => {} } }
        return undefined
      },
      effect(fn) { box.disposers.push(fn()) },
    })
    return () => {}
  },
}

await apply(ctx, { tempMemory: false })
const call = async (payload) => await (await route.fetch(request(payload))).json()

let failed = 0
const check = (label, ok, detail) => {
  if (ok) console.log('PASS  ' + label + (detail === undefined ? '' : '  ' + JSON.stringify(detail)))
  else {
    failed += 1
    console.log('FAIL  ' + label + (detail === undefined ? '' : '  ' + JSON.stringify(detail)))
  }
}

// ---------- storage ---------------------------------------------------------
check('modes: the memory scaffold is still exactly six files', (await readdir(dir)).length === 6, await readdir(dir))
check('modes: no modes.json before the first save', !(await readdir(dir)).includes('modes.json'))

const empty = await call({ action: 'modesLoad' })
check('modes: an empty store reports empty lists and no default', empty.ok && empty.workflows.length === 0 && empty.goals.length === 0 && empty.defaultWorkflow === '')

// ---------- authoring -------------------------------------------------------
const savedFlow = await call({
  action: 'modeSave',
  kind: 'workflow',
  name: '硬件模块验证',
  body: '一次只推进一个模块。先给约束与验收判据，再给最小 demo。',
})
check('modes: a workflow is created and echoed back', savedFlow.ok && savedFlow.workflows.length === 1 && typeof savedFlow.id === 'string', savedFlow.id)
const flowId = savedFlow.id
check('modes: modes.json exists after the first save', (await readdir(dir)).includes('modes.json'))
check('modes: the file is valid JSON on disk', JSON.parse(await readFile(join(dir, 'modes.json'), 'utf8')).workflows.length === 1)

const savedGoal = await call({
  action: 'modeSave',
  kind: 'goal',
  name: '光电赛 A 题',
  body: '本届光电设计大赛 A 题：光照测量与分级报警，宿舍条件验证。',
})
check('modes: a goal is created', savedGoal.ok && savedGoal.goals.length === 1)
const goalId = savedGoal.id

const tooLong = await call({ action: 'modeSave', kind: 'workflow', name: 'x', body: 'y'.repeat(12001) })
check('modes: an over-long body is refused', tooLong.ok === false && tooLong.error.includes('过长'))
const blank = await call({ action: 'modeSave', kind: 'goal', name: '  ', body: 'x' })
check('modes: an empty name is refused', blank.ok === false)

const edited = await call({
  action: 'modeSave',
  kind: 'workflow',
  id: flowId,
  name: '硬件模块验证（改）',
  body: '一次只推进一个模块，用户自己接线，AI 只给最小 demo。',
})
check('modes: editing keeps the id and replaces the body', edited.ok && edited.workflows[0].id === flowId && edited.workflows[0].name.includes('改'))

// ---------- per-session picks ----------------------------------------------
check('modes: agent A gets exactly the two sections', (sections.get(agentA) || []).map((s) => s.name).join(',') === 'user-memory-workflow,user-memory-goal', (sections.get(agentA) || []).map((s) => s.name))
const flowSection = (sections.get(agentA) || []).find((s) => s.name === 'user-memory-workflow')
const goalSection = (sections.get(agentA) || []).find((s) => s.name === 'user-memory-goal')
check('modes: the sections sit between memory (-500) and persona (0)', flowSection.order === -485 && goalSection.order === -480)
check('modes: nothing is injected before any pick or default', sectionText(agentA, 'user-memory-workflow') === '' && sectionText(agentA, 'user-memory-goal') === '')

const picked = await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: flowId })
check('modes: a session pick is stored', picked.ok && picked.session.workflow === flowId && picked.selected.workflowName === '硬件模块验证（改）', picked.session)
check('modes: the pick reaches this agent only', sectionText(agentA, 'user-memory-workflow').includes('硬件模块验证（改）') && (sectionText(agentB, 'user-memory-workflow') ?? '') === '')
check('modes: the injected block is a heading plus the body', sectionText(agentA, 'user-memory-workflow').startsWith('## 当前工作流：硬件模块验证（改）\n\n'))

const pickedGoal = await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'goal', id: goalId })
check('modes: the goal pick is stored and injected', pickedGoal.session.goal === goalId && sectionText(agentA, 'user-memory-goal').includes('光电赛 A 题'))
check(
  'modes: the injected goal says it is session-only',
  sectionText(agentA, 'user-memory-goal').includes('只属于当前会话'),
)

// A finished goal keeps its text but leaves the prompt, like an archived
// temporary entry; the panel still sees it with status done.
const goalBody = '本届光电设计大赛 A 题：光照测量与分级报警，宿舍条件验证。'
const finished = await call({
  action: 'modeSave',
  kind: 'goal',
  id: goalId,
  name: '光电赛 A 题',
  body: goalBody,
  status: 'done',
})
check(
  'modes: a done goal is not injected even when picked',
  finished.ok && finished.goals[0].status === 'done' && sectionText(agentA, 'user-memory-goal') === '',
)
const reopened = await call({
  action: 'modeSave',
  kind: 'goal',
  id: goalId,
  name: '光电赛 A 题',
  body: goalBody,
  status: 'open',
})
check(
  'modes: restoring it injects again',
  reopened.ok &&
    reopened.goals[0].status === 'open' &&
    sectionText(agentA, 'user-memory-goal').includes('光电赛 A 题'),
)

// A second conversation created later sees the default and no goal.
handlers.get('agent/created')({ agent: agentB })
check('modes: a new agent is installed on agent/created', (sections.get(agentB) || []).length === 2)

// Default: explicitly chosen by the user, applied to sessions that never picked.
const asDefault = await call({ action: 'modeDefault', id: flowId })
check('modes: a default workflow is stored', asDefault.ok && asDefault.defaultWorkflow === flowId)
check('modes: the default reaches a session with no pick', sectionText(agentB, 'user-memory-workflow').includes('硬件模块验证（改）'))
check('modes: the default never creates a goal', sectionText(agentB, 'user-memory-goal') === '')

const noDefault = await call({ action: 'modeDefault', id: '' })
check('modes: the default can be cleared', noDefault.ok && noDefault.defaultWorkflow === '' && sectionText(agentB, 'user-memory-workflow') === '')

// Explicit off beats the default; that is the whole reason the sentinel exists.
await call({ action: 'modeDefault', id: flowId })
await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: '__none__' })
check('modes: an explicit "none" beats the default', sectionText(agentA, 'user-memory-workflow') === '')
await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: '' })
check('modes: "" goes back to following the default', sectionText(agentA, 'user-memory-workflow').includes('硬件模块验证（改）'))

await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'goal', id: '__none__' })
check('modes: a goal can be turned off explicitly too', sectionText(agentA, 'user-memory-goal') === '')

// ---------- auto: the model gets a menu, not a body --------------------------
await call({ action: 'modeDefault', id: '' })
const longFlow = await call({
  action: 'modeSave',
  kind: 'workflow',
  name: '长工作流',
  body: '第一行是摘要。\n\n第二段：这里是很长的正文，只在读全文时才该出现。',
})
const autoPick = await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: '__auto__' })
check('modes: "__auto__" is an accepted pick', autoPick.ok && autoPick.session.workflow === '__auto__' && autoPick.autoWorkflow === true)
const menu = sectionText(agentA, 'user-memory-workflow')
check('modes: auto injects a menu instead of the body', menu.includes('自动选择') && menu.includes('硬件模块验证（改）') && menu.includes('workflow_read'), menu)
check('modes: the menu keeps only the first line of a long body', menu.includes('第一行是摘要') && !menu.includes('只在读全文时才该出现'), menu)
const autoRead = box.tools.find((tool) => tool.name === 'workflow_read')
const readBack = await autoRead.execute({ name: '硬件模块验证（改）' })
check('modes: workflow_read returns the whole body', readBack.body.includes('用户自己接线，AI 只给最小 demo') && readBack.kind === 'workflow', JSON.stringify(readBack))
const readGoal = await autoRead.execute({ name: '光电赛 A 题' })
check('modes: workflow_read can read a goal too', readGoal.kind === 'goal' && readGoal.body.includes('光照测量'), JSON.stringify(readGoal))
let readMissing = null
try {
  await autoRead.execute({ name: '不存在的工作流' })
} catch (error) {
  readMissing = error
}
check('modes: workflow_read refuses an unknown name', readMissing !== null)
await call({ action: 'modeDelete', kind: 'workflow', id: longFlow.id })
await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: '' })

// ---------- tree details: outline resident, steps fetched on demand ----------
const savedTree = await call({
  action: 'modeSave',
  kind: 'workflow',
  name: '插件维护',
  body: '## P0 定性\n判据：这次改的是哪一类？\n- P0.a 面板（不影响注入）\n- P0.b 注入文本（缓存冷一次）',
  file: 'plugin.md',
  detail: '## P0.a 面板\n只动面板，不冷缓存。\n\n## P0.b 注入文本\n每个用户的缓存冷一次。\n\n## P1 版本号\n末位加一。',
})
const treeId = savedTree.id
check(
  'modes: a workflow keeps its detail file name',
  savedTree.ok && savedTree.workflows.some((item) => item.id === treeId && item.file === 'plugin.md'),
  savedTree.workflows,
)
const detailOnDisk = await readFile(join(dir, 'workflows', 'plugin.md'), 'utf8').catch(() => '')
check('modes: the detail file lands under workflows/', detailOnDisk.includes('只动面板，不冷缓存'))

await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: treeId })
const injectedTree = sectionText(agentA, 'user-memory-workflow')
check(
  'modes: the prompt keeps the outline and only points at the details',
  injectedTree.includes('P0.b 注入文本') &&
    injectedTree.includes('plugin.md') &&
    injectedTree.includes('不要一次把所有步骤读完') &&
    !injectedTree.includes('只动面板，不冷缓存'),
  injectedTree,
)

const treeRead = await autoRead.execute({ name: '插件维护' })
check(
  'modes: reading the outline lists the available steps',
  treeRead.file === 'plugin.md' && treeRead.steps.join(',') === 'P0.a,P0.b,P1',
  treeRead.steps,
)
const stepRead = await autoRead.execute({ name: '插件维护', step: 'P0.b' })
check(
  'modes: reading one step returns only that section',
  stepRead.body.includes('每个用户的缓存冷一次') && !stepRead.body.includes('只动面板'),
  stepRead.body,
)
let badStep = null
try {
  await autoRead.execute({ name: '插件维护', step: 'P9' })
} catch (error) {
  badStep = error
}
check('modes: an unknown step names the available ones', badStep !== null && String(badStep.message).includes('P0.a'))
let noFileStep = null
try {
  await autoRead.execute({ name: '硬件模块验证（改）', step: 'P1' })
} catch (error) {
  noFileStep = error
}
check('modes: a workflow without details refuses step', noFileStep !== null && String(noFileStep.message).includes('没有详情文件'))

// ---------- graph: next: / gate: --------------------------------------------
const savedGraph = await call({
  action: 'modeSave',
  kind: 'workflow',
  name: '带流程',
  body: '按图走。',
  file: 'graph.md',
  detail:
    '## 1a 单模块\n' +
    'next: 1b（接线完） | 2a（跳过实拍）\n' +
    'gate: user\n' +
    '先讲清硬约束。\n\n' +
    '## 1b 验证\n' +
    'next: 2a\n' +
    '回报数据。\n\n' +
    '## 2a 出图\n' +
    '正文里的 next: 不是元数据。\n\n' +
    '## 2b 收尾\n' +
    '结束。',
})
const graphId = savedGraph.id
await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: graphId })
const injectedGraph = sectionText(agentA, 'user-memory-workflow')
check(
  'modes: the prompt teaches 下一步 and 闸门',
  injectedGraph.includes('下一步') && injectedGraph.includes('闸门') && injectedGraph.includes('不要一次把所有步骤读完'),
  injectedGraph,
)
const firstRead = await autoRead.execute({ name: '带流程', step: '1a' })
check(
  'modes: a step returns its outgoing edges and its gate',
  firstRead.step === '1a' &&
    JSON.stringify(firstRead.next) === JSON.stringify([{ id: '1b', when: '接线完' }, { id: '2a', when: '跳过实拍' }]) &&
    firstRead.gate === 'user',
  JSON.stringify(firstRead),
)
check(
  'modes: meta lines never leak into the step body',
  firstRead.body.includes('先讲清硬约束') && !firstRead.body.includes('next:') && !firstRead.body.includes('gate:'),
  firstRead.body,
)
const chainedRead = await autoRead.execute({ name: '带流程', step: '1b' })
check('modes: an explicit next: wins over the plain chain', chainedRead.next.length === 1 && chainedRead.next[0].id === '2a', chainedRead.next)
const implicitRead = await autoRead.execute({ name: '带流程', step: '2a' })
check(
  'modes: a step without next: falls through to the following section',
  implicitRead.next.length === 1 && implicitRead.next[0].id === '2b' && implicitRead.body.includes('正文里的 next: 不是元数据'),
  JSON.stringify(implicitRead),
)
const lastRead = await autoRead.execute({ name: '带流程', step: '2b' })
check('modes: the last step has no next step', Array.isArray(lastRead.next) && lastRead.next.length === 0, lastRead.next)
const plainRead = await autoRead.execute({ name: '插件维护', step: 'P0.a' })
check(
  'modes: two plain sections still chain by order',
  plainRead.next.length === 1 && plainRead.next[0].id === 'P0.b' && plainRead.gate === '',
  JSON.stringify(plainRead.next),
)
const renderedStep = autoRead.output.render({ name: '带流程' }, firstRead).map((block) => block.text).join('\n')
check(
  'modes: the rendered step names where it goes and that a gate waits',
  renderedStep.includes('下一步：1b（接线完） | 2a（跳过实拍）') && renderedStep.includes('闸门：这一步要等用户明确许可再往下'),
  renderedStep,
)
const brokenSave = await call({
  action: 'modeSave',
  kind: 'workflow',
  name: '断链',
  body: 'x',
  file: 'broken.md',
  detail: '## A 甲\nnext: 不存在的B\n正文。',
})
const brokenRead = await autoRead.execute({ name: '断链', step: 'A' })
check(
  'modes: an edge to a step that is not in the file is dropped',
  brokenRead.next.length === 0,
  brokenRead.next,
)
await call({ action: 'modeDelete', kind: 'workflow', id: brokenSave.id })
await call({ action: 'modeDelete', kind: 'workflow', id: graphId })
await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: treeId })

const detailBack = await call({ action: 'modeDetail', id: treeId })
check('modes: modeDetail reads the file back for the panel', detailBack.ok && detailBack.text.includes('只动面板'))

const badFileName = await call({ action: 'modeSave', kind: 'workflow', name: 'x', body: 'y', file: '../escape.md', detail: 'z' })
check('modes: a detail name may not escape the directory', badFileName.ok === false)
const noFileName = await call({ action: 'modeSave', kind: 'workflow', name: 'x', body: 'y', detail: 'z' })
check('modes: detail text without a file name is refused', noFileName.ok === false)
const goalFile = await call({ action: 'modeSave', kind: 'goal', name: 'x', body: 'y', file: 'a.md', detail: 'z' })
check('modes: only a workflow may carry details', goalFile.ok === false)

const clearedFile = await call({ action: 'modeSave', kind: 'workflow', id: treeId, name: '插件维护', body: '只有骨架' })
check(
  'modes: clearing the file drops the field but keeps the file on disk',
  clearedFile.ok &&
    clearedFile.workflows.find((item) => item.id === treeId).file === undefined &&
    (await readFile(join(dir, 'workflows', 'plugin.md'), 'utf8')).includes('只动面板'),
)
const rawModes = JSON.parse(await readFile(join(dir, 'modes.json'), 'utf8'))
check(
  'modes: an entry without details has no file key at all',
  !Object.prototype.hasOwnProperty.call(rawModes.workflows.find((item) => item.id === flowId), 'file'),
)
await call({ action: 'modeDelete', kind: 'workflow', id: treeId })
await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: '' })

// ---------- deletion --------------------------------------------------------
const removed = await call({ action: 'modeDelete', kind: 'workflow', id: flowId })
check('modes: deleting a workflow clears it from the default', removed.ok && removed.defaultWorkflow === '' && removed.workflows.length === 0)
check('modes: and no longer injects on any agent', sectionText(agentA, 'user-memory-workflow') === '' && sectionText(agentB, 'user-memory-workflow') === '')
check('modes: the goal is untouched', removed.goals.length === 1 && removed.goals[0].id === goalId)

const badKind = await call({ action: 'modeSave', kind: 'other', name: 'x', body: 'y' })
check('modes: an unknown kind is refused', badKind.ok === false)
const missing = await call({ action: 'sessionMode', sessionId: 'sess-a', kind: 'workflow', id: 'nope' })
check('modes: picking a missing mode is refused', missing.ok === false)

// ---------- disposal --------------------------------------------------------
handlers.get('agent/disposed')({ agent: agentA })
check('modes: agent/disposed cleans its sections up', disposed.length === 1)

await rm(home, { recursive: true, force: true })
if (failed > 0) {
  console.log('\n' + failed + ' FAILED')
  process.exit(1)
}
console.log('\nALL PASS')
