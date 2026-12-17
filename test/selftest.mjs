// Self-test for the dsh-user-memory plugin logic.
// Run:  node test/selftest.mjs
// Drives apply() with a fake Cordis context, so it needs no Harness process.
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

// The switch state file lives in $DSH_HOME, so every case must run against a
// throwaway home: otherwise this suite reads the real user's .autocapture and
// its result depends on whether that person happens to have the switch on.
const realHome = process.env.DSH_HOME
const baseHome = await mkdtemp(join(tmpdir(), 'umhome-'))
process.env.DSH_HOME = baseHome

let failures = 0
function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!ok) failures += 1
}

function makeCtx() {
  // `captured` is the FIRST section the plugin registers (the long-term memory
  // block); every other section lands in `sections` so a test can pick one by
  // name. Keeping `captured` as "the memory block" is what the older checks read.
  const box = { captured: null, sections: [], disposers: [], route: null, tools: [], preStep: null, skills: undefined }
  const ctx = {
    logger: { info: () => {}, warn: (m) => console.log('[warn]', m) },
    effect(fn) { box.disposers.push(fn()) },
    systemPrompt: {
      section(s) {
        box.sections.push(s)
        if (box.captured === null) box.captured = s
        return () => {}
      },
    },
    // Declared hard dependency of the plugin: its two tools live here.
    tools: { register(definition) { box.tools.push(definition); return () => {} } },
    on(event, handler) {
      if (event === 'agent/pre-step') box.preStep = handler
      return () => {}
    },
    // `handle` asks the plugin context for the skills registry by name (the
    // memory sea's fifth cluster); absent unless a test installs one.
    get(name) {
      if (name === 'skills') return box.skills
      return undefined
    },
    // Stands in for `ctx.inject([...], cb)` for both services the plugin asks
    // for; captures the route and the tool definitions the plugin registers so
    // the tests can call them like the browser and the model do.
    inject(services, cb) {
      cb({
        get(name) {
          if (name === 'connection') {
            return { fetch: { register(definition) { box.route = definition; return () => {} } } }
          }
          if (name === 'tools') {
            return { register(definition) { box.tools.push(definition); return () => {} } }
          }
          return undefined
        },
        effect(fn) { box.disposers.push(fn()) },
      })
    },
  }
  return { ctx, box }
}

const settle = () => new Promise((r) => setTimeout(r, 3400))
const request = (payload) => ({ json: async () => payload })

// ---------- 1. fresh scaffold ----------
const dir1 = await mkdtemp(join(tmpdir(), 'um-'))
const a = makeCtx()
await apply(a.ctx, { dir: dir1 })
const fresh = a.box.captured.text()

check('section name', a.box.captured.name === 'user-memory')
check('section order', a.box.captured.order === -500)
check('text is provider fn', typeof a.box.captured.text === 'function')
check('scaffold made 6 files', (await readdir(dir1)).length === 6, (await readdir(dir1)).sort().join(','))
check('fresh: injects the seeded hard rule', fresh.includes('只有用户明确说'))
check('fresh: heading-only files are NOT injected', !fresh.includes('### 我的行为设定') && !fresh.includes('### 用户画像') && !fresh.includes('### 可选遵守'))
check('fresh: no HTML comment leaks into prompt', !fresh.includes('<!--'))

// ---------- 2. edits are picked up ----------
await writeFile(join(dir1, 'agent.md'), '# 我的行为设定\n\n- 先给我方案，我选完你才做。\n', 'utf8')
await writeFile(join(dir1, 'profile.md'), '# 用户画像\n\n- 中文交流。\n', 'utf8')
await settle()
const edited = a.box.captured.text()
check('edit: agent setting appears', edited.includes('先给我方案'))
check('edit: profile appears', edited.includes('中文交流'))
check('edit: section order preserved', edited.indexOf('必须遵守') < edited.indexOf('行为设定') && edited.indexOf('行为设定') < edited.indexOf('用户画像'))

