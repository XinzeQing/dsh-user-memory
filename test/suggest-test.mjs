// Self-test for the "waiting area" gate (memory_suggest / memory_suggest_done).
// Run:  node test/suggest-test.mjs
//
// The promise this whole plugin rests on is "nothing is written until the user
// says so". These tests drive the real host module with a fake Cordis context
// and check that promise from both ends: the tool can only propose, and only
// the panel route can decide.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply } from '../index.js'

// Where DSH keeps its own packages. Read here, before the test below points
// DSH_HOME at a throwaway directory; overridable, because an install can live
// anywhere (UMEM_DSH_TOOLS wins, then the DSH_HOME the user actually runs with,
// then the default ~/.dsh).
const DSH_TOOLS_ENTRY = [
  process.env.UMEM_DSH_TOOLS,
  ...(process.env.DSH_HOME === undefined
    ? []
    : [join(process.env.DSH_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')]),
  join(homedir(), '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'),
].find((candidate) => typeof candidate === 'string' && candidate !== '')

let failures = 0
function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!ok) failures += 1
}
async function throws(fn) {
  try {
    await fn()
    return null
  } catch (error) {
    return error
  }
}

function makeCtx() {
  const box = { captured: null, disposers: [], route: null, tools: [], preStep: null }
  const ctx = {
    logger: { info: () => {}, warn: (m) => console.log('[warn]', m) },
    effect(fn) {
      box.disposers.push(fn())
    },
    systemPrompt: {
      section(s) {
        box.captured = s
        return () => {}
      },
    },
    // Declared hard dependency: `ctx.tools.register` is where the two tools go.
    tools: {
      register(definition) {
        box.tools.push(definition)
        return () => {}
      },
    },
    on(event, handler) {
      if (event === 'agent/pre-step') box.preStep = handler
      return () => {}
    },
    // Stands in for `ctx.inject([...], cb)` for both services the plugin asks for.
    inject(services, cb) {
      cb({
        get(name) {
          if (name === 'connection') {
            return {
              fetch: {
                register(definition) {
                  box.route = definition
                  return () => {}
                },
              },
            }
          }
          if (name === 'tools') {
            return {
              register(definition) {
                box.tools.push(definition)
                return () => {}
              },
            }
          }
          return undefined
        },
        effect(fn) {
          box.disposers.push(fn())
        },
      })
    },
  }
  return { ctx, box }
}

const home = await mkdtemp(join(tmpdir(), 'um-suggest-'))
process.env.DSH_HOME = home
const memDir = join(home, 'memory')

const first = makeCtx()
await apply(first.ctx, { dir: memDir })

const request = (payload) => ({ json: async () => payload })
const post = async (payload) => (await first.box.route.fetch(request(payload))).json()
const suggest = first.box.tools.find((t) => t.name === 'memory_suggest')
const done = first.box.tools.find((t) => t.name === 'memory_suggest_done')

// ---------- 1. the tools exist and are shaped like tools ----------
check(
  'tools: both registered',
  first.box.tools.length === 4 &&
    suggest !== undefined &&
    done !== undefined &&
    first.box.tools.some((t) => t.name === 'memory_read') &&
    first.box.tools.some((t) => t.name === 'workflow_read'),
  first.box.tools.map((t) => t.name).join(','),
)
check(
  'tools: suggest enumerates exactly the editable files',
  JSON.stringify(suggest.parameters.properties.file.enum) ===
    JSON.stringify(['rules-must.md', 'agent.md', 'profile.md', 'rules-should.md', 'log.md', 'host-env.md']),
)
check('tools: text is required', suggest.parameters.required.includes('text'))
check(
  'tools: parameters are finished JSON Schema, not a defineTool spec',
  [suggest, done].every(
    (t) =>
      t.parameters.type === 'object' &&
      t.parameters.additionalProperties === false &&
      Array.isArray(t.parameters.required) &&
      Object.values(t.parameters.properties).every((p) => p.required === undefined) &&
      t.output.schema.type === 'object' &&
      Array.isArray(t.output.schema.required) &&
      Object.values(t.output.schema.properties).every((p) => p.required === undefined),
  ),
)
// The registry validator itself, when the local dsh install is reachable: this
// is the exact call that used to throw and abort apply() before the tools were
// registered — and before the prompt section was. dsh-tools ships inside the
// DSH install, so its path is discovered (see DSH_TOOLS_ENTRY) instead of
// hardcoded; when it is not there, this one check skips.
try {
  const { assertSupportedJsonSchema } = await import(pathToFileURL(DSH_TOOLS_ENTRY).href)
  for (const t of [suggest, done]) {
    assertSupportedJsonSchema(t.parameters)
    assertSupportedJsonSchema(t.output.schema)
  }
  check('tools: the real registry validator accepts both schemas', true)
} catch (error) {
  if (error?.code === 'ERR_MODULE_NOT_FOUND') {
    console.log('SKIP  tools: dsh-tools not reachable (set UMEM_DSH_TOOLS to <dsh>/profiles/node_modules/@deepseek-ai/dsh-tools/lib/index.js)')
  } else {
    check('tools: the real registry validator accepts both schemas', false, String(error?.message ?? error))
  }
}
check(
  'tools: output renders a text block',
  suggest.output.render({}, { id: '9', file: 'agent.md', pending: 2 }).every((b) => b.type === 'text') &&
    done.output.render({}, { id: '9', status: 'done' }).every((b) => b.type === 'text'),
)

// ---------- 2. proposing writes nothing ----------
const proposed = await suggest.execute({
  file: 'agent.md',
  text: '  中文回答，条目要短。  ',
  why: '用户反复要求',
})
check(
  'propose: returns pending + count',
  proposed.id === '1' && proposed.file === 'agent.md' && proposed.status === 'pending' && proposed.pending === 1,
  JSON.stringify(proposed),
)
check(
  'propose: does NOT touch the memory file',
  !(await readFile(join(memDir, 'agent.md'), 'utf8')).includes('条目要短'),
)
check(
  'propose: the text is trimmed and persisted',
  (await readFile(join(home, 'memory-suggest.json'), 'utf8')).includes('"text": "中文回答，条目要短。"'),
)

// ---------- 3. bad proposals are refused ----------
const escape = await throws(() => suggest.execute({ file: '../../evil.md', text: 'x' }))
check('propose: refuses a path outside the list', escape !== null && escape.message.includes('不允许'), escape && escape.message)
const blank = await throws(() => suggest.execute({ file: 'agent.md', text: '   ' }))
check('propose: refuses empty text', blank !== null, blank && blank.message)
const noFile = await throws(() => suggest.execute({ text: 'x' }))
check('propose: refuses a missing file name', noFile !== null, noFile && noFile.message)

// ---------- 4. oversize text is capped, not rejected ----------
const long = await suggest.execute({ file: 'profile.md', text: 'x'.repeat(5000) })
const stored = JSON.parse(await readFile(join(home, 'memory-suggest.json'), 'utf8'))
check(
  'propose: caps the text at 4000 chars',
  stored.items.find((i) => i.id === long.id).text.length === 4000,
)

// ---------- 5. the panel reads the waiting area ----------
const listed = await post({ action: 'suggestions' })
check(
  'route suggestions: lists every item + the pending count',
  listed.ok === true && listed.items.length === 2 && listed.pending === 2,
  `items=${listed.items.length} pending=${listed.pending}`,
)

// ---------- 6. only a valid decision can change anything ----------
const badDecision = await first.box.route.fetch(
  request({ action: 'resolveSuggestion', id: '1', decision: 'write' }),
)
check(
  'route resolve: refuses a decision that is neither accept nor dismiss',
  (await badDecision.json()).ok === false && badDecision.status === 400,
)
const missing = await first.box.route.fetch(
  request({ action: 'resolveSuggestion', id: '99', decision: 'accept' }),
)
check('route resolve: 404 for an unknown id', (await missing.json()).ok === false && missing.status === 404)

// ---------- 7. acceptance is delivered on the next real user turn ----------
const accepted = await post({ action: 'resolveSuggestion', id: '1', decision: 'accept' })
check('route resolve: accept', accepted.ok === true && accepted.status === 'accepted')

const decision = { kind: 'enter', messages: [] }
const delivered = await first.box.preStep({ messages: [{ source: { kind: 'user' } }] }, async () => decision)
check(
  'pre-step: appends exactly one message to the turn',
  delivered !== decision && delivered.kind === 'enter' && delivered.messages.length === 1,
)
const notice = delivered.messages[0]
check(
  'pre-step: it is an immutable user message of ours',
  notice.role === 'user' &&
    notice.source.kind === 'plugin:dsh-user-memory' &&
    typeof notice.id === 'string' &&
    notice.id.length > 10 &&
    Object.isFrozen(notice),
  `${notice.role}/${notice.source.kind}`,
)
const noticeText = notice.content[0].text
check(
  'pre-step: the notice asks for the write and for a diff on wording drift',
  noticeText.includes('<MEMORY_SUGGESTION_ACCEPTED>') &&
    noticeText.includes('#1') &&
    noticeText.includes('agent.md') &&
    noticeText.includes('中文回答，条目要短。') &&
    noticeText.includes('先停下'),
)
check(
  'pre-step: the item is now delivered, not merely accepted',
  (await post({ action: 'suggestions' })).items.find((i) => i.id === '1').status === 'delivered',
)

// ---------- 8. an internal step must not eat the acceptance ----------
await post({ action: 'resolveSuggestion', id: '2', decision: 'accept' })
const internal = await first.box.preStep(
  { messages: [{ source: { kind: 'compaction' } }] },
  async () => decision,
)
check('pre-step: an internal step does not consume an acceptance', internal === decision)
check(
  'pre-step: it stays accepted, waiting for a real user turn',
  (await post({ action: 'suggestions' })).items.find((i) => i.id === '2').status === 'accepted',
)

// ---------- 9. dismissing leaves no trace in the pending count ----------
const dismissed = await post({ action: 'resolveSuggestion', id: '2', decision: 'dismiss' })
check('route resolve: dismiss', dismissed.ok === true && dismissed.status === 'dismissed')
check('route suggestions: pending excludes decided items', (await post({ action: 'suggestions' })).pending === 0)

// ---------- 10. reporting back ----------
const finished = await done.execute({ id: '1', note: '写进 agent.md 第一条' })
const afterDone = JSON.parse(await readFile(join(home, 'memory-suggest.json'), 'utf8'))
check(
  'done: marks it complete and keeps the note',
  finished.status === 'done' && afterDone.items.find((i) => i.id === '1').note === '写进 agent.md 第一条',
)
const unknownDone = await throws(() => done.execute({ id: '42' }))
check('done: refuses an unknown id', unknownDone !== null, unknownDone && unknownDone.message)

// ---------- 11. the waiting area survives a restart ----------
const second = makeCtx()
await apply(second.ctx, { dir: memDir })
const reloaded = await (await second.box.route.fetch(request({ action: 'suggestions' }))).json()
check(
  'store: reloaded with the same items and statuses',
  reloaded.items.length === 2 && reloaded.items.find((i) => i.id === '1').status === 'done',
)
const afterRestart = await second.box.tools
  .find((t) => t.name === 'memory_suggest')
  .execute({ file: 'log.md', text: '重启后新增的一条' })
check('store: numbering continues across a restart', afterRestart.id === '3', afterRestart.id)

// ---------- 12. the panel can tell the user where the waiting area lives ----------
const loaded = await post({ action: 'load' })
check(
  'route load: reports the waiting-area file',
  loaded.suggestFile === join(home, 'memory-suggest.json'),
  loaded.suggestFile,
)

// ---------- 13. the user's own supplement rides along with the acceptance ----------
// The panel's 补充框 is not a chat box: it writes nothing until 采纳 is clicked,
// and then it must reach the model together with the proposal.
const sPost = async (payload) => (await second.box.route.fetch(request(payload))).json()
const sSuggest = second.box.tools.find((t) => t.name === 'memory_suggest')
const sItems = async () => (await sPost({ action: 'suggestions' })).items
const sStored = async () =>
  JSON.parse(await readFile(join(home, 'memory-suggest.json'), 'utf8')).items

// Regression: leaving `why` out used to store `undefined` on the item, and
// `JSON.stringify(store)` answered `undefined` — `writeFile(undefined)` threw,
// `saveStore` swallowed it into a warn log, and the tool still said "已放进待
// 确认区" while nothing reached the disk. The write must survive it silently.
const noWhy = await sSuggest.execute({ file: 'log.md', text: '这条没有 why。' })
check(
  'store: a proposal without `why` is still written to disk',
  (await sStored()).some((item) => item.id === noWhy.id && item.why === ''),
  JSON.stringify(noWhy),
)
check(
  'store: and it shows up in the waiting area',
  (await sItems()).some((item) => item.id === noWhy.id),
  `id=${noWhy.id} pending=${(await sPost({ action: 'suggestions' })).pending}`,
)
const noWhyFile = JSON.parse(await readFile(join(home, 'memory-suggest.json'), 'utf8'))
check(
  'store: no item keeps an `undefined` field',
  Array.isArray(noWhyFile.items) && noWhyFile.items.every((item) => item.why !== undefined),
  `items=${noWhyFile.items.length}`,
)
check(
  'store: the whole store still round-trips after that proposal',
  (await sPost({ action: 'resolveSuggestion', id: noWhy.id, decision: 'dismiss' })).ok === true,
  `dismissed #${noWhy.id}`,
)

const withNote = await sPost({
  action: 'resolveSuggestion',
  id: '3',
  decision: 'accept',
  note: '  写成两句话，别用术语。  ',
})
check(
  'note: accept records the supplement (trimmed)',
  withNote.ok === true && withNote.status === 'accepted' && withNote.userNote === '写成两句话，别用术语。',
  JSON.stringify(withNote.userNote),
)
const noteStored = (await sStored()).find((i) => i.id === '3')
check(
  'note: the supplement is persisted, not merely echoed',
  noteStored.userNote === '写成两句话，别用术语。' && typeof noteStored.userNoteAt === 'string',
)
check('note: an accepted item leaves the pending count', (await sPost({ action: 'suggestions' })).pending === 0)

// ---------- 14. an acceptance can be taken back before the next turn ----------
const revoked = await sPost({ action: 'resolveSuggestion', id: '3', decision: 'revoke' })
check(
  'revoke: an accepted item goes back to waiting',
  revoked.ok === true && revoked.status === 'pending' && revoked.pending === 1,
  JSON.stringify(revoked),
)
const afterRevoke = (await sItems()).find((i) => i.id === '3')
check(
  'revoke: the supplement survives so it can still be edited',
  afterRevoke.status === 'pending' &&
    afterRevoke.userNote === '写成两句话，别用术语。' &&
    afterRevoke.decidedAt === undefined &&
    afterRevoke.deliveredAt === undefined,
)

const reAccepted = await sPost({ action: 'resolveSuggestion', id: '3', decision: 'accept', note: '改成一句话。' })
const nDecision = { kind: 'enter', messages: [] }
const nDelivered = await second.box.preStep({ messages: [{ source: { kind: 'user' } }] }, async () => nDecision)
const nText = nDelivered.messages[0].content[0].text
check(
  'note: the notice carries the supplement to the model',
  nDelivered.messages.length === 1 &&
    nText.includes('用户补充') &&
    nText.includes('改成一句话。') &&
    nText.includes('以它为准'),
  nText.includes('改成一句话。') ? 'carried' : 'missing',
)
check(
  'note: the edited supplement replaced the first one',
  reAccepted.userNote === '改成一句话。' && !nText.includes('写成两句话'),
)

// ---------- 15. the window really is closed once the notice is out ----------
const late = await second.box.route.fetch(
  request({ action: 'resolveSuggestion', id: '3', decision: 'revoke' }),
)
const lateBody = await late.json()
check(
  'revoke: refused (409) once the notice is delivered',
  lateBody.ok === false && late.status === 409 && lateBody.status === 'delivered',
  lateBody.error,
)
check(
  'revoke: the delivered item stays delivered',
  (await sItems()).find((i) => i.id === '3').status === 'delivered',
)
const pendingItem = await sSuggest.execute({ file: 'profile.md', text: '一条还没决定的建议' })
const early = await second.box.route.fetch(
  request({ action: 'resolveSuggestion', id: pendingItem.id, decision: 'revoke' }),
)
check(
  'revoke: refused (409) for an item that never left the waiting area',
  (await early.json()).ok === false && early.status === 409,
)
const unknownRevoke = await second.box.route.fetch(
  request({ action: 'resolveSuggestion', id: '999', decision: 'revoke' }),
)
check(
  'revoke: 404 for an unknown id',
  (await unknownRevoke.json()).ok === false && unknownRevoke.status === 404,
)

// ---------- 16. an empty box means "no supplement at all" ----------
const plainItem = await sSuggest.execute({ file: 'rules-should.md', text: '另一条建议' })
const plain = await sPost({ action: 'resolveSuggestion', id: plainItem.id, decision: 'accept', note: '   ' })
check(
  'note: a blank supplement stores nothing extra',
  plain.userNote === '' && (await sStored()).find((i) => i.id === plainItem.id).userNote === '',
)
const longItem = await sSuggest.execute({ file: 'log.md', text: '第三条建议' })
const capped = await sPost({
  action: 'resolveSuggestion',
  id: longItem.id,
  decision: 'accept',
  note: 'n'.repeat(1500),
})
check('note: caps the supplement at 1000 chars', capped.userNote.length === 1000, `len=${capped.userNote.length}`)
const dismissNoNote = await sSuggest.execute({ file: 'agent.md', text: '第四条建议' })
const dismissedPlain = await sPost({ action: 'resolveSuggestion', id: dismissNoNote.id, decision: 'dismiss' })
check(
  'note: dismissing never records a supplement',
  dismissedPlain.status === 'dismissed' && dismissedPlain.userNote === '',
)

// ---------- 17. an acceptance belongs to the conversation that asked for it ----------
// 0.8.0 kept every acceptance in one global queue: an item accepted in a chat the
// user had already closed was handed to whatever session spoke next, and the model
// then "wrote the memory" in a conversation that had never seen the suggestion.
const noOriginText = (await sItems()).find((i) => i.id === plainItem.id)
check('route: an item proposed without an agent carries no origin', noOriginText.originSession === '')
const legacyTurn2 = await second.box.preStep(
  { agent: { id: 'session-B' }, messages: [{ source: { kind: 'user' } }] },
  async () => ({ kind: 'enter', messages: [] }),
)
check(
  'route: an item with no origin still reaches the next real turn',
  Array.isArray(legacyTurn2.messages) && legacyTurn2.messages.length > 0,
)

const routed = await sSuggest.execute({ file: 'log.md', text: '只属于会话 A 的建议' }, { agent: { id: 'session-A' } })
check(
  'route: the proposal records its origin session',
  (await sStored()).find((i) => i.id === routed.id).originSession === 'session-A',
  JSON.stringify((await sStored()).find((i) => i.id === routed.id)),
)
await sPost({ action: 'resolveSuggestion', id: routed.id, decision: 'accept' })

const otherDecision = { kind: 'enter', messages: [] }
const otherTurn = await second.box.preStep(
  { agent: { id: 'session-B' }, messages: [{ source: { kind: 'user' } }] },
  async () => otherDecision,
)
check('route: another session is NOT handed the acceptance', otherTurn === otherDecision)
check(
  'route: it stays accepted for its own session',
  (await sItems()).find((i) => i.id === routed.id).status === 'accepted',
)

const homeDecision = { kind: 'enter', messages: [] }
const homeTurn = await second.box.preStep(
  { agent: { id: 'session-A' }, messages: [{ source: { kind: 'user' } }] },
  async () => homeDecision,
)
check(
  'route: the origin session gets the notice',
  homeTurn !== homeDecision &&
    Array.isArray(homeTurn.messages) &&
    homeTurn.messages.some((m) => m.content[0].text.includes('只属于会话 A 的建议')),
)

// An acceptance whose origin session never comes back must not sit invisible
// forever: past the grace period, whichever session speaks next picks it up.
const stranded = await sSuggest.execute({ file: 'log.md', text: '原会话再也没回来的建议' }, { agent: { id: 'session-Z' } })
await sPost({ action: 'resolveSuggestion', id: stranded.id, decision: 'accept' })
const storeFile = join(home, 'memory-suggest.json')
const backdated = JSON.parse(await readFile(storeFile, 'utf8'))
backdated.items.find((i) => i.id === stranded.id).decidedAt = new Date(Date.now() - 40 * 60 * 1000).toISOString()
await writeFile(storeFile, JSON.stringify(backdated, null, 2), 'utf8')
const third = makeCtx()
await apply(third.ctx, { dir: memDir })
const lateTurn = await third.box.preStep(
  { agent: { id: 'session-B' }, messages: [{ source: { kind: 'user' } }] },
  async () => ({ kind: 'enter', messages: [] }),
)
check(
  'route: a stranded acceptance is claimed after the grace period',
  Array.isArray(lateTurn.messages) && lateTurn.messages.some((m) => m.content[0].text.includes('原会话再也没回来的建议')),
)

// ---------- 18. 不采纳 is a decision, not silence ----------
// 忽略 (dismiss) drops the item; 不采纳 still tells the model not to write it,
// and carries the supplement — that is how the user says "not this, but that".
const fourth = makeCtx()
await apply(fourth.ctx, { dir: memDir })
const dSuggest = fourth.box.tools.find((t) => t.name === 'memory_suggest')
const dPost = async (payload) => (await fourth.box.route.fetch(request(payload))).json()
const rejected = await dSuggest.execute(
  { file: 'agent.md', text: '不要写的建议' },
  { agent: { id: 'session-D' } },
)
const declined = await dPost({
  action: 'resolveSuggestion',
  id: rejected.id,
  decision: 'decline',
  note: '  不要这个说法，改成「先给结论」。  ',
})
check(
  'decline: the route records the rejection and its supplement',
  declined.ok === true && declined.status === 'declined' && declined.userNote === '不要这个说法，改成「先给结论」。',
  JSON.stringify(declined),
)
const storedDecline = (await dPost({ action: 'suggestions' })).items.find((i) => i.id === rejected.id)
check(
  'decline: the item stays declined on disk, not delivered',
  storedDecline.status === 'declined' && storedDecline.declinedDeliveredAt === undefined,
  JSON.stringify(storedDecline),
)
const declineDecision = { kind: 'enter', messages: [] }
const declineTurn = await fourth.box.preStep(
  { agent: { id: 'session-D' }, messages: [{ source: { kind: 'user' } }] },
  async () => declineDecision,
)
const declineNotice = Array.isArray(declineTurn.messages)
  ? declineTurn.messages.find((m) => m.content[0].text.includes('<MEMORY_SUGGESTION_DECLINED>'))
  : undefined
check(
  'decline: the origin session is told not to write it',
  declineTurn !== declineDecision &&
    declineNotice !== undefined &&
    declineNotice.content[0].text.includes('先给结论') &&
    declineNotice.content[0].text.includes('不要把这些内容写进记忆文件'),
)
check(
  'decline: delivery is marked without changing the status',
  (await dPost({ action: 'suggestions' })).items.find((i) => i.id === rejected.id).declinedDeliveredAt !== undefined,
)
const declineAgain = { kind: 'enter', messages: [] }
const repeatTurn = await fourth.box.preStep(
  { agent: { id: 'session-D' }, messages: [{ source: { kind: 'user' } }] },
  async () => declineAgain,
)
check('decline: the notice is delivered exactly once', repeatTurn === declineAgain)
const lateDeclineRevoke = await dPost({ action: 'resolveSuggestion', id: rejected.id, decision: 'revoke' })
check(
  'decline: revoke is refused (409) once the rejection is delivered',
  lateDeclineRevoke.ok === false && lateDeclineRevoke.status === 'declined',
)
// A rejection that has NOT left yet can be taken back — same window as 采纳.
const fresh = await dSuggest.execute({ file: 'profile.md', text: '还来得及撤回的不采纳' })
await dPost({ action: 'resolveSuggestion', id: fresh.id, decision: 'decline', note: '先不要' })
const undone = await dPost({ action: 'resolveSuggestion', id: fresh.id, decision: 'revoke' })
check(
  'decline: an undelivered rejection can be revoked back to pending',
  undone.ok === true && undone.status === 'pending',
  JSON.stringify(undone),
)
check(
  'decline: revoking drops the stale supplement',
  (await dPost({ action: 'suggestions' })).items.find((i) => i.id === fresh.id).userNote === undefined,
)

for (const entry of [first, second, third, fourth]) {
  for (const fn of entry.box.disposers) if (typeof fn === 'function') fn()
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