// ---------- 3. budget bounds the WHOLE block ----------
const dir2 = await mkdtemp(join(tmpdir(), 'um-'))
const b = makeCtx()
await apply(b.ctx, { dir: dir2, maxChars: 300 })
await writeFile(join(dir2, 'rules-must.md'), '# 必须遵守\n\n' + '- 这是一条很长的规则。\n'.repeat(60), 'utf8')
await settle()
const capped = b.box.captured.text()
check('budget: total block respects maxChars', capped.length <= 300, `len=${capped.length}`)
check('budget: truncation is announced', capped.includes('没有进上下文'))
// The model cannot act on "见记忆目录" unless it is told where that is.
check('budget: the truncation notice names the memory directory', capped.includes(dir2), `dir=${dir2}`)

// ---------- 3b. the save reply reports what actually reached the prompt ----------
// It used to answer "已生效" for a section the budget had already cut in half.
const truncedSave = await (
  await b.box.route.fetch(
    request({ action: 'save', file: 'rules-must.md', content: '# 必须遵守\n\n' + '- 这一节自己就超出预算。\n'.repeat(40) }),
  )
).json()
check(
  'route save: a truncated section is not reported as plain "已生效"',
  truncedSave.ok === true && truncedSave.injection.includes('条这次没有注入') && !truncedSave.injection.includes('已生效'),
  truncedSave.injection,
)
const droppedSave = await (await b.box.route.fetch(request({ action: 'save', file: 'rules-should.md', content: '# 可选遵守\n\n- 这一条更进不去。\n' }))).json()
check(
  'route save: a dropped section is reported as dropped',
  droppedSave.ok === true && droppedSave.injection.includes('全部没有注入'),
  droppedSave.injection,
)
check(
  'route save: the reply carries the block total',
  droppedSave.injection.includes('目前整块注入约') && droppedSave.injection.includes('预算 300 字') && droppedSave.injection.includes('保留'),
  droppedSave.injection,
)

// ---------- 4. all files empty -> nothing injected ----------
const dir3 = await mkdtemp(join(tmpdir(), 'um-'))
const c = makeCtx()
await apply(c.ctx, { dir: dir3 })
for (const f of ['rules-must.md', 'agent.md', 'profile.md', 'rules-should.md']) {
  await writeFile(join(dir3, f), '# 标题\n\n<!-- 只有注释 -->\n', 'utf8')
}
await settle()
check('empty: nothing injected at all', c.box.captured.text() === '', JSON.stringify(c.box.captured.text().slice(0, 60)))

// ---------- 5. autoCapture (default off) ----------
// The switch's whole promise: OFF is byte-identical to "this field never
// existed", ON appends one constant block that does NOT eat the own-text budget.
const captureBody = '# 必须遵守\n\n- 采集开关测试用的固定规则。\n'

const dir5 = await mkdtemp(join(tmpdir(), 'um-'))
const e = makeCtx()
await apply(e.ctx, { dir: dir5 }) // autoCapture omitted entirely
await writeFile(join(dir5, 'rules-must.md'), captureBody, 'utf8')
await settle()
const omitted = e.box.captured.text()

const dir6 = await mkdtemp(join(tmpdir(), 'um-'))
const f = makeCtx()
await apply(f.ctx, { dir: dir6, autoCapture: false })
await writeFile(join(dir6, 'rules-must.md'), captureBody, 'utf8')
await settle()
const off = f.box.captured.text()

const dir7 = await mkdtemp(join(tmpdir(), 'um-'))
const g = makeCtx()
await apply(g.ctx, { dir: dir7, autoCapture: true })
await writeFile(join(dir7, 'rules-must.md'), captureBody, 'utf8')
await settle()
const on = g.box.captured.text()

check('autoCapture absent: notice NOT injected', !omitted.includes('记忆采集提醒'))
check('autoCapture false: notice NOT injected', !off.includes('记忆采集提醒'))
check('autoCapture false: byte-identical to absent', off === omitted && omitted.length > 0, `len ${off.length} vs ${omitted.length}`)
check('autoCapture true: notice injected', on.includes('## 记忆采集提醒（开关已打开）'))
check('autoCapture true: notice lands after the memory body', on.startsWith(off))
check('autoCapture true: only the notice was added', on.slice(off.length).startsWith('\n## 记忆采集提醒（开关已打开）'))
check('autoCapture true: body budget untouched (no truncation)', on.includes('采集开关测试用的固定规则') && !on.includes('已截断'))

// The notice is out-of-budget on purpose: maxChars bounds the user's own text,
// so turning the switch on may push the TOTAL past maxChars.
const dir8 = await mkdtemp(join(tmpdir(), 'um-'))
const h = makeCtx()
await apply(h.ctx, { dir: dir8, maxChars: 300, autoCapture: true })
await writeFile(join(dir8, 'rules-must.md'), '# 必须遵守\n\n' + '- 这是一条很长的规则。\n'.repeat(60), 'utf8')
await settle()
const cappedOn = h.box.captured.text()
check('autoCapture true: own text still truncated at maxChars', cappedOn.includes('没有进上下文'))
check('autoCapture true: notice survives the truncation path', cappedOn.includes('记忆采集提醒'))
check('autoCapture true: notice sits outside the budget', cappedOn.length > 300, `len=${cappedOn.length}`)

// ---------- 6. enabled:false mounts nothing ----------
const dir4 = await mkdtemp(join(tmpdir(), 'um-'))
const d = makeCtx()
await apply(d.ctx, { dir: dir4, enabled: false })
check('disabled: no section registered', d.box.captured === null)
check('disabled: no route registered', d.box.route === null)

// ---------- 6. the panel route ----------
const route = a.box.route
check('route: path and method', route !== null && route.path === '/api/dsh-user-memory' && route.methods.includes('POST'))

const loaded = await (await route.fetch(request({ action: 'load' }))).json()
check('route load: ok + all six files', loaded.ok === true && loaded.files.length === 6, loaded.files.map((f) => f.file).join(','))
check('route load: reports the directory', loaded.dir === dir1)

const saved = await (await route.fetch(request({ action: 'save', file: 'rules-must.md', content: '# 必须遵守\n\n- 面板写入测试。\n' }))).json()
check('route save: ok', saved.ok === true)
check('route save: explains the injection', typeof saved.injection === 'string' && saved.injection.includes('已生效'), saved.injection)
check(
  'route save: reports the whole block, not only this section',
  saved.injection.includes('目前整块注入约') && saved.injection.includes('预算 6000 字'),
  saved.injection,
)
check('route save: really wrote the file', (await readFile(join(dir1, 'rules-must.md'), 'utf8')).includes('面板写入测试'))
await settle()
check('route save: injection refreshed immediately', a.box.captured.text().includes('面板写入测试'))

const blank = await (await route.fetch(request({ action: 'save', file: 'profile.md', content: '# 用户画像\n\n<!-- 只有注释 -->\n' }))).json()
check('route save: empty section reported as not injected', blank.ok === true && blank.injection.includes('不会注入'), blank.injection)

const traversal = await (await route.fetch(request({ action: 'save', file: '../../evil.md', content: 'x' }))).json()
check('route: refuses a path outside the memory dir', traversal.ok === false, traversal.error)

const badType = await (await route.fetch(request({ action: 'save', file: 'agent.md', content: 123 }))).json()
check('route: refuses non-string content', badType.ok === false, badType.error)

const unknown = await (await route.fetch(request({ action: 'nope' }))).json()
check('route: refuses an unknown action', unknown.ok === false)

const garbage = await (await route.fetch({ json: async () => { throw new Error('bad body') } })).json()
check('route: survives a malformed body', garbage.ok === false)

// ---------- 6b. the skills action (memory sea's fifth cluster) ----------
const noSkills = await (await route.fetch(request({ action: 'skills' }))).json()
check('route skills: absent service reported, not thrown', noSkills.ok === false && noSkills.error.includes('没有 skills'), noSkills.error)

a.box.skills = {
  list: async () => [
    {
      name: 'alpha',
      description: 'does alpha',
      whenToUse: 'use alpha',
      provider: 'filesystem',
      invocation: { modelInvocable: true, userInvocable: false },
    },
    { name: 'beta', description: 'does beta', provider: 'embedded', invocation: { modelInvocable: false, userInvocable: true } },
  ],
}
const skillList = await (await route.fetch(request({ action: 'skills' }))).json()
check('route skills: ok + items', skillList.ok === true && skillList.items.length === 2, JSON.stringify(skillList))
check(
  'route skills: keeps name/description/whenToUse/provider/flags',
  skillList.items[0].name === 'alpha' &&
    skillList.items[0].description === 'does alpha' &&
    skillList.items[0].whenToUse === 'use alpha' &&
    skillList.items[0].provider === 'filesystem' &&
    skillList.items[0].modelInvocable === true &&
    skillList.items[0].userInvocable === false,
)
check(
  'route skills: missing optional fields are empty, not undefined',
  skillList.items[1].whenToUse === '' && skillList.items[1].userInvocable === true && skillList.items[1].modelInvocable === false,
)

a.box.skills = { list: async () => { throw new Error('boom') } }
const broken = await (await route.fetch(request({ action: 'skills' }))).json()
check('route skills: a throwing registry reported, not thrown', broken.ok === false && broken.error.includes('读取技能列表失败'), broken.error)

// ---------- 7. the panel switch (runtime state file) ----------
// The switch exists because `config` is a load-time snapshot the panel cannot
// reach: flipping it must take effect on the NEXT model step, with no restart.
// These blocks isolate DSH_HOME per case, because the state file lives beside
// the suggestion store (in $DSH_HOME) rather than in the memory dir.
// (`realHome` was captured at the top, before case 1 ran.)

const iHome = await mkdtemp(join(tmpdir(), 'umhome-'))
const iDir = await mkdtemp(join(tmpdir(), 'um-'))
process.env.DSH_HOME = iHome
const i = makeCtx()
await apply(i.ctx, { dir: iDir, autoCapture: true })
await writeFile(join(iDir, 'rules-must.md'), captureBody, 'utf8')
await settle()
check('switch: no state file -> the config decides', i.box.captured.text().includes('记忆采集提醒'))
check('switch: no state file is created behind the user', !(await readdir(iHome)).includes('.autocapture'), (await readdir(iHome)).join(','))

const iRoute = i.box.route
const initial = await (await iRoute.fetch(request({ action: 'load' }))).json()
check(
  'switch: load reports state + where it came from',
  initial.autoCapture.on === true && initial.autoCapture.source === 'config',
  JSON.stringify(initial.autoCapture),
)

const flippedOff = await (await iRoute.fetch(request({ action: 'autoCapture', on: false }))).json()
check('switch: the panel can turn it off', flippedOff.ok === true && flippedOff.autoCapture.on === false, JSON.stringify(flippedOff))
check(
  'switch: it writes the state file',
  (await readFile(join(iHome, '.autocapture'), 'utf8')).trim() === 'off',
  JSON.stringify(await readFile(join(iHome, '.autocapture'), 'utf8')),
)
// The whole point: no restart, no waiting out the 3s poll — the very next model
// step sees the notice gone.
check('switch: the notice is gone right away, without a poll', !i.box.captured.text().includes('记忆采集提醒'))
check('switch: the memory body itself is untouched', i.box.captured.text().includes('采集开关测试用的固定规则'))

const reloaded = await (await iRoute.fetch(request({ action: 'load' }))).json()
check('switch: load now reports the panel as the source', reloaded.autoCapture.on === false && reloaded.autoCapture.source === 'panel', JSON.stringify(reloaded.autoCapture))

const flippedOn = await (await iRoute.fetch(request({ action: 'autoCapture', on: true }))).json()
check('switch: the panel can turn it back on', flippedOn.ok === true && flippedOn.autoCapture.on === true)
check('switch: the notice is back right away', i.box.captured.text().includes('## 记忆采集提醒（开关已打开）'))

// A state file the user hand-edited into gibberish must not silently disable
// the feature: unrecognised content means "no opinion", so the config decides.
await writeFile(join(iHome, '.autocapture'), 'maybe\n', 'utf8')
await settle()
check('switch: an unreadable state falls back to the config', i.box.captured.text().includes('记忆采集提醒'))

const notBoolean = await (await iRoute.fetch(request({ action: 'autoCapture', on: 'yes' }))).json()
check('switch: refuses a non-boolean', notBoolean.ok === false, notBoolean.error)

// A file left over from a previous session must win over the config, or the
// panel's own switch would be undone by the next restart. `jHome` is a fresh
// empty home that already carries the state file a previous run left behind.
const jHome = await mkdtemp(join(tmpdir(), 'umhome-'))
await writeFile(join(jHome, '.autocapture'), 'off\n', 'utf8')
process.env.DSH_HOME = jHome
const j = makeCtx()
await apply(j.ctx, { dir: iDir, autoCapture: true })
await settle()
check('switch: the state file outlives a restart and beats the config', !j.box.captured.text().includes('记忆采集提醒'))

// Config says nothing, state file says nothing: OFF, and byte-identical to the
// pre-switch behaviour (the compatibility promise of 0.5.0).
const kHome = await mkdtemp(join(tmpdir(), 'umhome-'))
process.env.DSH_HOME = kHome
const k = makeCtx()
await apply(k.ctx, { dir: iDir })
await settle()
check('switch: silent config + silent state = OFF', !k.box.captured.text().includes('记忆采集提醒'))
const kLoaded = await (await k.box.route.fetch(request({ action: 'load' }))).json()
check('switch: and it reports OFF from the config', kLoaded.autoCapture.on === false && kLoaded.autoCapture.source === 'config', JSON.stringify(kLoaded.autoCapture))

// ---------- 7. entry-level save (0.8.2) ----------
// The panel edits one memory at a time and sends the whole doc back; the server
// owns the grammar, so the bytes on disk are the server's business only.
const dir9 = await mkdtemp(join(tmpdir(), 'um-'))
const m = makeCtx()
await apply(m.ctx, { dir: dir9 })
const docPayload = {
  title: '用户画像',
  comments: ['<!-- 手写备注 -->'],
  preamble: [],
  groups: [
    { title: '沟通', entries: [{ kind: 'bullet', text: '- 用中文。', sep: '\n' }, { kind: 'bullet', text: '- 指代用名词。', sep: '\n' }] },
    { title: '成本', entries: [{ kind: 'block', text: '一句话段落。', sep: '\n\n' }] },
  ],
}
const docSaved = await (await m.box.route.fetch(request({ action: 'saveDoc', file: 'profile.md', doc: docPayload }))).json()
const expectedDoc = '# 用户画像\n\n<!-- 手写备注 -->\n\n## 沟通\n- 用中文。\n- 指代用名词。\n\n## 成本\n\n一句话段落。\n'
check('saveDoc: accepted', docSaved.ok === true, JSON.stringify(docSaved).slice(0, 120))
check(
  'saveDoc: writes exactly the composed markdown',
  (await readFile(join(dir9, 'profile.md'), 'utf8')) === expectedDoc,
  JSON.stringify(await readFile(join(dir9, 'profile.md'), 'utf8')),
)
check('saveDoc: returns the doc it stored', docSaved.doc?.groups?.length === 2 && docSaved.entries === 3, JSON.stringify(docSaved.doc)?.slice(0, 120))
check('saveDoc: returns the per-entry report', docSaved.report !== undefined && docSaved.report.sections.length >= 1)
check('saveDoc: reports the injection', typeof docSaved.injection === 'string' && docSaved.injection.includes('已生效'), docSaved.injection)
const docAgain = await (await m.box.route.fetch(request({ action: 'saveDoc', file: 'profile.md', doc: docSaved.doc }))).json()
check('saveDoc: round-trips without drift', docAgain.content === expectedDoc, JSON.stringify(docAgain.content))
const badDoc = await (await m.box.route.fetch(request({ action: 'saveDoc', file: 'profile.md', doc: null }))).json()
check('saveDoc: refuses a malformed doc', badDoc.ok === false && badDoc.error === '内容格式不对')
const loadedDoc = await (await m.box.route.fetch(request({ action: 'load' }))).json()
check(
  'route load: carries the parsed doc',
  loadedDoc.files.every((file) => file.doc !== undefined && Array.isArray(file.doc.groups)),
  JSON.stringify(loadedDoc.files.map((file) => [file.file, file.doc?.groups?.length])),
)
check('route load: carries the injection report', loadedDoc.injection !== undefined && typeof loadedDoc.injection.budget === 'number')

// ---------- 8. pinned entries + the injection preview (unreleased local work) ----------
// `<!-- keep -->` buys an entry a reserved seat under the budget. The A/B pair
// below is the whole point: same bytes, one comment line apart, opposite outcome.
const dir10 = await mkdtemp(join(tmpdir(), 'um-'))
const long = '- ' + '规'.repeat(78)
const pinnedBody = '# 行为设定\n\n' + long + '\n' + long + '\n\n<!-- keep -->\n- 固定条目必须在\n'
const plainBody = '# 行为设定\n\n' + long + '\n' + long + '\n\n- 固定条目必须在\n'
const fillOthers = async (target) => {
  await writeFile(join(target, 'rules-must.md'), '# 必须遵守\n\n- 甲。\n', 'utf8')
  await writeFile(join(target, 'profile.md'), '# 用户画像\n\n- 丙。\n', 'utf8')
  await writeFile(join(target, 'rules-should.md'), '# 可选遵守\n\n- 丁。\n', 'utf8')
}
const n = makeCtx()
await apply(n.ctx, { dir: dir10, maxChars: 320 })
await fillOthers(dir10)
await writeFile(join(dir10, 'agent.md'), pinnedBody, 'utf8')
await settle()
const pinnedText = n.box.captured.text()
check('pin: the marked entry survives a budget that would have cut it', pinnedText.includes('固定条目必须在'), pinnedText.slice(0, 80))
check('pin: the block still respects the budget', pinnedText.length <= 320, `len=${pinnedText.length}`)
check('pin: something else gives way instead', pinnedText.includes('没有进上下文'))

const dir11 = await mkdtemp(join(tmpdir(), 'um-'))
const o = makeCtx()
await apply(o.ctx, { dir: dir11, maxChars: 320 })
await fillOthers(dir11)
await writeFile(join(dir11, 'agent.md'), plainBody, 'utf8')
await settle()
check('pin: without the marker the same entry is dropped', !o.box.captured.text().includes('固定条目必须在'))

const keepDoc = {
  title: '行为设定',
  comments: [],
  preamble: [],
  groups: [
    {
      title: '',
      entries: [
        { kind: 'bullet', text: '- 甲', sep: '\n\n' },
        { kind: 'bullet', text: '- 乙', sep: '\n', keep: true },
      ],
    },
  ],
}
const keepSaved = await (await n.box.route.fetch(request({ action: 'saveDoc', file: 'profile.md', doc: keepDoc }))).json()
check(
  'pin: composing puts the marker back on its own line',
  keepSaved.content === '# 行为设定\n\n- 甲\n<!-- keep -->\n- 乙\n',
  JSON.stringify(keepSaved.content),
)
check(
  'pin: the parsed doc reports it as pinned',
  keepSaved.doc?.groups?.[0]?.entries?.[1]?.keep === true,
  JSON.stringify(keepSaved.doc?.groups?.[0]?.entries),
)
const keepReloaded = await (await n.box.route.fetch(request({ action: 'load' }))).json()
const profileFile = keepReloaded.files.find((file) => file.file === 'profile.md')
check(
  'pin: load keeps the flag too',
  profileFile?.doc?.groups?.[0]?.entries?.[1]?.keep === true,
  JSON.stringify(profileFile?.doc?.groups?.[0]?.entries),
)
const preview = await (await n.box.route.fetch(request({ action: 'preview' }))).json()
check('preview: returns the text the model reads', preview.ok === true && preview.text.includes('### 行为设定') && preview.text.includes('固定条目必须在'), (preview.text || '').slice(0, 60))
check('preview: reports the budget it was built with', preview.budget === 320 && preview.temp === '')
check('preview: names the entries that did not fit', typeof preview.dropped === 'number' && preview.dropped > 0, String(preview.dropped))

// ---------- 9. tiers: index / manual, and memory_read -----------------------
const dir12 = await mkdtemp(join(tmpdir(), 'um-'))
const p = makeCtx()
await apply(p.ctx, { dir: dir12 })
await writeFile(join(dir12, 'agent.md'), '# 行为设定\n\n## 沟通\n\n- 用中文。\n\n## 风格\n\n- 短句。\n', 'utf8')
await settle()
const indexSectionOf = (box) => {
  const hit = box.sections.find((section) => section.name === 'user-memory-index')
  return hit === undefined ? '' : hit.text()
}
check('tier: every file is resident by default', p.box.captured.text().includes('用中文') && indexSectionOf(p.box) === '')

const toIndex = await (await p.box.route.fetch(request({ action: 'setTier', file: 'agent.md', tier: 'index' }))).json()
check('tier: setTier answers with the new map', toIndex.ok === true && toIndex.tiers?.['agent.md'] === 'index', JSON.stringify(toIndex.tiers))
const indexText = indexSectionOf(p.box)
check('tier: index mode takes the body out of the prompt', !p.box.captured.text().includes('用中文'))
check('tier: index mode leaves one line in its own section', indexText.includes('记忆索引') && indexText.includes('agent.md') && indexText.includes('用中文'), indexText)
check('tier: the choice is stored in memory-tiers.json', (await readdir(dir12)).includes('memory-tiers.json'))

const readTool = p.box.tools.find((tool) => tool.name === 'memory_read')
const fullRead = await readTool.execute({ file: 'agent.md' })
check('read: memory_read returns the whole file', fullRead.text.includes('## 风格') && fullRead.text.includes('短句'), JSON.stringify(fullRead).slice(0, 60))
const oneSection = await readTool.execute({ file: 'agent.md', section: '沟通' })
check('read: memory_read can slice one section', oneSection.text.includes('用中文') && !oneSection.text.includes('短句'))
let badRead = null
try {
  await readTool.execute({ file: 'nope.md' })
} catch (error) {
  badRead = error
}
check('read: memory_read refuses an unknown file', badRead !== null)

const toManual = await (await p.box.route.fetch(request({ action: 'setTier', file: 'agent.md', tier: 'manual' }))).json()
const manualText = indexSectionOf(p.box)
check('tier: manual mode says 按需读取 instead of a first line', toManual.ok === true && manualText.includes('按需读取') && !manualText.includes('用中文'), manualText)

const q = makeCtx()
await apply(q.ctx, { dir: dir12 })
await settle()
const reloadedLoad = await (await q.box.route.fetch(request({ action: 'load' }))).json()
const agentFile = reloadedLoad.files.find((file) => file.file === 'agent.md')
check('tier: the choice survives a restart', agentFile?.tier === 'manual' && reloadedLoad.tiers?.['agent.md'] === 'manual', JSON.stringify(reloadedLoad.tiers))

if (realHome !== undefined) process.env.DSH_HOME = realHome


for (const x of [a, b, c, d, e, f, g, h, i, j, k]) for (const fn of x.box.disposers) if (typeof fn === 'function') fn()

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
