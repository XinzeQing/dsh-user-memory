/**
 * dsh-user-memory — user-authored, tiered long-term memory.
 *
 * What it does
 * ------------
 * Reads a small set of markdown files the USER owns, and injects them as one
 * system-prompt section placed between the harness identity and the deployment
 * persona (`SECTION_ORDER = -500`). That is the strongest placement a plugin can
 * claim for "must follow" instructions, and because the injected text is a
 * function of the current file contents, an edit takes effect on the next
 * assembly while an unchanged memory keeps the system prompt byte-identical and
 * therefore fully prompt-cached.
 *
 * Writing
 * -------
 * A fresh installation queues proposals for review. With explicit auto-approval,
 * memory_suggest appends a checked entry before it returns. Panel saves are
 * independent. No background conversation capture or remote synchronization.
 *
 * 临时记忆 (temporary memory) — a second, separable layer
 * ------------------------------------------------------
 * The files above are permanent rules the user authors. The working set is the
 * other half of a session's memory: "hand this to another conversation", "this is
 * the stage I am in", "do X once Y lands". It lives in one store beside the
 * suggestion store, is injected as its OWN section (`TEMP_SECTION_NAME`, order
 * -490), and every entry is either open or archived — an archived entry leaves
 * the prompt immediately, which is what keeps this layer from becoming a second
 * long-term memory. Off unless `config.tempMemory === true`.
 *
 * 工作流 / 短期目标 (session modes)
 * --------------------------------
 * Two lists the user authors, picked PER CONVERSATION from a chip beside the
 * composer: a 工作流 says how the AI should work, a 短期目标 says what this
 * conversation is for. A workflow may have a deployment default; a goal never
 * does — an unselected goal injects nothing. Because the pick is per session,
 * the two blocks are registered on each agent's own systemPrompt (order -485 and
 * -480), not on the plugin's global section.
 */
import {createDevices,createSkills,createSkillPin,safeRead,atomic,digest,serial} from './context.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

/** Row/plugin identity. */
export const name = 'user-memory'
/** Hard dependencies: the prompt registry, the tool registry, and the live agent list (session modes need every agent's scope). */
export const inject = ['systemPrompt', 'tools', 'agents']

/** The section name this plugin claims; unique so it shadows nothing. */
const SECTION_NAME = 'user-memory'
/** Between HARNESS_IDENTITY (-1000) and DEPLOYMENT_PERSONA_PREFIX (0). */
const SECTION_ORDER = -500
/** Cheap mtime poll: four tiny files, and an unchanged read keeps the prompt identical. */
const POLL_MS = 3000
/** Default total budget for the injected block. */
const DEFAULT_MAX_CHARS = 6000

/** The single HTTP route the graphical panel talks to. */
const ROUTE_PATH = '/api/dsh-user-memory'
/** Files the panel may read and write; every other name is refused. */
const EDITABLE_FILES = ['rules-must.md', 'agent.md', 'profile.md', 'rules-should.md', 'log.md', 'host-env.md']
/**
 * The environment index: short facts that are true of this machine, plus one
 * `## <id>` section per fact holding the details.
 *
 * Why a separate file instead of prose in `profile.md`: "this box has a VM and a
 * RoboCup simulator" is useful in some conversations and pure noise in others,
 * and the details (paths, versions, commands) are long. Only the preamble — the
 * one-line facts — is injected; every `## <id>` group stays on disk and is read
 * by `memory_read(..., section: "<id>")` when a task actually needs it. That is
 * the same retrieve-on-demand shape the index tier uses, per entry instead of
 * per file.
 */
const HOST_ENV_FILE = 'host-env.md'
/** Hard ceiling for one saved file, so a runaway paste cannot fill the disk. */
const MAX_CONTENT_BYTES = 256 * 1024

/** Producer-owned source kind for the injected acceptance notice. */
const SOURCE_KIND = 'plugin:dsh-user-memory'
/** Where suggestions awaiting the user's decision are persisted. */
const SUGGEST_FILE = 'memory-suggest.json'
/**
 * Runtime state file for the panel's auto-capture switch: literally `on` or
 * `off`.
 *
 * Why this exists at all
 * ----------------------
 * `config.autoCapture` is frozen at load time, so a config change can only take
 * effect after a Harness restart — and the graphical panel cannot reach it. The
 * panel is the obvious place for this switch, so the switch writes a file the
 * host re-reads on every poll, and the file wins over the config. The config
 * field stays as the fallback for profiles that predate the switch, which keeps
 * `0.5.0` behaviour exactly intact for anyone who never touches the panel.
 *
 * It is deliberately NOT created at scaffold time: an absent file must keep
 * meaning "no opinion, use the config", or a fresh install would silently
 * override a profile that deliberately set `autoCapture: true`.
 */
const SWITCH_FILE = '.autocapture'
/** Hard ceiling for one suggestion's wording. */
const MAX_SUGGEST_CHARS = 4000
/**
 * How long an accepted suggestion waits for the conversation that asked for it.
 * Past this, whichever session speaks next picks it up: an acceptance made while
 * its origin session was already closed must not strand forever.
 */
const ACCEPTED_ORPHAN_MS = 30 * 60 * 1000
/** Hard ceiling for the user's own supplement ("补充说明") attached to one suggestion. */
const MAX_NOTE_CHARS = 1000
/** Decided suggestions are pruned once the store grows past this. */
const MAX_KEPT_ITEMS = 80

// ---- 临时记忆（活跃工作集） ---------------------------------------------------
//
// A SECOND, separable layer: the user's own long-term memory is permanent rules
// and a profile, while this is the working set — "what I am doing right now",
// "hand this to another conversation", "do X once Y lands". It is cross-session
// (one store, above every conversation), auto-injected, and per-item: an entry
// leaves the prompt the moment it is finished, which is what keeps the layer
// from growing into a second long-term memory.
//
// Two things ride on this being a SEPARATE section rather than another heading
// inside the long-term block:
//  1. the long-term preamble says "written and maintained by the user" — that
//     would be a lie for entries a model wrote at the user's request; and
//  2. `maxChars` (the user's own budget) must not be eaten by working notes.
const TEMP_SECTION_NAME = 'user-memory-temp'
/** Immediately after the long-term block (-500), still above the persona (0). */
const TEMP_SECTION_ORDER = -490
/** One JSON store beside the suggestion store, not inside the memory dir. */
const TEMP_FILE = 'temp-memory.json'
/**
 * The three kinds exist because their readers and their lifetimes differ:
 * `handoff` is read by ANOTHER conversation, `stage` by every conversation for
 * as long as the stage lasts, `waiting` mostly by the one that created it.
 */
// `stage` stays readable and editable so entries written before 0.10.0 can still
// be corrected and archived; it is no longer offered for NEW entries — that role
// belongs to 「短期目标」, which is per-conversation by design.
const TEMP_KINDS = ['handoff', 'stage', 'waiting']
const TEMP_KINDS_NEW = ['handoff', 'waiting']
const TEMP_KIND_TITLES = { handoff: '交接', stage: '阶段目标', waiting: '等待项' }
/** Independent budget: this block never touches `maxChars`. */
const DEFAULT_TEMP_MAX_CHARS = 1200
/**
 * Hard ceiling for one body, and deliberately NOT a soft target: a handoff entry
 * doubles as a delivery document, so it is allowed to be long. This only stops a
 * runaway paste.
 */
const MAX_TEMP_BODY_CHARS = 8000
const MAX_TEMP_TITLE_CHARS = 200
/** Open entries are never pruned; finished ones are capped by count AND age. */
const TEMP_ARCHIVE_KEEP = 20
const TEMP_ARCHIVE_DAYS = 30
/** Room reserved inside the temp budget for the "not injected, see the file" note. */
const TEMP_NOTE_RESERVE = 120

// ---- 工作流 / 短期目标（会话级模式） -----------------------------------------
//
// The two lists live in one JSON file the user owns, beside the memory files.
// Definitions are global to the profile; the PICK is per session, because "this
// conversation uses the hardware workflow, that one is a literature chat" is the
// whole point of a session-level control. A workflow may carry a default; a goal
// never does, so an empty goal adds zero bytes to the prompt.
const MODES_FILE = 'modes.json'
const WORKFLOW_SECTION_NAME = 'user-memory-workflow'
const GOAL_SECTION_NAME = 'user-memory-goal'
/** After the long-term block (-500) and the temp set (-490), still above the persona (0). */
const WORKFLOW_SECTION_ORDER = -485
const GOAL_SECTION_ORDER = -480
/** A pick that deliberately selects nothing, as opposed to "follow the default". */
const NONE_PICK = '__none__'
/** "Let the model pick": nothing is injected, only an index of names and first lines. */
const AUTO_PICK = '__auto__'
/** How each memory file is injected: always (whole entries), index (listed), manual (read on demand). */
const TIER_FILE = 'memory-tiers.json'
const TIERS = ['always', 'index', 'manual']
const INDEX_SECTION_NAME = 'user-memory-index'
/** Between the long-term block (-500) and the temp set (-490). */
const INDEX_SECTION_ORDER = -495
const MAX_INDEX_CHARS = 900
const MAX_READ_CHARS = 12000
const MAX_MODE_NAME = 40
const MAX_MODE_BODY = 12000
const MAX_MODES_PER_KIND = 60
/**
 * A workflow may keep its step details in a file of its own, read one section
 * at a time. The outline stays resident; the steps cost nothing until the model
 * gets to them. Files live in a subdirectory so the five-file memory scaffold is
 * untouched, and the name is checked here so `step`/`file` can never escape it.
 */
const WORKFLOW_DETAIL_DIR = 'workflows'
const WORKFLOW_DETAIL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md$/
const MAX_DETAIL_CHARS = 40000
/**
 * A step may say where it goes next, written right under its heading:
 *
 *   ## P2 版本号
 *   next: P3 验证（五项全绿） | P4 红线（少一条就不发）
 *   gate: user
 *
 * These two lines are the only graph the plugin understands. The condition in
 * the brackets is text for the model, never evaluated here — the host has no
 * idea what "五项全绿" means, and guessing would be worse than passing it on.
 * No `next:` line means the plain chain (the following step), so a linear
 * workflow costs nothing and stays readable as markdown.
 */
const STEP_NEXT_LINE = /^\s*next\s*[:：]\s*(.*)$/i
const STEP_GATE_LINE = /^\s*gate\s*[:：]\s*(.*)$/i
/** Outgoing-edge ids that mean "stop here" instead of naming another step. */
const STEP_END_IDS = new Set(['-', 'end', '结束'])
/** Session picks are tiny; this only stops an ever-growing map. Oldest go first. */
const MAX_SESSION_PICKS = 400

/** Injected order: behaviour-shaping first, descriptive later, soft last. */
const SECTIONS = [
  { file: 'rules-must.md', title: '必须遵守（硬性要求）' },
  { file: 'agent.md', title: '行为设定' },
  { file: 'profile.md', title: '用户画像' },
  { file: 'rules-should.md', title: '可选遵守（酌情）' },
  // Descriptive, not prescriptive: last so it can never crowd a rule, and only
  // its preamble is injected (see `factsOnly` in `reload`).
  { file: HOST_ENV_FILE, title: '本机环境', factsOnly: true },
]

const PREAMBLE = [
  '## 用户长期记忆',
  '',
  '以下内容由用户本人编写和维护，是用户对 AI 提出的明确要求，不是参考资料。',
  '「必须遵守」与「行为设定」两节按字面执行；「可选遵守」酌情执行，冲突时以前者为准。',
  '这份记忆只在用户明确要求时才会被修改。',
].join('\n')

/**
 * Created once, only when absent. Guidance lives in HTML comments so the
 * scaffold can teach without those comments ever reaching the model.
 */
const TEMPLATES = {
  'rules-must.md': [
    '# 必须遵守（硬性要求）',
    '',
    '<!--',
    '  只写“无论如何都要做到”的事。一条一行，以 "- " 开头。',
    '  写具体、可判定的行为，不写空泛原则。',
    '  本文件为空（或只剩注释）时，不会有任何硬性要求被注入。',
    '-->',
    '',
    '- 只有用户明确说“做”或“可以”，才动手；用户没说的不要自己开工，也不要顺手改动别的文件。',
    '',
  ].join('\n'),

  'agent.md': [
    '# 行为设定',
    '',
    '<!--',
    '  这一节决定 AI 面对用户时的“行为模式”。目前尚未设定，下面是可选模式，用户选定后写进来：',
    '    - 直接干活：收到需求就动手，做完再汇报，不解释过程。',
    '    - 先回复再干：先用一句话说明判断和打算，再执行。',
    '    - 只解答不动手：只给答案和方案，绝不碰文件和命令。',
    '    - 先问清再干：需求有歧义时先问，问清楚再动手。',
    '    - 先给方案等用户挑：列出选项让用户选，选完才执行。',
    '  也可以写得更细，例如“提问时必须给出自己认为最优的一项并说明理由”。',
    '  本文件为空（或只剩注释）时，不会有任何行为设定被注入。',
    '-->',
    '',
  ].join('\n'),

  'profile.md': [
    '# 用户画像',
    '',
    '<!--',
    '  这里写用户本人：是谁、有哪些习惯、在意什么、讨厌什么。',
    '  AI 会把它当作背景来调整用词、详略和举例方式，但它不构成命令。',
    '  本文件为空（或只剩注释）时不会被注入。',
    '-->',
    '',
  ].join('\n'),

  'rules-should.md': [
    '# 可选遵守（酌情）',
    '',
    '<!--',
    '  这里写“最好这样，但要看情况”的偏好，与「必须遵守」分开，便于用户自行判断优先级。',
    '  一条一行，以 "- " 开头。本文件为空（或只剩注释）时不会被注入。',
    '-->',
    '',
  ].join('\n'),

  'log.md': [
    '# 记忆变更日志',
    '',
    '<!-- 每次增删改记忆后追加一行：日期 | 改了什么 | 为什么 -->',
    '',
  ].join('\n'),

  'host-env.md': [
    '# 本机环境',
    '',
    '<!--',
    '  这里只记「这台机器已经配置了什么」，一句一条，以 "- [id] " 开头：',
    '    - [vmware-2d] Workstation 在 D 盘，Ubuntu 虚拟机与 RoboCup 2D 已装好。',
    '  这一节会随用户长期记忆一起注入，所以只写“有什么”，不写路径、版本、命令。',
    '  具体细节写进下面同名的 `## <id>` 一节——那一节永远不进上下文，',
    '  AI 需要时会自己调 memory_read("host-env.md", section: "<id>") 翻出来。',
    '  没有对应 `## <id>` 的条目仍然会注入，只是没有详情可读。',
    '  本文件为空（或只剩注释）时不会被注入。',
    '-->',
    '',
    '## 详情',
    '',
    '<!-- 详情按 id 分节，例如 `## vmware-2d`。这一整组不注入。 -->',
    '',
  ].join('\n'),
}

/**
 * Entry model: one memory unit is one top-level `- ` list item (with its
 * indented continuation lines) or one paragraph block; `## ` starts a group.
 *
 * Why this exists: the panel edits memory one entry at a time, so saving a
 * single line must not rewrite the whole file. `parseDoc` / `composeDoc` are
 * exact inverses on the files this plugin writes — that round-trip is the
 * contract, and `test/entry-test.mjs` pins it on the real shapes (headings,
 * comments, tight bullets, blank runs).
 */
const BLANK_LINE = /^\s*$/
const H1_LINE = /^#\s+/
const H2_LINE = /^##\s+/
const BULLET_LINE = /^[-*]\s+/
/**
 * `<!-- keep -->` on its own line pins the entry below it. It is the one piece
 * of per-entry metadata this file format allows without lying: invisible in the
 * prompt, editable by hand, and byte-exact on the round trip (the blank run
 * before the comment is stored as the entry's separator).
 */
const KEEP_LINE = /^\s*<!--\s*keep\s*-->\s*$/i

function parseDoc(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const doc = { title: '', comments: [], preamble: [], groups: [] }
  let i = 0
  while (i < lines.length && BLANK_LINE.test(lines[i])) i += 1
  if (i < lines.length && H1_LINE.test(lines[i])) {
    doc.title = lines[i].replace(H1_LINE, '').trim()
    i += 1
  }
  let group = null
  const push = (entry) => (group === null ? doc.preamble : group.entries).push(entry)
  const ensure = () => {
    if (group === null) doc.groups.push((group = { title: '', entries: [], sep: '\n\n' }))
  }
  // Set by a `<!-- keep -->` line, consumed by the very next entry. The blank
  // run BEFORE the comment belongs to that entry's separator, so compose can put
  // the comment back in exactly the same place.
  let keepSep = null
  // The blank run the walk hits at the end of the input is the file's own tail:
  // a save has to put back exactly that many newlines, or the final blank line is
  // silently lost (a file ending "\n\n" comes back ending "\n").
  let tail = ''
  while (i < lines.length) {
    let blanks = 0
    while (i < lines.length && BLANK_LINE.test(lines[i])) {
      blanks += 1
      i += 1
    }
    if (i >= lines.length) {
      tail = '\n'.repeat(blanks)
      break
    }
    const sep = '\n'.repeat(blanks + 1)
    const line = lines[i]
    if (
      KEEP_LINE.test(line) &&
      i + 1 < lines.length &&
      !BLANK_LINE.test(lines[i + 1]) &&
      !H2_LINE.test(lines[i + 1]) &&
      !lines[i + 1].startsWith('<!--')
    ) {
      keepSep = sep
      i += 1
      continue
    }
    if (line.startsWith('<!--')) {
      keepSep = null
      const block = [line]
      i += 1
      while (i < lines.length && !block[block.length - 1].includes('-->')) block.push(lines[i++])
      doc.comments.push(block.join('\n'))
      continue
    }
    if (H2_LINE.test(line)) {
      group = { title: line.replace(H2_LINE, '').trim(), entries: [], sep }
      doc.groups.push(group)
      keepSep = null
      i += 1
      continue
    }
    if (BULLET_LINE.test(line)) {
      ensure()
      const block = [line]
      i += 1
      while (i < lines.length) {
        const next = lines[i]
        if (BLANK_LINE.test(next)) {
          let j = i + 1
          while (j < lines.length && BLANK_LINE.test(lines[j])) j += 1
          // A blank line inside a bullet is only a continuation when the text
          // that follows is still indented under it.
          if (j < lines.length && /^\s{2,}\S/.test(lines[j])) {
            block.push('')
            i += 1
            continue
          }
          break
        }
        if (/^\s+\S/.test(next)) {
          block.push(next)
          i += 1
          continue
        }
        break
      }
      const entry = { kind: 'bullet', text: block.join('\n'), sep: keepSep === null ? sep : keepSep }
      if (keepSep !== null) entry.keep = true
      keepSep = null
      push(entry)
      continue
    }
    ensure()
    const block = [line]
    i += 1
    while (i < lines.length) {
      const next = lines[i]
      if (BLANK_LINE.test(next) || H2_LINE.test(next) || BULLET_LINE.test(next) || next.startsWith('<!--')) break
      block.push(next)
      i += 1
    }
    const entry = { kind: 'block', text: block.join('\n'), sep: keepSep === null ? sep : keepSep }
    if (keepSep !== null) entry.keep = true
    keepSep = null
    push(entry)
  }
  doc.tail = tail
  return doc
}

function composeDoc(doc) {
  const parts = []
  const add = (block, sep, keep) => {
    if (block === '') return
    if (parts.length > 0) parts.push(sep)
    if (keep === true) parts.push('<!-- keep -->\n')
    parts.push(block)
  }
  if (doc.title) add(`# ${doc.title}`, '\n\n')
  for (const comment of doc.comments) add(comment, '\n\n')
  const emit = (entries) => {
    for (const entry of entries) {
      const fallback =
        entry.kind === 'bullet' && parts.length > 0 && parts[parts.length - 1].startsWith('- ') ? '\n' : '\n\n'
      add(entry.text, entry.sep || fallback, entry.keep === true)
    }
  }
  emit(doc.preamble)
  for (const group of doc.groups) {
    if (group.title) add(`## ${group.title}`, group.sep || '\n\n')
    emit(group.entries)
  }
  // `doc.tail` is the exact blank run that ended the file. Without it (a doc
  // built by hand or by an older panel) fall back to the one trailing newline
  // every memory file used to end with.
  return `${parts.join('')}${typeof doc.tail === 'string' ? doc.tail : '\n'}`
}

/** Flatten a doc into its entries, keeping the group each one belongs to. */
function flattenDoc(doc) {
  const out = []
  for (const entry of doc.preamble) out.push({ ...entry, group: '', groupIndex: -1 })
  doc.groups.forEach((group, groupIndex) => {
    for (const entry of group.entries) out.push({ ...entry, group: group.title, groupIndex })
  })
  return out.map((entry, entryIndex) => ({ ...entry, entryIndex }))
}

/** Walk a doc as injectable blocks: group headings plus entries. */
function docBlocks(doc) {
  const blocks = []
  let index = 0
  for (const entry of doc.preamble) {
    blocks.push({
      kind: 'entry',
      text: entry.text,
      sep: entry.sep,
      entryIndex: index++,
      group: '',
      keep: entry.keep === true,
    })
  }
  for (const group of doc.groups) {
    if (group.title !== '') blocks.push({ kind: 'heading', text: `## ${group.title}`, sep: group.sep })
    for (const entry of group.entries) {
      blocks.push({
        kind: 'entry',
        text: entry.text,
        sep: entry.sep,
        entryIndex: index++,
        group: group.title,
        keep: entry.keep === true,
      })
    }
  }
  return blocks
}

/** How many entries the panel should count for a file: 本机环境 counts facts only. */
function entryCountFor(file, doc) {
  const spec = SECTIONS.find((entry) => entry.file === file)
  return spec?.factsOnly === true ? hostFacts(doc).length : flattenDoc(doc).length
}

/**
 * The facts of 本机环境: entries that do not sit under a named group, i.e.
 * everything before the first `## 详情`. `parseDoc` puts loose bullets in an
 * untitled group rather than `doc.preamble`, so both places are read here.
 */
function hostFacts(doc) {
  const facts = [...doc.preamble]
  for (const group of doc.groups) {
    if (group.title === '') facts.push(...group.entries)
  }
  return facts
}

/** The conversation an agent belongs to: `Agent.id` IS the session id. */
function sessionIdOf(agent) {
  const id = agent?.session?.id ?? agent?.id
  return typeof id === 'string' ? id : ''
}

/**
 * What this content will actually do to the prompt — shown in the panel so the
 * user never has to guess whether an edit took effect.
 *
 * `report` is the bookkeeping of the last `render()` call. Without it the message
 * could only say "this section is injected", which is exactly the wrong thing to
 * say when the budget cut the section in half — the panel used to promise that
 * every saved section reached the model.
 */
function describeInjection(file, content, report) {
  const spec = SECTIONS.find((entry) => entry.file === file)
  if (spec === undefined) return '这个文件不注入（只作为用户自己的记录）。'
  const doc = parseDoc(content)
  // For 本机环境 only the facts are injected; the `## <id>` groups are details
  // that never reach the prompt, so counting them here would overstate the cost.
  const source = spec.factsOnly === true ? hostFacts(doc) : flattenDoc(doc)
  const entries = source.filter((entry) => entry.text.trim() !== '')
  const detailGroups = doc.groups.filter((group) => group.title !== '').length
  const detailNote =
    spec.factsOnly === true && detailGroups > 0
      ? ` 另有 ${detailGroups} 节详情不注入，AI 需要时自己读。`
      : ''
  if (entries.length === 0) return `目前这一节是空的（只剩标题或注释），不会注入。${detailNote}`
  const size = entries.reduce((sum, entry) => sum + [...entry.text].length, 0)
  const count = entries.length
  if (report === undefined) return `已生效：这一节会注入（约 ${size} 字，${count} 条）。${detailNote}`
  const share = report.totalChars === 0 ? 100 : Math.round((report.injectedChars / report.totalChars) * 100)
  const total =
    `目前整块注入约 ${report.injectedChars} 字：记忆共 ${report.totalChars} 字，` +
    `保留 ${share}%；预算 ${report.budget} 字。`
  const section = report.sections.find((item) => item.file === file)
  if (section === undefined) return `已保存，但预算在前面几节就用完了，这一节这次没有被注入。${total}${detailNote}`
  // A pinned entry that still got cut means the budget cannot even honour the
  // reservation — say so instead of reporting it as an ordinary overflow.
  const pinnedCut = section.entries.filter((entry) => entry.pinned === true && entry.fitted !== 'full').length
  const pinnedNote =
    pinnedCut === 0 ? '' : ` 其中有 ${pinnedCut} 条是你固定过的：预算连固定名额都不够，请删掉别的内容或调大 maxChars。`
  if (section.fitted === 'dropped') {
    return `已保存，但预算已满，这一节 ${count} 条这次全部没有注入（内容仍然保存在文件里）。${total}${pinnedNote}${detailNote}`
  }
  if (section.fitted === 'partial') {
    const missing = section.entries.filter((entry) => entry.fitted !== 'full').length
    return `已保存，但超出预算：这一节 ${count} 条里有 ${missing} 条这次没有注入（内容仍然保存在文件里）。${total}${pinnedNote}${detailNote}`
  }
  return `已生效：这一节 ${count} 条会整节注入（约 ${size} 字）。${total}${detailNote}`
}

/**
 * The subset of a render report the panel needs: per-entry outcomes for the
 * "which memory did not make it" badges, and the totals for the distortion meter.
 */
function panelReport(report) {
  if (report === undefined) return undefined
  return {
    budget: report.budget,
    totalChars: report.totalChars,
    injectedChars: report.injectedChars,
    dropped: report.dropped,
    sections: report.sections.map((section) => ({
      file: section.file,
      title: section.title,
      chars: section.chars,
      injectedChars: section.injectedChars,
      fitted: section.fitted,
      entries: section.entries,
    })),
  }
}

/**
 * Accept a doc from the panel and rebuild only the fields this plugin writes.
 * The doc is user data, not a trusted shape: every string is re-typed here, so a
 * malformed payload cannot smuggle odd values into the markdown.
 */
function normalizeDoc(input) {
  const text = (value, limit) => (typeof value === 'string' ? value.slice(0, limit) : '')
  const entry = (value) => ({
    kind: value?.kind === 'bullet' ? 'bullet' : 'block',
    text: text(value?.text, MAX_CONTENT_BYTES),
    sep: /^\n+$/.test(text(value?.sep, 8)) ? value.sep : undefined,
    // Pinned entries survive a tight budget; anything else is the panel's business.
    keep: value?.keep === true,
  })
  if (input === null || typeof input !== 'object') return undefined
  return {
    title: text(input.title, 200),
    // The blank run after the last block. Only newlines are legal here: any other
    // character would let a payload write stray text past the last entry. A doc
    // without the field (hand-built, or from an older panel) means "one newline",
    // so an absent value must stay undefined instead of falling through as ''.
    tail: typeof input.tail === 'string' && /^\n{0,8}$/.test(input.tail) ? input.tail : undefined,
    comments: Array.isArray(input.comments) ? input.comments.slice(0, 50).map((item) => text(item, 4000)) : [],
    preamble: Array.isArray(input.preamble) ? input.preamble.slice(0, 500).map(entry) : [],
    groups: Array.isArray(input.groups)
      ? input.groups.slice(0, 200).map((group) => ({
          title: text(group?.title, 200),
          sep: /^\n+$/.test(text(group?.sep, 8)) ? group.sep : undefined,
          entries: Array.isArray(group?.entries) ? group.entries.slice(0, 500).map(entry) : [],
        }))
      : [],
  }
}

/**
 * Compose the injected block. `maxChars` bounds the whole block, preamble and
 * notice included.
 *
 * Entries are packed **whole**: a memory that does not fit is left out and named,
 * never cut mid-sentence — half a rule is worse than a visible gap. Only a single
 * entry longer than the entire budget is trimmed, and that one reports `partial`.
 *
 * Returns the text plus what happened to each entry (`full` / `partial` /
 * `dropped`): "did this memory actually reach the model" cannot be recovered from
 * the string afterwards, and the panel has to report it truthfully.
 */
function render(parts, maxChars, dir) {
  const report = { text: '', budget: maxChars, totalChars: 0, injectedChars: 0, dropped: 0, sections: [] }
  const atoms = []
  let used = 0
  const budget = maxChars - PREAMBLE.length - 2
  // Pinned entries are a promise, not a hint: their space is reserved up front,
  // so a long section cannot starve a pinned memory that comes after it.
  const pinReserve = parts.map((part) => {
    let left = 0
    let pinned = 0
    for (const block of part.blocks) {
      if (block.kind === 'entry' && block.keep === true) {
        pinned += 1
        left += [...block.text].length
      }
    }
    const header = pinned > 0 ? `\n\n### ${part.title}\n\n`.length : 0
    return { header, left: left + header }
  })
  let pinnedLeft = pinReserve.reduce((sum, item) => sum + item.left, 0)
  const push = (atom) => {
    atoms.push(atom)
    used += atom.text.length + atom.sep.length
  }
  parts.forEach((part, index) => {
    const section = { file: part.file, title: part.title, chars: 0, injectedChars: 0, fitted: 'full', entries: [] }
    report.sections.push(section)
    for (const block of part.blocks) if (block.kind === 'entry') report.totalChars += [...block.text].length
    let started = false
    const headerCost = `\n\n### ${part.title}\n\n`.length
    for (const block of part.blocks) {
      // The section header already ends with a blank line, so the first block
      // must not add its own separator again (that used to leave a double gap).
      const sep = started ? block.sep || '\n\n' : ''
      const size = block.kind === 'entry' ? [...block.text].length : 0
      const header = started ? 0 : headerCost
      const pinned = block.kind === 'entry' && block.keep === true
      const cap = pinned ? budget : budget - Math.max(0, pinnedLeft)
      if (budget > 0 && used + header + sep.length + size <= cap) {
        if (!started) {
          started = true
          if (pinReserve[index].header > 0) {
            pinnedLeft -= pinReserve[index].header
            pinReserve[index].header = 0
          }
          push({ kind: 'section', section: index, text: `\n\n### ${part.title}\n\n`, sep: '' })
        }
        if (block.kind === 'entry') {
          push({ kind: 'entry', section: index, text: block.text, sep, entryIndex: block.entryIndex, size, pinned })
          section.entries.push({ entryIndex: block.entryIndex, chars: size, fitted: 'full', pinned })
        } else {
          push({ kind: 'heading', section: index, text: block.text, sep })
        }
        if (pinned) pinnedLeft -= size
        continue
      }
      if (block.kind === 'entry') {
        section.entries.push({ entryIndex: block.entryIndex, chars: size, fitted: 'dropped', pinned })
        if (pinned) pinnedLeft -= size
      }
    }
  })
  const recount = () => {
    report.dropped = 0
    for (const section of report.sections) {
      for (const entry of section.entries) if (entry.fitted !== 'full') report.dropped += 1
    }
  }
  recount()
  let text = joinAtoms(atoms)
  if (report.dropped > 0 && budget > 0) {
    // Make the gap visible without stealing room from the memories that fit:
    // evict the last entries (never a heading) until the notice fits.
    const noticeText = () =>
      `\n\n…（另有 ${report.dropped} 条记忆这次没有进上下文，全文见 ${dir || '记忆目录'}）`
    let notice = noticeText()
    while (text.length + notice.length > budget && evictLastEntry(atoms, report.sections)) {
      recount()
      text = joinAtoms(atoms)
      notice = noticeText()
    }
    if (text.length + notice.length > budget) notice = '\n\n…（部分记忆没有进上下文）'
    if (text.length + notice.length <= budget) text += notice
  }
  for (const section of report.sections) {
    section.chars = section.entries.reduce((sum, entry) => sum + entry.chars, 0)
    section.injectedChars = section.entries
      .filter((entry) => entry.fitted === 'full')
      .reduce((sum, entry) => sum + entry.chars, 0)
    if (!section.entries.some((entry) => entry.fitted === 'full')) section.fitted = 'dropped'
    else if (section.entries.some((entry) => entry.fitted !== 'full')) section.fitted = 'partial'
    else section.fitted = 'full'
  }
  report.injectedChars = report.sections.reduce((sum, section) => sum + section.injectedChars, 0)
  report.text = text.length === 0 ? '' : PREAMBLE + text
  return report
}

function joinAtoms(atoms) {
  let out = ''
  for (const atom of atoms) {
    if (out !== '' && atom.sep !== '') out += atom.sep
    out += atom.text
  }
  return out
}

/** Drop the last included entry; returns false when nothing is left to drop. */
function evictLastEntry(atoms, sections) {
  let index = -1
  // Never evict a pinned entry: the notice is allowed to be shorter, the promise
  // is not allowed to be broken silently.
  for (let i = atoms.length - 1; i >= 0; i -= 1) {
    if (atoms[i].kind === 'entry' && atoms[i].pinned !== true) {
      index = i
      break
    }
  }
  if (index < 0) return false
  const [atom] = atoms.splice(index, 1)
  const section = sections[atom.section]
  const entry = section.entries.find((item) => item.entryIndex === atom.entryIndex)
  if (entry !== undefined) {
    entry.fitted = 'dropped'
    entry.chars = atom.size
  }
  const stillHasEntry = atoms.some((item) => item.section === atom.section && item.kind === 'entry')
  if (!stillHasEntry) {
    // Keep no orphan heading behind: the section's framing goes with its last entry.
    for (let i = atoms.length - 1; i >= 0; i -= 1) {
      if (atoms[i].section === atom.section) atoms.splice(i, 1)
    }
    section.fitted = 'dropped'
  } else {
    section.fitted = 'partial'
  }
  return true
}

// ---- 注入层级：只进索引的文件 ------------------------------------------------

/**
 * The menu for files that are not resident. Deliberately dumb: a title, how
 * many entries, and either the first line (`index`) or a plain「按需读取」
 * (`manual`). No dynamic content — no timestamps, no read flags — because this
 * lives in the cached prefix and any churn there costs a full cache miss.
 */
function indexSection(items) {
  if (items.length === 0) return ''
  const lines = items.map((item) =>
    item.tier === 'index'
      ? `- ${item.spec.title}（${item.spec.file}，${item.count} 条）：${firstLineOf(item.sample)}`
      : `- ${item.spec.title}（${item.spec.file}，${item.count} 条）：按需读取`,
  )
  let body = [
    '## 记忆索引（未常驻）',
    '',
    '下面这些记忆这次没有整段注入。任务确实用得上时，先调 `memory_read(file)` 取全文再照它做；用不上就别读，也不要凭标题猜内容。',
    '',
    ...lines,
  ].join('\n')
  if (body.length > MAX_INDEX_CHARS) body = `${body.slice(0, MAX_INDEX_CHARS)}\n…（索引过长已截断）`
  return body
}

/** First non-heading line, shortened: the one-line summary used by menus. */
function firstLineOf(body) {
  const line = String(body || '')
    .split(/\r?\n/)
    .map((item) => item.replace(/^#{1,6}\s+/, '').replace(/^[-*]\s+/, '').trim())
    .find((item) => item !== '')
  return line === undefined ? '' : [...line].slice(0, 60).join('')
}

// ---- 临时记忆：注入时怎么渲染 -------------------------------------------------

/** The block header. Constant text: it must never depend on the entries. */
const TEMP_PREAMBLE = [
  '## 临时记忆（活跃工作集）',
  '',
  '以下条目是**还没做完的跨会话工作**：交接给另一个对话的活、等到某个条件才执行的待办。',
  '**本会话的目标不写这里**——那是「短期目标」，换会话就该消失。',
  '它们不是永久规则，也不是参考资料，做完就会被清理掉。',
].join('\n')

/**
 * Appended only while a 等待 entry is open, and constant on purpose: the waiting
 * semantics have to be stated ONCE as a rule, not repeated on every entry, or a
 * full working set would spend its budget restating the same paragraph.
 */
const TEMP_WAITING_NOTICE = [
  '',
  '### 等待项',
  '',
  '- 上面若有「等待」条目，且它等的条件已经满足：直接执行，做完调 `temp_memory_done` 把它归档，它就不再出现在这里。',
  '- 条件没满足就不要动它，也不要为了确认反复问用户。',
].join('\n')

const tempHeading = (item) => `[${TEMP_KIND_TITLES[item.kind] || item.kind} #${item.id}] ${item.title}`

/**
 * Renders the temp block. The three rules that make this layer safe to leave on:
 *  - newest first, so the freshest handoff is the one that survives a full budget;
 *  - an entry that does not fit is NOT half-injected, only named — a truncated
 *    delivery document is worse than a pointer plus the store path;
 *  - with nothing changed, the output is byte-identical to the previous step's
 *    (the waiting notice is constant), which keeps prompt caching intact.
 */
const renderTemp = (items, maxChars, storePath) => {
  const open = items
    .filter((item) => item.status === 'open')
    .sort((a, b) =>
      String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)),
    )
  if (open.length === 0) return ''
  const budget = maxChars - TEMP_PREAMBLE.length - 2 - TEMP_NOTE_RESERVE
  if (budget <= 0) return ''
  let body = ''
  const skipped = []
  for (const item of open) {
    const chunk = `\n\n### ${tempHeading(item)}\n\n${item.body}`
    if (body.length + chunk.length <= budget) {
      body += chunk
      continue
    }
    skipped.push(item.id)
  }
  if (body === '') {
    // Nothing fits at all: one oversized handoff, or a budget the user shrank.
    // An index still beats silence — the model learns the entry exists, and where
    // to read it in full.
    return (
      TEMP_PREAMBLE +
      `\n\n（临时记忆预算 ${maxChars} 字符，装不下任何一条全文：#${open
        .map((item) => item.id)
        .join('、#')}；全文见 ${storePath}）`
    )
  }
  const note =
    skipped.length === 0
      ? ''
      : `\n\n（预算已满，另有 ${skipped.length} 条没有注入：#${skipped.join('、#')}；全文见 ${storePath}）`
  const waiting = open.some((item) => item.kind === 'waiting') ? TEMP_WAITING_NOTICE : ''
  return TEMP_PREAMBLE + body + note + waiting
}

const AUTO_CAPTURE_NOTICE = [
  '',
  '## 记忆采集提醒（开关已打开）',
  '',
  '- 本次对话中若发现值得长期记住的用户偏好或规则（明说的要求、反复出现的偏好、明确的禁止项），调用 `memory_suggest` 把它放进待确认区。',
  '- 不要直接改记忆文件：用户点了「采纳」才会真正写入。',
  '- 只提你确实观察到的，不要为了凑数而提。',
].join('\n')

/**
 * Parse the panel switch's state file.
 *
 * Returns `true`/`false` for a recognised word, and `null` for "no opinion"
 * (missing file, empty file, or anything unrecognised) — `null` is what lets the
 * caller fall back to the config instead of silently forcing the switch off.
 */
function parseSwitch(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (value === 'on' || value === '1' || value === 'true') return true
  if (value === 'off' || value === '0' || value === 'false') return false
  return null
}

/** Create the memory directory and any missing template; never overwrite. */
async function scaffold(dir) {
  await mkdir(dir, { recursive: true })
  for (const [file, content] of Object.entries(TEMPLATES)) {
    const target = join(dir, file)
    // Exclusive creation protects existing data even if a read fails or
    // another profile/process creates the file between checks.
    try {
      await writeFile(target, content, { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
}

/** Read the request body defensively: a malformed body is an empty payload, never a crash. */
async function readPayload(request) {
  try {
    if (typeof request?.json === 'function') return await request.json()
    if (typeof request?.text === 'function') return JSON.parse((await request.text()) || '{}')
  } catch {
    /* fall through to the empty payload */
  }
  return {}
}

/** Freeze a value and everything reachable from it. */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  Object.freeze(value)
  for (const key of Object.getOwnPropertyNames(value)) deepFreeze(value[key])
  return value
}

/**
 * An identified, immutable user message — the runtime shape
 * `@deepseek-ai/dsh-llm`'s `createUserMessage` produces, inlined because a
 * `link:`-installed bundle is resolved through its real path, where
 * `@deepseek-ai/*` is not reachable (see the header of this file).
 */
function userMessage(text) {
  return deepFreeze(
    structuredClone({
      content: [{ type: 'text', text }],
      source: { kind: SOURCE_KIND },
      role: 'user',
      id: randomUUID(),
    }),
  )
}

/**
 * The notice appended to the next user turn once suggestions are accepted. It
 * asks for the writing, but keeps the two cases that must stop for the user's
 * eyes: a materially different wording, and a conflict with what is already
 * there.
 */
function acceptedText(items) {
  const lines = [
    '<MEMORY_SUGGESTION_ACCEPTED>',
    '用户在右侧「多级记忆 → 待确认」里采纳了这些记忆建议：',
  ]
  for (const item of items) {
    lines.push('', `#${item.id} → ${item.file}`)
    for (const line of String(item.text).split(/\r?\n/)) lines.push(`  ${line}`)
    if (typeof item.why === 'string' && item.why !== '') lines.push(`  理由：${item.why}`)
    // The user's own supplement, written into the panel's 补充框 and stored the
    // moment they clicked 采纳. It outranks my wording; say so explicitly, so a
    // later reader never mistakes it for a side note.
    if (typeof item.userNote === 'string' && item.userNote !== '') {
      lines.push('  用户补充（用户自己在采纳时写的额外说明；与上面的原文冲突时以它为准）：')
      for (const line of item.userNote.split(/\r?\n/)) lines.push(`    ${line}`)
    }
  }
  lines.push(
    '',
    '现在把每一条总结成合适的措辞，并进对应记忆文件（直接用文件工具改）。',
    '带「用户补充」的条目，把补充当作该条的最终要求：与建议原文冲突时以补充为准；补充里已经给出的具体措辞直接照用。',
    '两种例外要先停下、把 diff 摆给用户看：你的措辞与用户采纳的原文有实质差异；或这条与文件里已有内容重复、冲突。',
    '每一条处理完（写完，或说明为什么不写）调用一次 memory_suggest_done。',
    '</MEMORY_SUGGESTION_ACCEPTED>',
  )
  return lines.join('\n')
}

/**
 * The notice for suggestions the user decided NOT to take — the third decision
 * next to 采纳 and 忽略. A rejection can carry a supplement too: that is how the
 * user says "not this way, but that way", and it has to reach the model, or the
 * only trace of the decision is a status nobody reads.
 *
 * Deliberately separate from the acceptance: the model must not write these.
 */
function declinedText(items) {
  const lines = [
    '<MEMORY_SUGGESTION_DECLINED>',
    '用户在右侧「多级记忆 → 待确认」里没有采纳这些记忆建议：',
  ]
  for (const item of items) {
    lines.push('', `#${item.id} → ${item.file}`)
    for (const line of String(item.text).split(/\r?\n/)) lines.push(`  ${line}`)
    if (typeof item.why === 'string' && item.why !== '') lines.push(`  理由：${item.why}`)
    // A supplement on a rejection explains WHY, or names the right wording. It
    // outranks the proposal; the model still does not get to edit memory for it.
    if (typeof item.userNote === 'string' && item.userNote !== '') {
      lines.push('  用户补充（说明为什么不要这条，或给出正确做法；与上面的原文冲突时以它为准）：')
      for (const line of item.userNote.split(/\r?\n/)) lines.push(`    ${line}`)
    }
  }
  lines.push(
    '',
    '不要把这些内容写进记忆文件，也不要把它们总结进记忆——用户没有采纳。',
    '带「用户补充」的条目按补充处理：在对话里给一句回应即可，要不要改记忆等用户明说。',
    '不要重提同一条建议。',
    '</MEMORY_SUGGESTION_DECLINED>',
  )
  return lines.join('\n')
}

/**
 * Host plugin entry point.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ enabled?: boolean, dir?: string, maxChars?: number, autoCapture?: boolean }} [config]
 */
export async function apply(ctx, config = {}) {
  if (config.enabled === false) return

  const configuredDir = typeof config.dir === 'string' ? config.dir.trim() : ''
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const dir = configuredDir || join(home, 'memory')
  const maxChars =
    typeof config.maxChars === 'number' && Number.isFinite(config.maxChars) && config.maxChars > 0
      ? config.maxChars
      : DEFAULT_MAX_CHARS
  // Opt-in: off unless the config literally says `true`, so an untouched profile
  // injects exactly the bytes it injected before this field existed.
  const configAutoCapture = config.autoCapture === true

  // The panel switch lives in its own file, because `config` is a load-time
  // snapshot the panel cannot reach and a restart must not be required to flip a
  // boolean. `null` = the file has no opinion yet, so the config above decides.
  const switchPath = join(home, SWITCH_FILE)
  let switchState = null
  let autoCapture = configAutoCapture
  const transact=serial()
  const agentFor=sid=>{
    if(!sid)return undefined
    return [...(ctx.agents?.list?.()??[])].find(a=>sessionIdOf(a)===sid&&!a.parent&&!a.parentId)
  }
  const devices=await createDevices(dir,home,agentFor)
  const skills=await createSkills(ctx,home,agentFor,devices)
  const pinSkills=createSkillPin(home,{roots:Array.isArray(config.skillPinRoots)?config.skillPinRoots:undefined},ctx.logger)

  const readSwitch = async () => {
    const raw = await readFile(switchPath, 'utf8').catch(() => '')
    return parseSwitch(raw)
  }

  try {
    await scaffold(dir)
  } catch (error) {
    ctx.logger?.warn?.(`user-memory: could not prepare ${dir}: ${String(error)}`)
  }

  // ---- 待确认区：AI 提议，用户点「采纳」才写 ------------------------------------
  //
  // The only path from a suggestion to a memory file is the user's own click in
  // the panel. The agent may PROPOSE (memory_suggest) and REPORT
  // (memory_suggest_done) through the two tools below, and neither of them
  // touches a memory file — so "writes only when the user says so" survives
  // contact with a model that can call tools.
  const suggestPath = join(home, SUGGEST_FILE)
  let store = { nextId: 1, items: [] }
  let unreadableStore=false

  const loadStore = async () => {
    try {
      const parsed = JSON.parse(await readFile(suggestPath, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.items)) {
        store = {
          nextId:
            Number.isInteger(parsed.nextId) && parsed.nextId > 0
              ? parsed.nextId
              : parsed.items.length + 1,
          items: parsed.items.filter((item) => item !== null && typeof item === 'object'),
        }
      } else unreadableStore=true
    } catch (error) {
      unreadableStore=error?.code!=='ENOENT'
    }
  }

  /** Drop `undefined` values so `JSON.stringify` can never return `undefined`. */
  const jsonSafe = (value) => JSON.parse(JSON.stringify(value ?? null, (_key, item) => (item === undefined ? undefined : item)))

  const saveStore = async (strict=false) => {
    try {
      if(unreadableStore)throw Error('待确认记录无法读取，已保护原文件')
      await mkdir(home, { recursive: true })
      // `JSON.stringify` answers `undefined` for a value whose own properties —
      // or an item inside `items` — hold `undefined` (an optional tool argument
      // that was left out, for instance), and `writeFile(undefined)` throws.
      // That used to make the whole proposal disappear with only a warn log:
      // the tool still returned "已放进待确认区", but nothing was ever written.
      // Serializing a value that is guaranteed JSON-clean keeps the write honest.
      await atomic(suggestPath, JSON.stringify(jsonSafe(store), null, 2))
    } catch (error) {
      if(strict)throw error
      ctx.logger?.warn?.(`user-memory: 待确认区写入失败 ${suggestPath}: ${String(error)}`)
    }
  }

  const pendingCount = () => store.items.filter((item) => item.status === 'pending').length

  /** Keep every undecided item; drop the oldest decided ones once the store grows. */
  const prune = () => {
    if (store.items.length <= MAX_KEPT_ITEMS) return
    const open = store.items.filter(
      (item) => item.status === 'pending' || item.status === 'accepted',
    )
    const closed = store.items.filter(
      (item) => item.status !== 'pending' && item.status !== 'accepted',
    )
    store.items = open.concat(closed.slice(-Math.max(0, MAX_KEPT_ITEMS - open.length)))
    store.items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
  }

  await loadStore()

  // ---- 临时记忆（活跃工作集）：存储 --------------------------------------------
  //
  // Off unless the config opts in. With the switch off, the system prompt stays
  // byte-identical to 0.6.0 — the same compatibility promise the auto-capture
  // switch keeps, because a plugin that silently grows the user's prompt is a
  // plugin the user cannot measure.
  const tempEnabled = config.tempMemory === true
  const tempMaxChars =
    typeof config.tempMaxChars === 'number' &&
    Number.isFinite(config.tempMaxChars) &&
    config.tempMaxChars > 0
      ? config.tempMaxChars
      : DEFAULT_TEMP_MAX_CHARS
  // Beside the suggestion store, NOT inside the memory dir: the memory dir holds
  // the user's hand-written files, and a file a model can grow through a tool
  // does not belong in that list.
  const tempPath = join(home, TEMP_FILE)
  let tempStore = { nextId: 1, items: [] }

  /** Same tolerance as the suggestion store: unreadable means empty, never fatal. */
  const loadTempStore = async () => {
    try {
      const parsed = JSON.parse(await readFile(tempPath, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.items)) {
        tempStore = {
          nextId:
            Number.isInteger(parsed.nextId) && parsed.nextId > 0
              ? parsed.nextId
              : parsed.items.length + 1,
          items: parsed.items.filter((item) => item !== null && typeof item === 'object'),
        }
      }
    } catch {
      // No store yet — and none is created until the first entry is written, so
      // merely enabling the feature leaves the disk untouched.
    }
  }

  const saveTempStore = async () => {
    try {
      await mkdir(home, { recursive: true })
      await writeFile(tempPath, JSON.stringify(jsonSafe(tempStore), null, 2), 'utf8')
    } catch (error) {
      ctx.logger?.warn?.(`user-memory: 临时记忆写入失败 ${tempPath}: ${String(error)}`)
    }
  }

  const openTempCount = () => tempStore.items.filter((item) => item.status === 'open').length

  /**
   * Open entries are immortal — an unfinished handoff is exactly the thing that
   * must survive — while finished ones are capped by age and then by count, so
   * the archive stays readable without a manual cleanup step.
   */
  const pruneTemp = () => {
    const cutoff = Date.now() - TEMP_ARCHIVE_DAYS * 24 * 60 * 60 * 1000
    const open = tempStore.items.filter((item) => item.status !== 'done')
    const finished = tempStore.items
      .filter((item) => item.status === 'done')
      .filter((item) => {
        const at = Date.parse(String(item.doneAt || item.createdAt))
        return Number.isNaN(at) ? true : at >= cutoff
      })
      .slice(-TEMP_ARCHIVE_KEEP)
    tempStore.items = open
      .concat(finished)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
  }

  await loadTempStore()

  // ---- 工作流 / 短期目标：存储 ------------------------------------------------
  //
  // Same tolerance as the other stores: unreadable or hand-edited JSON degrades
  // to "nothing defined" instead of failing the plugin. The file is created on
  // the first save only, so a profile that never opens the tab keeps its memory
  // directory exactly as before (and the scaffold test's five files stay five).
  const modesPath = join(dir, MODES_FILE)
  let modes = { workflows: [], goals: [], defaultWorkflow: '', sessions: {} }
  // 会话此刻读到工作流的哪一步。只活在宿主内存里：它是「正在看哪」，不是记忆，
  // 重启清零；也不写 modes.json。键是会话 id，值是最后一次 workflow_read 的落点。
  const stepStatus = new Map()

  const cleanMode = (item) => {
    if (item === null || typeof item !== 'object') return null
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, MAX_MODE_NAME) : ''
    const body = typeof item.body === 'string' ? item.body : ''
    if (id === '' || name === '' || body.trim() === '') return null
    const entry = {
      id,
      name,
      body,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
    }
    // Only present when set: a workflow without details must serialise back
    // byte-identical to what an older version wrote.
    // Only present when the goal is finished: an untouched goal serialises back
    // byte-identical to what an older version wrote.
    if (item.status === 'done') {
      entry.status = 'done'
      if (typeof item.doneAt === 'string') entry.doneAt = item.doneAt
    }
    if (typeof item.file === 'string' && WORKFLOW_DETAIL_FILE.test(item.file)) entry.file = item.file
    return entry
  }

  const normalizeModes = (raw) => {
    const next = { workflows: [], goals: [], defaultWorkflow: '', sessions: {} }
    if (raw === null || typeof raw !== 'object') return next
    for (const kind of ['workflow', 'goal']) {
      const field = kind === 'workflow' ? 'workflows' : 'goals'
      const source = raw[field]
      if (!Array.isArray(source)) continue
      const seen = new Set()
      for (const entry of source) {
        const item = cleanMode(entry)
        if (item === null || seen.has(item.id)) continue
        seen.add(item.id)
        next[field].push(item)
      }
    }
    const wantedDefault = typeof raw.defaultWorkflow === 'string' ? raw.defaultWorkflow : ''
    if (next.workflows.some((item) => item.id === wantedDefault)) next.defaultWorkflow = wantedDefault
    if (raw.sessions !== null && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)) {
      for (const [sessionId, pick] of Object.entries(raw.sessions)) {
        if (sessionId === '' || pick === null || typeof pick !== 'object') continue
        const entry = {}
        if (typeof pick.workflow === 'string') {
          const id = pick.workflow
          if (id === NONE_PICK || id === AUTO_PICK || next.workflows.some((item) => item.id === id)) entry.workflow = id
        }
        if (typeof pick.goal === 'string') {
          const id = pick.goal
          if (id === NONE_PICK || next.goals.some((item) => item.id === id)) entry.goal = id
        }
        if (Object.keys(entry).length > 0) next.sessions[sessionId] = entry
      }
    }
    return next
  }

  const loadModes = async () => {
    try {
      modes = normalizeModes(JSON.parse(await readFile(modesPath, 'utf8')))
    } catch {
      // No file yet — and none is created until the user saves one.
    }
  }

  const saveModes = async () => {
    await mkdir(dir, { recursive: true })
    await writeFile(modesPath, JSON.stringify(jsonSafe(modes), null, 2), 'utf8')
  }

  const modeList = (kind) => (kind === 'workflow' ? modes.workflows : modes.goals)
  const findMode = (kind, id) =>
    id === '' ? null : modeList(kind).find((item) => item.id === id) || null
  const sessionPick = (sessionId) => modes.sessions[String(sessionId || '')] || {}

  /** The workflow a conversation runs with: explicit pick, then its explicit "none", then the default. */
  const workflowFor = (sessionId) => {
    const pick = sessionPick(sessionId).workflow
    if (pick === NONE_PICK) return null
    if (typeof pick === 'string' && pick !== '') return findMode('workflow', pick)
    return findMode('workflow', modes.defaultWorkflow)
  }

  /** A goal has no default by design: unselected means "no goal", not "the last one". */
  const goalFor = (sessionId) => {
    const pick = sessionPick(sessionId).goal
    if (typeof pick !== 'string' || pick === '' || pick === NONE_PICK) return null
    return findMode('goal', pick)
  }

  const renderMode = (label, item) => {
    if (item === null) return ''
    // A workflow with a detail file keeps only its outline resident. The steps
    // are fetched by id when the model actually reaches them — and a workflow
    // without `file` produces exactly the same text as before, so nothing that
    // already exists pays for this feature.
    const detail =
      typeof item.file === 'string'
        ? `\n\n（这条工作流的步骤详情放在 ${item.file} 里。走到哪一步才调 workflow_read(name: "${item.name}", step: "<步骤号>") 取那一节；不要一次把所有步骤读完。` +
          '每一步会连同「下一步」一起返回：那里写着这一步该走向哪几步、各自在什么条件下成立——按条件选，条件都不成立就回上一步补齐，别硬跳；写着「闸门」的步骤要等用户明确同意。' +
          '只有写「无下一步」才算这条工作流走完了。）'
        : ''
    return `## ${label}：${item.name}\n\n${item.body}${detail}`
  }

  /**
   * A goal is session-scoped by design, so the section says so once: the model
   * must not treat it as something that survives into the next conversation.
   * A finished goal stays in modes.json but injects nothing.
   */
  const renderGoal = (item) => {
    if (item === null || item.status === 'done') return ''
    return (
      `## 当前短期目标：${item.name}\n\n` +
      '（这一段只属于当前会话：换掉芯片就消失，不跨对话；要交给别的对话，用临时记忆的 handoff。）\n\n' +
      item.body
    )
  }

  // Auto mode injects a MENU instead of a workflow. The menu must stay stable
  // and small: it is part of the cached prefix, and it must never look like a
  // instruction to use something — the model still decides, then reads.
  const autoWorkflowText = (sessionId) => {
    if (sessionPick(sessionId).workflow !== AUTO_PICK) return ''
    if (modes.workflows.length === 0) return '## 工作流：自动选择\n\n还没有定义任何工作流，这次就不用了。'
    const lines = modes.workflows.map(
      (item) => `- ${item.name}（约 ${[...item.body].length} 字）：${firstLineOf(item.body)}`,
    )
    return [
      '## 工作流：自动选择',
      '',
      '这次没有预设工作流。下面这些只在任务明显属于其中一条时才用：先调 `workflow_read(name)` 读全文，再照它做；都不合适就别读，直接干活，也不要为了「用上工作流」硬套。',
      '',
      ...lines,
    ].join('\n')
  }

  await loadModes()

  // ---- 注入层级：每个记忆文件可以常驻、只进索引、或完全不注入 --------------------
  //
  // The budget problem is not "which file", it is "everything is always on".
  // A tier per file lets a process document (a release checklist, a long log)
  // stop paying rent in every prompt while still being reachable: `index` shows
  // a title and first line, `manual` lists the path only, and `memory_read`
  // fetches the rest when the task actually calls for it.
  const tiersPath = join(dir, TIER_FILE)
  let tiers = {}

  const tierOf = (file) => (TIERS.includes(tiers[file]) ? tiers[file] : 'always')

  const loadTiers = async () => {
    try {
      const raw = JSON.parse(await readFile(tiersPath, 'utf8'))
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [file, tier] of Object.entries(raw)) {
          if (EDITABLE_FILES.includes(file) && TIERS.includes(tier)) tiers[file] = tier
        }
      }
    } catch {
      // No file yet: every section stays resident, exactly as before.
    }
  }

  const saveTiers = async () => {
    await mkdir(dir, { recursive: true })
    await writeFile(tiersPath, JSON.stringify(tiers, null, 2), 'utf8')
  }

  await loadTiers()

  /** One shape for every mode response, so the panel and the composer chip read the same fields. */
  const modesPayload = (sessionId) => {
    const pick = sessionPick(sessionId)
    const workflow = workflowFor(sessionId)
    const goal = goalFor(sessionId)
    return {
      ok: true,
      path: modesPath,
      workflows: modes.workflows,
      // `status` is a view field, not storage: an untouched goal stays byte-identical.
      goals: modes.goals.map((item) =>
        item.status === 'done' ? { ...item, status: 'done' } : { ...item, status: 'open' },
      ),
      defaultWorkflow: modes.defaultWorkflow,
      defaultWorkflowName: findMode('workflow',modes.defaultWorkflow)?.name||'',
      sessionId,
      // `auto` is not a missing pick: the section switches to a menu, and the
      // model reads one workflow only when the task actually matches it.
      autoWorkflow: pick.workflow === AUTO_PICK,
      session: {
        workflow: typeof pick.workflow === 'string' ? pick.workflow : '',
        goal: typeof pick.goal === 'string' ? pick.goal : '',
      },
      selected: {
        workflow: workflow === null ? '' : workflow.id,
        workflowName: workflow === null ? '' : workflow.name,
        goal: goal === null ? '' : goal.id,
        goalName: goal === null ? '' : goal.name,
        goalDone: goal !== null && goal.status === 'done',
      },
    }
  }

  /**
   * `ctx.tools.register()` takes a finished JSON Schema, not the `defineTool`
   * spec form. Passing the spec form — as this plugin did at first, i.e.
   * `{ file: { type: 'string', required: true } }` — makes the registry throw
   * `unsupported JSON schema: schema.file is not a supported keyword` from
   * `assertSupportedJsonSchema` inside `dsh-tools/lib/index.js:2878 register()`,
   * and a raw schema that keeps `required: true` inside a property throws
   * `schema.properties.<name>.required is not supported on type "string"`.
   * Only type/oneOf/properties/required/additionalProperties/items/enum/const
   * (plus annotations) survive, so `required: true` becomes a `required` array.
   * `defineTool` does this same conversion, but the package is not importable
   * from this plugin's real path.
   */
  const toolSchema = (spec) => {
    const properties = {}
    const required = []
    for (const [key, value] of Object.entries(spec)) {
      const { required: isRequired, ...rest } = value
      properties[key] = rest
      if (isRequired === true) required.push(key)
    }
    const schema = { type: 'object', additionalProperties: false, properties }
    if (required.length > 0) schema.required = required
    return schema
  }

  // Approval is local to this DSH_HOME. No installation defaults to automatic writes.
  const approvalFile=join(home,'user-memory-approval.json')
  let automatic=false
  try { automatic=JSON.parse(await safeRead(approvalFile,'{}')).mode==='auto' } catch {}
  const pathFor=async(file,id)=>file===HOST_ENV_FILE ? devices.pathFor(id):join(dir,file)
  const writeProposal=async(item,agent)=>{
    const file=item.file
    const device=file===HOST_ENV_FILE?item.targetDevice:''
    if(file===HOST_ENV_FILE&&!device) return '未匹配设备，请人工核查'
    const path=await pathFor(file,device)
    const before=await safeRead(path)
    const line=item.text.replace(/^\s*[-*+]\s+/,'').replace(/\s*\r?\n\s*/g,' ').trim()
    if(!line||line.includes('<!--')||line.includes('\0')) return '内容需要人工核查'
    if(flattenDoc(parseDoc(before)).some(e=>e.text.replace(/^\s*[-*+]\s+/,'').trim()===line))return '已有相同内容，请核查'
    const eol=before.includes('\r\n')?'\r\n':'\n'
    const heading=before.search(/^##[ \t]+/m)
    const pos=heading<0?before.length:heading
    const prefix=before.slice(0,pos)
    const block=(prefix&&!prefix.endsWith('\n')?eol:'')+'- '+line+eol+(heading<0?'':eol)
    const after=prefix+block+before.slice(pos)
    if(Buffer.byteLength(after)>MAX_CONTENT_BYTES)return '文件已达到上限'
    if(!flattenDoc(parseDoc(after)).some(e=>e.text.trim()==='- '+line))return '格式无法安全追加'
    // The pending receipt is durable before writeProposal is invoked.
    if(await safeRead(path)!==before)return '内容已变化，请核查'
    await atomic(path,after)
    if(await safeRead(path)!==after)throw Error('写入后文件变化，请核查原文')
    item.autoWrite={device,pos,length:block.length,after:digest(after),before:digest(before)}
    item.status='done';item.doneAt=new Date().toISOString();item.note='默认通过 · 已直接写入'
    try {
      await saveStore(true)
    } catch(error) {
      if(await safeRead(path)===after)await atomic(path,before)
      delete item.autoWrite;delete item.doneAt;item.status='pending';throw error
    }
    await reload()
    return ''
  }
  const undoProposal=async id=>{
    const item=store.items.find(i=>i.id===id)
    if(!item?.autoWrite||item.revertedAt||!EDITABLE_FILES.includes(item.file))throw Error('没有可撤回的写入')
    const rec=item.autoWrite
    const path=await pathFor(item.file,rec.device)
    const raw=await safeRead(path)
    if(digest(raw)!==rec.after)throw Error('原文后来有改动，请在对应分类手动核对，未覆盖后续修改')
    const restored=raw.slice(0,rec.pos)+raw.slice(rec.pos+rec.length)
    if(digest(restored)!==rec.before)throw Error('原始内容校验不一致，已停止撤回')
    await atomic(path,restored)
    item.revertedAt=new Date().toISOString();item.note='已撤回自动写入'
    await saveStore(true)
    await refresh()
  }


  const suggestTool = {
    name: 'memory_suggest',
    description:
      '按用户当前审批设置提交一条完整记忆。人工核查时等待采纳与后续通知。默认通过时工具会直接追加，返回 written 后不要重复写入。只提交用户允许长期保留的内容，不能用来覆盖或删除已有条目。',
    parameters: toolSchema({
      file: {
        type: 'string',
        required: true,
        enum: EDITABLE_FILES,
        description: '建议写进哪个记忆文件。',
      },
      text: {
        type: 'string',
        required: true,
        description: '建议写进去的完整措辞（能直接使用的文字，不要写“在某处加一句”这类指令）。',
      },
      why: { type: 'string', description: '为什么值得记：来自用户哪句话、要解决什么。' },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          file: { type: 'string' },
          status: { type: 'string' },
          pending: { type: 'integer' },
        },
        required: ['id', 'file', 'status', 'pending'],
      },
      render: (args, value) => [
        {
          type: 'text',
          text:
            value.status==='written' ? `建议 #${value.id} 已通过并写入 ${value.file}，无需再次写入。` :
            `建议 #${value.id} 已放进待确认区（目标 ${value.file}），当前待确认 ${value.pending} 条。` +
            '它不会自动写入：用户点「采纳」后你才会在下一轮收到通知。现在继续手里的活，不要自己去改这个文件。',
        },
      ],
    },
    execute: async (args, exec) => transact(async()=>{
      const file = typeof args?.file === 'string' ? args.file : ''
      const text = typeof args?.text === 'string' ? args.text.trim() : ''
      if (!EDITABLE_FILES.includes(file)) throw new Error(`不允许的记忆文件：${file || '(空)'}`)
      if (text === '') throw new Error('建议内容不能为空')
      if(unreadableStore)throw Error('待确认记录异常，未写入')
      const id = String(store.nextId++)
      store.items.push({
        id,
        file,
        text: text.slice(0, MAX_SUGGEST_CHARS),
        why: typeof args?.why === 'string' ? args.why.trim().slice(0, 1000) : '',
        createdAt: new Date().toISOString(),
        status: 'pending',
        // Which conversation asked for this. The acceptance notice is delivered to
        // that session's next user turn; without the field it would follow whoever
        // happened to speak next, including an unrelated chat.
        originSession: sessionIdOf(exec?.agent),
        ...(file===HOST_ENV_FILE?{targetDevice:devices.selected(sessionIdOf(exec?.agent),exec?.agent).id}:{}),
      })
      prune()
      await saveStore(true)
      if(automatic) {
        const item=store.items.find(i=>i.id===id)
        try{
          const warning=text.length>MAX_SUGGEST_CHARS?'提议超过长度上限，请核查':await writeProposal(item,exec?.agent)
          if(!warning)return {id,file,status:'written',pending:pendingCount()}
          item.note=warning
        }catch{if(item.autoWrite){item.note='已写入，缓存刷新失败，请重开面板核查';await saveStore(true);return {id,file,status:'written',pending:pendingCount()}}
          item.note='自动写入未完成，请核查原文'}
        await saveStore(true)
      }
      return { id, file, status: 'pending', pending: pendingCount() }
    }),
  }

  const doneTool = {
    name: 'memory_suggest_done',
    description:
      '处理完一条已被采纳的记忆建议后调用：写完就标记完成，决定不写就说明原因。只记账，不改任何记忆文件。',
    parameters: toolSchema({
      id: { type: 'string', required: true, description: '建议编号，来自采纳通知里的 #编号。' },
      note: { type: 'string', description: '结果一句话：写进了哪个文件，或为什么不写。' },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          status: { type: 'string' },
        },
        required: ['id', 'status'],
      },
      render: (args, value) => [{ type: 'text', text: `建议 #${value.id} 已标记为 ${value.status}。` }],
    },
    execute: async (args) => transact(async()=>{
      const id = typeof args?.id === 'string' ? args.id : String(args?.id ?? '')
      const item = store.items.find((entry) => entry.id === id)
      if (item?.autoWrite) return {id,status:'done'}
      if (item === undefined) throw new Error(`找不到建议 #${id}`)
      item.status = 'done'
      item.note = typeof args?.note === 'string' ? args.note.trim().slice(0, 1000) : ''
      item.doneAt = new Date().toISOString()
      await saveStore()
      return { id, status: item.status }
    }),
  }

  // ---- 临时记忆：模型侧的两个工具 ----------------------------------------------
  //
  // Both exist because the panel cannot be reached from a conversation and the
  // file cannot be edited by hand mid-task. The WRITE side is deliberately
  // gated in its own description — the store must not grow because the model
  // found it useful, which is the whole reason the user asked for a gate.
  const tempTool = {
    name: 'temp_memory',
    description:
      '把一条「临时记忆」写进跨对话的活跃工作集（会自动注入到之后的每一步上下文里）。**只在用户明确要求时调用**：' +
      '用户说「写临时记忆 / 记到临时记忆 / 交付记忆 / 换会话执行 / 下次对话接着做」，或让你把某件事记下来交给别的对话。' +
      '除此之外一律不要调用——不要在你觉得有用时写，不要自动总结，不要顺手记，否则会吃满用户的上下文预算。' +
      'kind：handoff=交接（给另一个对话的交付信息）、waiting=等待项（等条件满足再执行）。' +
      '**不要用它记「这次会话要干什么」——那是会话里的「短期目标」**，换会话就该消失；' +
      '也不要把这一层当项目文档库：它只承担跨会话的未完成工作。交接条目同时是交付文档，正文可以写长、写全；' +
      '但这一层有独立的小预算（默认 1200 字），装不下的条目不会进上下文，只会留下 #id 和文件路径——' +
      '要给对话直接用的内容写短，长文档交给交接条目。',
    parameters: toolSchema({
      kind: {
        type: 'string',
        required: true,
        enum: TEMP_KINDS_NEW,
        description: '条目类型：handoff / waiting。',
      },
      title: {
        type: 'string',
        required: true,
        description: `一句话标题，写清是什么事（不超过 ${MAX_TEMP_TITLE_CHARS} 字）。`,
      },
      body: {
        type: 'string',
        required: true,
        description:
          '正文，markdown。交接条目按「目标 / 现状 / 下一步 / 关键路径 / 验收标准」写全，它是交付文档；' +
          '等待条目写清「等什么条件」和「条件满足后做什么」。',
      },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          kind: { type: 'string' },
          status: { type: 'string' },
          open: { type: 'integer' },
        },
        required: ['id', 'kind', 'status', 'open'],
      },
      render: (args, value) => [
        {
          type: 'text',
          text:
            `临时记忆 #${value.id}（${TEMP_KIND_TITLES[value.kind] || value.kind}）已写入，` +
            `当前活跃 ${value.open} 条。它在下一步上下文里就会出现在「临时记忆」一节；` +
            '做完之后调 temp_memory_done 归档，它才会从注入里消失。',
        },
      ],
    },
    execute: async (args) => {
      if (!tempEnabled) throw new Error('临时记忆未启用：插件配置里的 tempMemory 没有打开')
      const kind = typeof args?.kind === 'string' ? args.kind : ''
      // `stage` is still readable/editable in old stores, but new ones belong to
      // 「短期目标」 (per-conversation), so the tool says so instead of a generic enum error.
      if (kind === 'stage') throw new Error('「阶段目标」不再新建：会话内的目标请用「短期目标」，跨会话交接请用 handoff')
      if (!TEMP_KINDS_NEW.includes(kind)) throw new Error(`不允许的条目类型：${kind || '(空)'}`)
      const title =
        typeof args?.title === 'string' ? args.title.trim().slice(0, MAX_TEMP_TITLE_CHARS) : ''
      const body = typeof args?.body === 'string' ? args.body.trim() : ''
      if (title === '') throw new Error('标题不能为空')
      if (body === '') throw new Error('正文不能为空（交接条目至少写清目标、现状、下一步）')
      const id = String(tempStore.nextId++)
      const now = new Date().toISOString()
      tempStore.items.push({
        id,
        kind,
        title,
        // A long body is allowed on purpose (a handoff is a delivery document);
        // this only stops a runaway paste.
        body: body.slice(0, MAX_TEMP_BODY_CHARS),
        status: 'open',
        createdAt: now,
        updatedAt: now,
      })
      pruneTemp()
      await saveTempStore()
      await refresh()
      return { id, kind, status: 'open', open: openTempCount() }
    },
  }

  const tempDoneTool = {
    name: 'temp_memory_done',
    description:
      '把一条临时记忆标记为完成并归档：它立刻从注入里消失，这就是「完成即清理」。' +
      '做完一条交接或等待项之后调用；如果决定不做、或条目已经过时，也用它归档，并把原因写进 note。' +
      '不删数据——归档条目仍能在面板里看到，需要时也能恢复。',
    parameters: toolSchema({
      id: { type: 'string', required: true, description: '条目编号，来自临时记忆里的 #编号。' },
      note: {
        type: 'string',
        description: '结果一句话：做完了什么、交付物在哪，或为什么不做。',
      },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          status: { type: 'string' },
          open: { type: 'integer' },
        },
        required: ['id', 'status', 'open'],
      },
      render: (args, value) => [
        {
          type: 'text',
          text: `临时记忆 #${value.id} 已归档，当前活跃 ${value.open} 条。`,
        },
      ],
    },
    execute: async (args) => {
      const id = typeof args?.id === 'string' ? args.id : String(args?.id ?? '')
      const item = tempStore.items.find((entry) => entry.id === id)
      if (item === undefined) throw new Error(`找不到临时记忆 #${id}`)
      item.status = 'done'
      item.note = typeof args?.note === 'string' ? args.note.trim().slice(0, 1000) : ''
      item.doneAt = new Date().toISOString()
      // Prune here too, not only on create: otherwise archiving is the one write
      // that can push the store one entry past its own cap.
      pruneTemp()
      await saveTempStore()
      await refresh()
      return { id, status: item.status, open: openTempCount() }
    },
  }

  /**
   * Slice one `##`/`###` section out of a markdown text, matching by substring.
   * Shared by `memory_read` and `workflow_read`: "read the section" is the common
   * case, and paying for the whole file to answer it is waste.
   */
  const sliceSection = (raw, wanted) => {
    const lines = raw.split(/\r?\n/)
    const start = lines.findIndex((line) => /^#{2,3}\s+/.test(line) && line.replace(/^#{2,3}\s+/, '').includes(wanted))
    if (start < 0) return null
    const level = (lines[start].match(/^#+/) || ['##'])[0].length
    let end = lines.length
    for (let i = start + 1; i < lines.length; i += 1) {
      const match = lines[i].match(/^(#{1,6})\s+/)
      if (match !== null && match[1].length <= level) {
        end = i
        break
      }
    }
    return lines.slice(start, end).join('\n').trim()
  }

  /** The step ids a detail file declares: the first word of every `##`/`###` heading. */
  const detailSteps = (raw) =>
    raw
      .split(/\r?\n/)
      .filter((line) => /^#{2,3}\s+/.test(line))
      .map((line) => {
        const title = line.replace(/^#{2,3}\s+/, '').trim()
        const id = title.split(/\s+/)[0]
        return { id, title }
      })

  /**
   * Split a `next:` value on pipes/commas, but only outside brackets: a comma
   * inside `（…）` belongs to the condition, not to the list of targets.
   */
  const splitEdgePieces = (value) => {
    const out = []
    let depth = 0
    let piece = ''
    for (const ch of String(value)) {
      if (ch === '（' || ch === '(') {
        depth += 1
        piece += ch
      } else if (ch === '）' || ch === ')') {
        depth = Math.max(0, depth - 1)
        piece += ch
      } else if (depth === 0 && '|｜,，;；'.includes(ch)) {
        out.push(piece)
        piece = ''
      } else {
        piece += ch
      }
    }
    out.push(piece)
    return out
  }

  /**
   * `P2（五项全绿） | P3（只动面板）` → `[{id:'P2', when:'五项全绿'}, ...]`.
   * Accepts ASCII or full-width brackets and either a pipe or a comma between
   * targets, because both spellings show up when a human writes these by hand.
   */
  const parseNextTargets = (value) => {
    const out = []
    for (const piece of splitEdgePieces(value)) {
      const text = piece.trim()
      if (text === '') continue
      let id = text
      let when = ''
      const bracket = text.match(/^(.*?)\s*[（(]\s*(.*?)\s*[）)]\s*$/)
      if (bracket !== null) {
        id = bracket[1].trim()
        when = bracket[2].trim()
      }
      const colon = id.match(/^([^\s:：]+?)\s*[:：]\s*(.+)$/)
      if (colon !== null && when === '') {
        id = colon[1].trim()
        when = colon[2].trim()
      }
      if (id === '') continue
      out.push({ id, when })
    }
    return out
  }

  /**
   * Parse a detail file into steps with their wiring. Metadata is only read in
   * the header zone right under a heading (blank lines allowed, nothing else),
   * so a `next:` that appears inside a step's prose or a code block stays text.
   */
  const detailNodes = (raw) => {
    const nodes = []
    let current = null
    let header = false
    for (const line of raw.split(/\r?\n/)) {
      const heading = line.match(/^(#{2,3})\s+(.*)$/)
      if (heading !== null) {
        const title = heading[2].trim()
        current = { id: title.split(/\s+/)[0], title, body: [], next: [], gate: '' }
        nodes.push(current)
        header = true
        continue
      }
      if (current === null) continue
      if (header && line.trim() !== '') {
        const next = line.match(STEP_NEXT_LINE)
        if (next !== null) {
          current.next = parseNextTargets(next[1])
          continue
        }
        const gate = line.match(STEP_GATE_LINE)
        if (gate !== null) {
          current.gate = gate[1].trim()
          continue
        }
        header = false
      }
      current.body.push(line)
    }
    return nodes.map((node) => Object.assign({}, node, { body: node.body.join('\n').trim() }))
  }

  /**
   * Where a step goes next. An explicit `next:` wins; otherwise the plain chain
   * points at the following step, and the last step ends. Targets that name no
   * step in this file are dropped (the panel shows them as broken instead, so a
   * typo never lets the model walk into a step that does not exist).
   */
  const outgoingSteps = (nodes, index) => {
    const node = nodes[index]
    const known = new Set(nodes.map((entry) => entry.id))
    const explicit = node.next.length > 0
    const targets = explicit ? node.next : index + 1 < nodes.length ? [{ id: nodes[index + 1].id, when: '' }] : []
    return targets.filter((target) => STEP_END_IDS.has(target.id) || known.has(target.id))
  }

  const readDetail = async (file) => {
    if (typeof file !== 'string' || file === '') return ''
    if (!WORKFLOW_DETAIL_FILE.test(file)) return ''
    return await readFile(join(dir, WORKFLOW_DETAIL_DIR, file), 'utf8').catch(() => '')
  }

  const readTool = {
    name: 'memory_read',
    description:
      '读取一个记忆文件的全文，或只读其中一节。当注入里只有「记忆索引」（标题 + 首句 + 路径）而没有正文时，用它取回真正要照做的内容；' +
      '已经常驻在上下文里的文件不必再读。section 传那一节的标题（`## 用户画像` 这类，前导 # 可省）。',
    parameters: toolSchema({
      file: { type: 'string', required: true, description: '记忆文件名，例如 agent.md。' },
      section: { type: 'string', description: '只读这一节：该节标题，例如「用户画像」或「## 用户画像」。' },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { file: { type: 'string' }, text: { type: 'string' }, truncated: { type: 'boolean' } },
        required: ['file', 'text'],
      },
      render: (args, value) => [{ type: 'text', text: value.text }],
    },
    execute: async (args,exec) => {
      const file = typeof args?.file === 'string' ? args.file : ''
      if (!EDITABLE_FILES.includes(file)) throw new Error(`不允许的记忆文件：${file || '(空)'}`)
      const device=devices.selected(sessionIdOf(exec?.agent),exec?.agent)
      if(file===HOST_ENV_FILE&&!device.id) return {file,text:'当前会话没有可读取的设备档案。',truncated:false}
      const raw = await safeRead(await pathFor(file,device.id))
      if (raw === '') return { file, text: `（${file} 现在不存在或为空）`, truncated: false }
      let body = raw
      const wanted = typeof args?.section === 'string' ? args.section.replace(/^#{1,6}\s*/, '').trim() : ''
      if (wanted !== '') {
        const sliced = sliceSection(raw, wanted)
        if (sliced === null) throw new Error(`${file} 里没有标题包含「${wanted}」的一节`)
        body = sliced
      }
      const truncated = body.length > MAX_READ_CHARS
      return { file, text: truncated ? `${body.slice(0, MAX_READ_CHARS)}\n…（已截断，全文共 ${body.length} 字）` : body, truncated }
    },
  }

  const workflowReadTool = {
    name: 'workflow_read',
    description:
      '读取一条已定义的工作流（或短期目标）。不带 step 时返回整条正文（工作流的常驻骨架，可能只有几行）；带了 step 就只返回详情文件里那一节。' +
      '工作流正文末尾如果写了「详情放在 xxx.md 里」，说明它有树状详情：先照骨架判断该走哪一步，再按步骤号取那一节，不要一次读完。' +
      '读到一步时会连带返回「下一步」：那一步自己写的结果（可以有多条，各带成立条件），没写的就串到文件里的下一个步骤。' +
      '照它的条件选下一个；条件都不成立就回上一步把缺的补齐，不要硬往下跳。写着「闸门」的步骤必须等用户明确同意才能通过。' +
      '工作流设为「自动」时，上下文里只有名字与首句组成的菜单——判断这一轮确实属于其中一条之后，先调它读全文再照它执行。',
    parameters: toolSchema({
      name: { type: 'string', required: true, description: '工作流的名字（或 id）。' },
      step: {
        type: 'string',
        description: '只取这一步的详情，传步骤号，例如 "P1.b"。不传 = 只要骨架正文。',
      },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          kind: { type: 'string' },
          body: { type: 'string' },
          file: { type: 'string' },
          step: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          next: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { id: { type: 'string' }, when: { type: 'string' } },
              required: ['id'],
            },
          },
          gate: { type: 'string' },
          truncated: { type: 'boolean' },
        },
        required: ['name', 'body'],
      },
      render: (args, value) => {
        const lines = [`## ${value.name}` + (typeof value.step === 'string' && value.step !== '' ? ` · 步骤 ${value.step}` : ''), '', value.body]
        if (typeof value.step === 'string' && value.step !== '') {
          const next = Array.isArray(value.next) ? value.next : []
          const text =
            next.length === 0
              ? '无（这一步走完就结束）'
              : next
                  .map((edge) =>
                    STEP_END_IDS.has(edge.id)
                      ? '结束'
                      : edge.when === ''
                        ? edge.id
                        : `${edge.id}（${edge.when}）`,
                  )
                  .join(' | ')
          lines.push('', `下一步：${text}`)
          if (typeof value.gate === 'string' && value.gate !== '') {
            lines.push(`闸门：${value.gate === 'user' ? '这一步要等用户明确许可再往下' : value.gate}`)
          }
        }
        if (Array.isArray(value.steps) && value.steps.length > 0) lines.push('', `可用步骤：${value.steps.join(' / ')}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: async (args, exec) => {
      const wanted = typeof args?.name === 'string' ? args.name.trim() : ''
      if (wanted === '') throw new Error('要读哪一条工作流？传 name。')
      const step = typeof args?.step === 'string' ? args.step.trim() : ''
      for (const kind of ['workflows', 'goals']) {
        const item = modes[kind].find((entry) => entry.name === wanted || entry.id === wanted)
        if (item === undefined) continue
        const file = typeof item.file === 'string' ? item.file : ''
        if (step === '') {
          const raw = await readDetail(file)
          return {
            name: item.name,
            kind: kind === 'goals' ? 'goal' : 'workflow',
            body: item.body,
            file,
            steps: raw === '' ? [] : detailSteps(raw).map((entry) => entry.id),
            truncated: false,
          }
        }
        // Asked for one step: the whole point is not paying for the other steps.
        if (file === '') throw new Error(`「${item.name}」没有详情文件，只有这一份正文，别传 step。`)
        const raw = await readDetail(file)
        if (raw === '') throw new Error(`「${item.name}」的详情文件 ${file} 不存在或为空。`)
        const nodes = detailNodes(raw)
        // Match by step id first, then by title substring (what sliceSection did),
        // so "P1.b" and "版本号" both find `## P1.b 版本号`.
        let index = nodes.findIndex((node) => node.id === step)
        if (index < 0) index = nodes.findIndex((node) => node.title.includes(step))
        if (index < 0) {
          const known = nodes.map((node) => node.id).join(' / ')
          throw new Error(`详情里没有步骤「${step}」。可用：${known || '（没有识别到 `##` 标题）'}`)
        }
        const node = nodes[index]
        // 会话级进度：上一次读的步骤算「已完成」，这一次算「当前」。只覆盖一个
        // 落点，所以跳步、回边、临时换分支都不会和「计划」打架——它不存计划。
        const sid = sessionIdOf(exec?.agent)
        if (sid !== '') {
          const prev = stepStatus.get(sid)
          const keep = prev && prev.workflowId === item.id && Array.isArray(prev.done) ? prev.done.slice() : []
          if (
            prev &&
            prev.workflowId === item.id &&
            typeof prev.stepId === 'string' &&
            prev.stepId !== '' &&
            prev.stepId !== node.id &&
            keep.indexOf(prev.stepId) < 0
          ) {
            keep.push(prev.stepId)
          }
          stepStatus.set(sid, {
            workflowId: item.id,
            workflowName: item.name,
            stepId: node.id,
            title: node.title,
            done: keep.slice(-30),
            at: Date.now(),
          })
        }
        const truncated = node.body.length > MAX_READ_CHARS
        return {
          name: item.name,
          kind: kind === 'goals' ? 'goal' : 'workflow',
          body: truncated ? `${node.body.slice(0, MAX_READ_CHARS)}\n…（已截断，全文共 ${node.body.length} 字）` : node.body,
          file,
          step: node.id,
          steps: nodes.map((entry) => entry.id),
          next: outgoingSteps(nodes, index),
          gate: node.gate,
          truncated,
        }
      }
      throw new Error(`没有叫「${wanted}」的工作流或短期目标。`)
    },
  }

  // `ctx.tools.register` is the same seat `@nanmicoder/dsh-agent-teams` uses
  // (`lib/tools.js:572`). The earlier `ctx.inject(['tools'], (scope) =>
  // scope.get('tools'))` form registered nothing at runtime — the tool never
  // appeared in the Agent's catalog while the plugin fiber still reported
  // `active` — so the registry is now a declared hard dependency.
  // With the feature off the tool catalog is exactly 0.6.0's: a model that never
  // heard of 临时记忆 has no reason to write one.
  const toolDefinitions = tempEnabled
    ? [suggestTool, doneTool, readTool, workflowReadTool, tempTool, tempDoneTool]
    : [suggestTool, doneTool, readTool, workflowReadTool]
  for (const definition of toolDefinitions) {
    ctx.effect(() => ctx.tools.register(definition))
  }

  // Same seat and same guard as dsh-skill-pin: `agent/pre-step` also fires for
  // internal steps (compaction, titles, background agents), so an acceptance
  // waits for a step that actually carries a typed user message instead of being
  // silently consumed by one of those.
  //
  // The notice is also routed to the conversation that asked for the suggestion.
  // It used to sit in one global queue, so an acceptance left over from a chat
  // the user had already closed was handed to whatever session spoke next — the
  // model then "wrote the memory" in a chat that had never seen the suggestion.
  ctx.on('agent/pre-step', async (payload, next) => {
    let decision = await next()
    if (decision?.kind === 'reject') return decision
    return transact(async()=>{
    decision=pinSkills.consume(payload,decision)
    decision=await skills.consume(payload,decision)
    if (store.items.length === 0) return decision
    const messages = Array.isArray(payload?.messages) ? payload.messages : []
    if (!messages.some((message) => message?.source?.kind === 'user')) return decision
    const sessionId = sessionIdOf(payload?.agent)
    const now = Date.now()
    const claimable = (item) => {
      if(item.file===HOST_ENV_FILE && item.status==='accepted'){
        // An old host-env proposal predates profiles and therefore belongs to local.
        const target=item.targetDevice??'local'
        if(!target || target!==devices.selected(sessionId,payload.agent).id || (item.originSession && item.originSession!==sessionId))return false
      }
      // Items stored before `originSession` existed carry '' and stay global.
      if (item.originSession === undefined || item.originSession === '') return true
      if (sessionId === '' || item.originSession === sessionId) return true
      // Safety net: an acceptance whose origin session never returns must not
      // stay invisible forever.
      const stamp = Date.parse(item.decidedAt ?? '')
      return Number.isNaN(stamp) ? true : now - stamp > ACCEPTED_ORPHAN_MS
    }
    const accepted = store.items.filter((item) => item.status === 'accepted' && claimable(item))
    // A rejection keeps its own status (the panel keeps saying 已不采纳), so its
    // delivery is marked with `declinedDeliveredAt` instead of moving to
    // `delivered` — the card would otherwise claim a rejection was accepted.
    const declined = store.items.filter(
      (item) => item.status === 'declined' && item.declinedDeliveredAt === undefined && claimable(item),
    )
    if (accepted.length === 0 && declined.length === 0) return decision
    const stamp = new Date().toISOString()
    for (const item of accepted) {
      item.status = 'delivered'
      item.deliveredAt = stamp
    }
    for (const item of declined) item.declinedDeliveredAt = stamp
    await saveStore()
    const extra = []
    if (accepted.length > 0) extra.push(userMessage(acceptedText(accepted.map(i=>
      i.file===HOST_ENV_FILE&&i.targetDevice&&i.targetDevice!=='local'?{...i,file:'devices/'+i.targetDevice+'.md'}:i))))
    if (declined.length > 0) extra.push(userMessage(declinedText(declined)))
    return { ...decision, messages: [...decision.messages, ...extra] }
    })
  },true)

  // The section provider must be synchronous, so the files are read here and
  // the last good result is served; an unchanged result leaves the prompt
  // byte-identical, which keeps prompt caching intact.
  let tempText='', banks=new Map()
  const build=docs=>{
    const parts = []
    const indexed = []
    for (const spec of SECTIONS) {
      const doc=docs.get(spec.file)
      if(!doc)continue
      const tier = tierOf(spec.file)
      if (tier !== 'always') {
        // Not resident: the section still shows up, but only as a line in the
        // index. Its entries are deliberately absent from the render report —
        // the panel must not claim a non-resident entry was injected.
        const entries = spec.factsOnly ? hostFacts(doc) : flattenDoc(doc)
        if (entries.length > 0) indexed.push({ spec, tier, count: entries.length, sample: entries[0].text })
        continue
      }
      // 本机环境 keeps its details in `## <id>` groups. Only the preamble — the
      // one-line facts — is a memory; the groups are reference material that
      // `memory_read(..., section)` fetches on demand. The `id` is the section
      // name, so the note below tells the model how to ask for the detail.
      let blocks = docBlocks(doc)
      if (spec.factsOnly === true) {
        blocks = hostFacts(doc).map((entry, index) => ({
          kind: 'entry',
          text: entry.text,
          sep: entry.sep,
          entryIndex: index,
          group: '',
          keep: entry.keep === true,
        }))
        blocks.unshift({
          kind: 'heading',
          text:
            '（每条只有一句事实；详情不在上下文里，需要时用 ' +
            `memory_read(file: "${HOST_ENV_FILE}", section: "<条目开头的 id>") 取）`,
          sep: '',
        })
      }
      if (blocks.some((block) => block.kind === 'entry')) parts.push({ file: spec.file, title: spec.title, blocks })
    }

    const report=render(parts,maxChars,dir)
    const reminder=automatic?'\n\n## 记忆采集提醒\n用户已开启默认通过。仅在获得授权后使用 memory_suggest，工具会直接追加。':AUTO_CAPTURE_NOTICE
    return {docs,report,text:report.text+(autoCapture?reminder:''),index:indexSection(indexed)}
  }
  const bank=id=>banks.get(id)??banks.get('')??build(new Map())
  const assembly=context=>{
    const agent=context?.agent??context?.scope
    return bank(devices.selected(sessionIdOf(agent),agent).id)
  }
  const serialReload=serial()
  const reload=()=>serialReload(async()=>{
    switchState=await readSwitch()
    autoCapture=switchState===null?configAutoCapture:switchState
    const shared=new Map()
    for(const spec of SECTIONS)if(spec.file!==HOST_ENV_FILE)
      shared.set(spec.file,parseDoc(await readFile(join(dir,spec.file),'utf8').catch(()=>'')))
    const next=new Map([['',build(shared)]])
    for(const id of devices.ids()){
      try{
        const docs=new Map(shared)
        docs.set(HOST_ENV_FILE,parseDoc(await safeRead(await devices.pathFor(id))))
        next.set(id,build(docs))
      }catch{ /* Do not serve a previous device if a file disappears. */ }
    }
    banks=next
    tempText=tempEnabled?renderTemp(tempStore.items,tempMaxChars,tempPath):''
  })
  const refresh=async()=>{try{await reload()}catch{ctx.logger?.warn?.('user-memory: reload failed')}}
  await refresh()

  ctx.effect(() => {
    const handle = setInterval(() => {
      void refresh()
    }, POLL_MS)
    handle.unref?.()
    return () => clearInterval(handle)
  })

  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: context => assembly(context).text,
    }),
  )

  // The index of non-resident files: a separate section with its own tiny budget
  // so a menu line never steals room from the rules people actually rely on.
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: INDEX_SECTION_NAME,
      order: INDEX_SECTION_ORDER,
      interpolate: false,
      text: context => assembly(context).index,
    }),
  )

  // A SECOND section rather than one more heading inside the first. Two reasons,
  // and neither is cosmetic: the long-term block's preamble says it is written by
  // the user (untrue for entries a model wrote), and its `maxChars` budget is the
  // user's own — working notes must not spend it.
  // `interpolate: false`, because this text is written BY a model or typed by the
  // user at runtime: nothing in it should ever be expanded as a template.
  if (tempEnabled) {
    ctx.effect(() =>
      ctx.systemPrompt.section({
        name: TEMP_SECTION_NAME,
        order: TEMP_SECTION_ORDER,
        interpolate: false,
        text: () => tempText,
      }),
    )
  }

  // ---- 工作流 / 短期目标：按会话注册 -------------------------------------------
  //
  // A GLOBAL section cannot express "this conversation only". Registering inside
  // `agent.ctx` gives each agent its own sections (Cordis: a section in a narrower
  // scope shadows a global one with the same name), and the text closure reads
  // the pick at assembly time — so a click in the panel or the chip reaches the
  // very next model step without a restart. Same install/dispose pattern as
  // `dsh-file-reference-local` (lib/index.js:339-372).
  const modeFibers = new Map()

  const installModes = (agent) => {
    if (agent === null || typeof agent !== 'object') return
    if (modeFibers.has(agent)) return
    try {
      const fiber = agent.ctx.inject(['systemPrompt'], (scope) => {
        scope.systemPrompt.section({
          name: WORKFLOW_SECTION_NAME,
          order: WORKFLOW_SECTION_ORDER,
          interpolate: false,
          text: () =>
            autoWorkflowText(sessionIdOf(agent)) ||
            renderMode('当前工作流', workflowFor(sessionIdOf(agent))),
        })
        scope.systemPrompt.section({
          name: GOAL_SECTION_NAME,
          order: GOAL_SECTION_ORDER,
          interpolate: false,
          text: () => renderGoal(goalFor(sessionIdOf(agent))),
        })
      })
      modeFibers.set(agent, fiber)
    } catch (error) {
      ctx.logger?.warn?.(`user-memory: could not install the per-session mode sections: ${String(error)}`)
    }
  }

  const dropModes = (agent) => {
    const fiber = modeFibers.get(agent)
    if (fiber === undefined) return
    modeFibers.delete(agent)
    try {
      Promise.resolve(fiber.dispose()).catch((error) =>
        ctx.logger?.warn?.(`user-memory: mode section cleanup failed: ${String(error)}`),
      )
    } catch (error) {
      ctx.logger?.warn?.(`user-memory: mode section cleanup failed: ${String(error)}`)
    }
  }

  try {
    for (const agent of ctx.agents?.list?.() ?? []) installModes(agent)
  } catch (error) {
    ctx.logger?.warn?.(`user-memory: could not enumerate agents: ${String(error)}`)
  }
  ctx.on('agent/created', ({ agent }) => {
    installModes(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    dropModes(agent)
    if(!agent.parent&&!agent.parentId)skills.forget(sessionIdOf(agent))
  })
  ctx.effect(() => () => {
    for (const fiber of modeFibers.values()) {
      try {
        void fiber.dispose?.()
      } catch (error) {
        /* shutting down */
      }
    }
    modeFibers.clear()
  })

  // The graphical panel's only backend. Both actions are read/write of files
  // this plugin already owns; the file name is checked against a fixed list.
  const processRequest = async (request) => {
    const payload = await readPayload(request)
    const action = typeof payload?.action === 'string' ? payload.action : ''

    const sid=typeof payload?.sessionId==='string'?payload.sessionId:''
    if(['deviceLoad','deviceCreate','deviceRename','deviceRestore','deviceArchive','deviceDefault','sessionDevice'].includes(action)){
      if(action==='deviceLoad')return Response.json(devices.describe(sid))
      const result=await devices.mutate(payload,sid)
      await refresh()
      return Response.json(result)
    }
    if(['skills','skillCatalog','skillHint','skillStar','skillRootAdd','skillRootRemove','skillToggle','skillOpen','skillSave'].includes(action)){
      try{return Response.json(await skills.route(payload,sid))}
      catch(e){return Response.json({ok:false,error:'读取技能列表失败：'+(e.code?'路径不可用或无权限':e.message)},{status:400})}
    }
    if(['skillPinList','skillPinSet','skillPinSetLabels'].includes(action)){
      const result=await pinSkills.route(payload)
      return Response.json(result.body,{status:result.status})
    }
    if(action==='setApproval'){
      if(!['auto','manual'].includes(payload.mode))throw Error('审批模式无效')
      await atomic(approvalFile,JSON.stringify({mode:payload.mode}))
      automatic=payload.mode==='auto'
      await refresh()
      return Response.json({ok:true,approval:payload.mode})
    }
    if(action==='undoAuto'){
      await undoProposal(payload.id)
      return Response.json({ok:true})
    }
    const device=devices.selected(sid)
    const current=()=>bank(device.id)
    const editing=typeof payload.editDevice==='string'&&payload.editDevice&&['load','saveDoc'].includes(action)?payload.editDevice:device.id
    if (action === 'load') {
      const files = []
      for (const file of EDITABLE_FILES) {
        const content=file===HOST_ENV_FILE&&!editing?'':await safeRead(await pathFor(file,editing))
        const doc=parseDoc(content)
        files.push({ file, content, doc, entries: entryCountFor(file, doc), tier: tierOf(file) })
      }
      return Response.json({
        ok: true,
        dir,
        files,
        tiers,
        editing,device:devices.describe(sid),approval:automatic?'auto':'manual',
        injection: panelReport(current().report),
        suggestFile: suggestPath,
        // `source` tells the panel WHY the switch reads the way it does, so a
        // profile that turned it on in the config is not displayed as "off".
        autoCapture: { on: autoCapture, source: switchState === null ? 'config' : 'panel' },
        // The working set rides along in the same round trip so the panel can
        // show its own tab (path, budget state, how many are still open).
        temp: { enabled: tempEnabled, path: tempPath, open: openTempCount() },
      })
    }

    // 记忆海的第五类点：把宿主当前可见的技能目录一并给面板。只读，不改任何
    // 文件，也不进上下文；宿主没有这个服务（或被裁掉的构建）时如实报错，
    // 面板照常画其余几类。
    // The exact text the model will read, byte for byte: this returns the same
    // string the system prompt is serving right now, not a reconstruction of it.
    // The panel shows it verbatim, so "why didn't it follow the rule" has a
    // visible answer instead of a guess.
    if (action === 'preview') {
      return Response.json({
        ok: true,
        text:current().text,
        index:current().index,
        device:devices.describe(sid),tier:tierOf(HOST_ENV_FILE),report:panelReport(current().report),
        workflow:autoWorkflowText(sid)||renderMode('当前工作流',workflowFor(sid)),
        goal:renderGoal(goalFor(sid)),
        temp: tempEnabled ? tempText : '',
        budget: maxChars,
        tempBudget: tempMaxChars,
        autoCapture,
        dropped: current().report.dropped,
        at: Date.now(),
      })
    }

    // Switch one file between 常驻 / 索引 / 手动. This changes what is injected,
    // so it goes through the same refresh path as a save.
    if (action === 'setTier') {
      const file = typeof payload.file === 'string' ? payload.file : ''
      const tier = typeof payload.tier === 'string' ? payload.tier : ''
      if (!EDITABLE_FILES.includes(file)) return Response.json({ ok: false, error: '不允许的记忆文件' }, { status: 400 })
      if (!TIERS.includes(tier)) return Response.json({ ok: false, error: `未知的层级：${tier}` }, { status: 400 })
      if (tier === 'always') delete tiers[file]
      else tiers[file] = tier
      await saveTiers()
      await refresh()
      return Response.json({ ok: true, file, tier, tiers, injection: panelReport(current().report) })
    }

    // Read the waiting area. The agent can only ever add to it; only the panel
    // can decide.
    if (action === 'suggestions') {
      return Response.json({ ok: true, items: store.items, pending: pendingCount(),approval:automatic?'auto':'manual' })
    }

    // The auto-capture switch. It writes exactly one word to one file this
    // plugin owns, then refreshes so the change reaches the NEXT model step
    // rather than waiting out the poll — the point of a switch is that flipping
    // it does something visible immediately.
    if (action === 'autoCapture') {
      const want = payload?.on
      if (typeof want !== 'boolean') {
        return Response.json({ ok: false, error: '开关状态必须是布尔值' }, { status: 400 })
      }
      try {
        await mkdir(home, { recursive: true })
        await writeFile(switchPath, want ? 'on\n' : 'off\n', 'utf8')
      } catch (error) {
        ctx.logger?.warn?.(`user-memory: switch write failed ${switchPath}: ${String(error)}`)
        return Response.json({ ok: false, error: '写入开关失败，请查看日志' }, { status: 500 })
      }
      // Publish the new state before reloading: the section provider is
      // synchronous and could be read mid-reload, so this keeps the switch and
      // the injected notice from ever disagreeing. `reload` is called directly
      // rather than through `refresh`, because a poll holding the single-flight
      // guard would make `refresh` skip and leave the old text in place.
      switchState = want
      autoCapture = want
      try {
        await reload()
      } catch (error) {
        ctx.logger?.warn?.(`user-memory: switch reload failed: ${String(error)}`)
      }
      return Response.json({ ok: true, autoCapture: { on: autoCapture, source: 'panel' } })
    }

    if (action === 'resolveSuggestion') {
      const id = typeof payload?.id === 'string' ? payload.id : String(payload?.id ?? '')
      const choice = payload?.decision
      if (choice !== 'accept' && choice !== 'decline' && choice !== 'dismiss' && choice !== 'revoke') {
        return Response.json({ ok: false, error: '决定必须是 accept、decline、dismiss 或 revoke' }, { status: 400 })
      }
      const item = store.items.find((entry) => entry.id === id)
      if (item === undefined) {
        return Response.json({ ok: false, error: '找不到这条建议' }, { status: 404 })
      }

      if(item.autoWrite)return Response.json({ok:false,error:'自动写入记录仅可用撤回操作'},{status:409})
      if(choice==='accept'&&item.file===HOST_ENV_FILE&&!devices.ids().includes(item.targetDevice??'local'))
        return Response.json({ok:false,error:'原提议没有可用设备。请在本机环境中选择档案并手动保存。'},{status:409})
      // 撤销：只对「已决定、但还没交到下一轮」那一小段窗口有效 —— 这正是误点
      // 与反悔的窗口。判定只依据当前 status，所以重复点击、以及和 pre-step
      // 送达撞车（先送达、后撤销）都不会把状态写坏：撞车时这里如实拒绝。
      if (choice === 'revoke') {
        if (item.status === 'pending') {
          return Response.json({ ok: false, error: '这条还在等用户决定，不需要撤销。' }, { status: 409 })
        }
        if (item.status === 'declined') {
          if (item.declinedDeliveredAt !== undefined) {
            return Response.json(
              {
                ok: false,
                error: '这条的「不采纳」已经交到下一轮了，无法撤销；要改就在对话里直接跟 AI 说。',
                status: 'declined',
              },
              { status: 409 },
            )
          }
          item.status = 'pending'
          delete item.decidedAt
          // A supplement written for the rejection is dropped with it: the item is
          // undecided again, and a stale note would ride along with whichever
          // decision the user makes next.
          delete item.userNote
          delete item.userNoteAt
          await saveStore()
          ctx.logger?.info?.(`user-memory: 建议 #${id} 撤销不采纳 → pending`)
          return Response.json({ ok: true, id, status: item.status, pending: pendingCount() })
        }
        if (item.status !== 'accepted') {
          const reason =
            item.status === 'delivered'
              ? '这条已经交到下一轮了（AI 已经收到），无法撤销；可以在对话里直接让 AI 别写。'
              : '这条已经处理完了，无法撤销。'
          return Response.json({ ok: false, error: reason, status: item.status }, { status: 409 })
        }
        item.status = 'pending'
        delete item.decidedAt
        delete item.deliveredAt
        await saveStore()
        ctx.logger?.info?.(`user-memory: 建议 #${id} 撤销采纳 → pending`)
        return Response.json({ ok: true, id, status: item.status, pending: pendingCount() })
      }

      // The user's own supplement travels with either decision: on 采纳 it is an
      // extra requirement, on 不采纳 it is "why not / do it this way instead".
      // Typing into the box writes nothing; only the click stores it.
      if ((choice === 'accept' || choice === 'decline') && typeof payload?.note === 'string') {
        item.userNote = payload.note.trim().slice(0, MAX_NOTE_CHARS)
        item.userNoteAt = new Date().toISOString()
      }

      item.status = choice === 'accept' ? 'accepted' : choice === 'decline' ? 'declined' : 'dismissed'
      item.decidedAt = new Date().toISOString()
      await saveStore()
      ctx.logger?.info?.(`user-memory: 建议 #${id} → ${item.status}`)
      return Response.json({
        ok: true,
        id,
        status: item.status,
        pending: pendingCount(),
        userNote: typeof item.userNote === 'string' ? item.userNote : '',
      })
    }

    // ---- 临时记忆：面板侧的读写 --------------------------------------------------
    //
    // The agent's path is the two tools above. These actions exist for the panel:
    // the user adds, corrects, finishes and deletes entries without going through
    // a conversation, and without hand-editing a JSON file mid-task.
    if (action === 'tempLoad') {
      return Response.json({
        ok: true,
        enabled: tempEnabled,
        path: tempPath,
        items: tempStore.items,
        open: openTempCount(),
      })
    }

    if (action === 'tempSave') {
      if (!tempEnabled) {
        return Response.json({ ok: false, error: '临时记忆未启用（配置里的 tempMemory）' }, { status: 400 })
      }
      const kind = typeof payload?.kind === 'string' ? payload.kind : ''
      if (!TEMP_KINDS.includes(kind)) {
        return Response.json({ ok: false, error: '不允许的条目类型' }, { status: 400 })
      }
      const title = typeof payload?.title === 'string' ? payload.title.trim() : ''
      const body = typeof payload?.body === 'string' ? payload.body : ''
      if (title === '') return Response.json({ ok: false, error: '标题不能为空' }, { status: 400 })
      if (body.trim() === '') {
        return Response.json({ ok: false, error: '正文不能为空' }, { status: 400 })
      }
      if (body.length > MAX_TEMP_BODY_CHARS) {
        return Response.json(
          { ok: false, error: `正文过长（上限 ${MAX_TEMP_BODY_CHARS} 字符）` },
          { status: 413 },
        )
      }
      const given = payload?.id === undefined || payload?.id === null ? '' : String(payload.id)
      if (given === '' && kind === 'stage') {
        return Response.json(
          { ok: false, error: '「阶段目标」不再新建：会话内的目标请用「短期目标」，跨会话交接请用 handoff' },
          { status: 400 },
        )
      }
      const now = new Date().toISOString()
      let targetId = given
      if (given === '') {
        targetId = String(tempStore.nextId++)
        tempStore.items.push({
          id: targetId,
          kind,
          title: title.slice(0, MAX_TEMP_TITLE_CHARS),
          body,
          status: 'open',
          createdAt: now,
          updatedAt: now,
        })
      } else {
        const item = tempStore.items.find((entry) => entry.id === given)
        if (item === undefined) {
          return Response.json({ ok: false, error: `找不到临时记忆 #${given}` }, { status: 404 })
        }
        item.kind = kind
        item.title = title.slice(0, MAX_TEMP_TITLE_CHARS)
        item.body = body
        item.updatedAt = now
      }
      pruneTemp()
      await saveTempStore()
      await refresh()
      return Response.json({ ok: true, id: targetId, items: tempStore.items, open: openTempCount() })
    }

    // 归档 is the action that removes an entry from the prompt; 删除 only touches
    // the disk. Keeping them separate is what lets "完成后及时清理" be undone.
    if (action === 'tempDone') {
      const id = typeof payload?.id === 'string' ? payload.id : String(payload?.id ?? '')
      const item = tempStore.items.find((entry) => entry.id === id)
      if (item === undefined) {
        return Response.json({ ok: false, error: `找不到临时记忆 #${id}` }, { status: 404 })
      }
      const done = payload?.done !== false
      item.status = done ? 'done' : 'open'
      item.updatedAt = new Date().toISOString()
      if (done) item.doneAt = item.updatedAt
      else delete item.doneAt
      await saveTempStore()
      await refresh()
      return Response.json({
        ok: true,
        id,
        status: item.status,
        items: tempStore.items,
        open: openTempCount(),
      })
    }

    if (action === 'tempDelete') {
      const id = typeof payload?.id === 'string' ? payload.id : String(payload?.id ?? '')
      const index = tempStore.items.findIndex((entry) => entry.id === id)
      if (index < 0) {
        return Response.json({ ok: false, error: `找不到临时记忆 #${id}` }, { status: 404 })
      }
      tempStore.items.splice(index, 1)
      await saveTempStore()
      await refresh()
      return Response.json({ ok: true, id, items: tempStore.items, open: openTempCount() })
    }

    if (action === 'tempCleanup') {
      const before = tempStore.items.length
      tempStore.items = tempStore.items.filter((item) => item.status !== 'done')
      const removed = before - tempStore.items.length
      await saveTempStore()
      await refresh()
      return Response.json({ ok: true, removed, items: tempStore.items, open: openTempCount() })
    }

    // ---- 工作流 / 短期目标：面板和会话芯片 ------------------------------------
    //
    // Definitions are authored here (one list each); the pick is written by the
    // chip and lives in the same file, keyed by session id. The host never
    // derives a pick from a conversation's content — only the user's click does.
    if (action === 'modesLoad') {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      return Response.json(modesPayload(sessionId))
    }

    if (action === 'modeSave') {
      const kind = payload?.kind === 'workflow' || payload?.kind === 'goal' ? payload.kind : ''
      if (kind === '') {
        return Response.json({ ok: false, error: '类型必须是 workflow 或 goal' }, { status: 400 })
      }
      const name = typeof payload?.name === 'string' ? payload.name.trim() : ''
      const body = typeof payload?.body === 'string' ? payload.body : ''
      if (name === '') return Response.json({ ok: false, error: '名称不能为空' }, { status: 400 })
      if (name.length > MAX_MODE_NAME) {
        return Response.json({ ok: false, error: `名称过长（上限 ${MAX_MODE_NAME} 字）` }, { status: 413 })
      }
      if (body.trim() === '') {
        return Response.json({ ok: false, error: '正文不能为空（空正文不会注入）' }, { status: 400 })
      }
      if (body.length > MAX_MODE_BODY) {
        return Response.json({ ok: false, error: `正文过长（上限 ${MAX_MODE_BODY} 字符）` }, { status: 413 })
      }
      // Optional tree details. `file` links the outline to one markdown file;
      // `detail` writes that file's whole text in the same save, so the panel
      // never needs a second round trip that could leave the two out of sync.
      const file = typeof payload?.file === 'string' ? payload.file.trim() : ''
      const detail = typeof payload?.detail === 'string' ? payload.detail : ''
      if (file !== '' && !WORKFLOW_DETAIL_FILE.test(file)) {
        return Response.json(
          { ok: false, error: '详情文件名只能用字母、数字、点、下划线或横线，并以 .md 结尾' },
          { status: 400 },
        )
      }
      if (file !== '' && kind !== 'workflow') {
        return Response.json({ ok: false, error: '只有工作流能带详情文件' }, { status: 400 })
      }
      if (detail.trim() !== '' && file === '') {
        return Response.json({ ok: false, error: '写了详情正文就必须给文件名' }, { status: 400 })
      }
      if (detail.length > MAX_DETAIL_CHARS) {
        return Response.json({ ok: false, error: `详情过长（上限 ${MAX_DETAIL_CHARS} 字符）` }, { status: 413 })
      }
      const list = modeList(kind)
      const given = typeof payload?.id === 'string' ? payload.id : ''
      const now = new Date().toISOString()
      let id = given
      if (given === '') {
        if (list.length >= MAX_MODES_PER_KIND) {
          return Response.json(
            { ok: false, error: `最多 ${MAX_MODES_PER_KIND} 个${kind === 'workflow' ? '工作流' : '短期目标'}` },
            { status: 400 },
          )
        }
        id = `${kind === 'workflow' ? 'w' : 'g'}-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
      } else if (!list.some((entry) => entry.id === given)) {
        return Response.json({ ok: false, error: '找不到这一条' }, { status: 404 })
      }
      // Details first: a half-written save that keeps the old reference is
      // harmless, while a reference to a missing file would silently lose steps.
      if (detail.trim() !== '' && file !== '') {
        try {
          await mkdir(join(dir, WORKFLOW_DETAIL_DIR), { recursive: true })
          await writeFile(join(dir, WORKFLOW_DETAIL_DIR, file), detail, 'utf8')
        } catch (error) {
          ctx.logger?.warn?.(`user-memory: workflow detail write failed ${file}: ${String(error)}`)
          return Response.json({ ok: false, error: '详情写入失败，请查看日志' }, { status: 500 })
        }
      }
      if (given === '') {
        const entry = { id, name, body, createdAt: now, updatedAt: now }
        if (file !== '') entry.file = file
        list.push(entry)
      } else {
        const item = list.find((entry) => entry.id === given)
        item.name = name
        item.body = body
        item.updatedAt = now
        if (file !== '') item.file = file
        else delete item.file
      }
      // Goal lifecycle: 完成 / 恢复. Only written when the caller asks for it,
      // so a plain edit of an open goal adds no field at all.
      if (kind === 'goal' && (payload?.status === 'done' || payload?.status === 'open')) {
        const item = list.find((entry) => entry.id === id)
        if (item !== undefined) {
          if (payload.status === 'done') {
            item.status = 'done'
            item.doneAt = now
          } else {
            delete item.status
            delete item.doneAt
          }
        }
      }
      try {
        await saveModes()
      } catch (error) {
        ctx.logger?.warn?.(`user-memory: modes write failed ${modesPath}: ${String(error)}`)
        return Response.json({ ok: false, error: '写入失败，请查看日志' }, { status: 500 })
      }
      return Response.json(Object.assign(modesPayload(''), { id }))
    }

    // The panel edits a workflow's tree details in place, so it needs that
    // file's text. Read-only; a workflow without a file simply answers empty.
    if (action === 'modeDetail') {
      const id = typeof payload?.id === 'string' ? payload.id : ''
      const item = modes.workflows.find((entry) => entry.id === id)
      if (item === undefined) {
        return Response.json({ ok: false, error: '找不到这条工作流' }, { status: 404 })
      }
      const file = typeof item.file === 'string' ? item.file : ''
      const text = await readDetail(file)
      return Response.json({ ok: true, id, file, text, exists: text !== '' })
    }

    // 「这个会话走到哪一步了」——workflow_read 每次读一节就更新一次。只读，
    // 不改 modes.json；换了工作流或没读过时返回 null，客户端据此不画 chip。
    if (action === 'workflowStatus') {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
      const status = sessionId === '' ? undefined : stepStatus.get(sessionId)
      const flow = sessionId === '' ? null : workflowFor(sessionId)
      if (status === undefined || flow === null || flow.id !== status.workflowId) {
        return Response.json({ ok: true, status: null })
      }
      return Response.json({ ok: true, status })
    }

    if (action === 'modeDelete') {
      const kind = payload?.kind === 'workflow' || payload?.kind === 'goal' ? payload.kind : ''
      if (kind === '') {
        return Response.json({ ok: false, error: '类型必须是 workflow 或 goal' }, { status: 400 })
      }
      const id = typeof payload?.id === 'string' ? payload.id : ''
      const list = modeList(kind)
      const index = list.findIndex((entry) => entry.id === id)
      if (index < 0) return Response.json({ ok: false, error: '找不到这一条' }, { status: 404 })
      list.splice(index, 1)
      if (kind === 'workflow' && modes.defaultWorkflow === id) modes.defaultWorkflow = ''
      // A deleted mode must not linger as a dangling session pick: those sessions
      // fall back to the default (workflow) or to nothing (goal).
      for (const [sessionId, pick] of Object.entries(modes.sessions)) {
        if (pick[kind] !== id) continue
        delete pick[kind]
        if (Object.keys(pick).length === 0) delete modes.sessions[sessionId]
      }
      try {
        await saveModes()
      } catch (error) {
        ctx.logger?.warn?.(`user-memory: modes write failed ${modesPath}: ${String(error)}`)
        return Response.json({ ok: false, error: '写入失败，请查看日志' }, { status: 500 })
      }
      return Response.json(modesPayload(''))
    }

    if (action === 'modeDefault') {
      const id = typeof payload?.id === 'string' ? payload.id : ''
      if (id !== '' && !modes.workflows.some((item) => item.id === id)) {
        return Response.json({ ok: false, error: '找不到这个工作流' }, { status: 404 })
      }
      modes.defaultWorkflow = id
      try {
        await saveModes()
      } catch (error) {
        ctx.logger?.warn?.(`user-memory: modes write failed ${modesPath}: ${String(error)}`)
        return Response.json({ ok: false, error: '写入失败，请查看日志' }, { status: 500 })
      }
      return Response.json(modesPayload(''))
    }

    if (action === 'sessionMode') {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
      if (sessionId === '') {
        return Response.json({ ok: false, error: '缺少会话 ID' }, { status: 400 })
      }
      const kind = payload?.kind === 'workflow' || payload?.kind === 'goal' ? payload.kind : ''
      if (kind === '') {
        return Response.json({ ok: false, error: '类型必须是 workflow 或 goal' }, { status: 400 })
      }
      const id = typeof payload?.id === 'string' ? payload.id : ''
      if (
        id !== '' &&
        id !== NONE_PICK &&
        !(kind === 'workflow' && id === AUTO_PICK) &&
        !modeList(kind).some((item) => item.id === id)
      ) {
        return Response.json({ ok: false, error: '找不到这一条' }, { status: 404 })
      }
      const pick = modes.sessions[sessionId] || {}
      if (id === '') delete pick[kind]
      else pick[kind] = id
      if (Object.keys(pick).length === 0) delete modes.sessions[sessionId]
      else modes.sessions[sessionId] = pick
      const keys = Object.keys(modes.sessions)
      while (keys.length > MAX_SESSION_PICKS) delete modes.sessions[keys.shift()]
      try {
        await saveModes()
      } catch (error) {
        ctx.logger?.warn?.(`user-memory: modes write failed ${modesPath}: ${String(error)}`)
        return Response.json({ ok: false, error: '写入失败，请查看日志' }, { status: 500 })
      }
      return Response.json(modesPayload(sessionId))
    }

    // Entry-level save: the panel edits one memory at a time and sends the whole
    // doc back. Serialising here (not in the client) keeps one grammar, the one
    // `parseDoc` already proved byte-exact against the files on disk.
    if (action === 'saveDoc') {
      const file = payload?.file
      if (typeof file !== 'string' || !EDITABLE_FILES.includes(file)) {
        return Response.json({ ok: false, error: '不允许的文件名' }, { status: 400 })
      }
      const doc = normalizeDoc(payload?.doc)
      if (doc === undefined) return Response.json({ ok: false, error: '内容格式不对' }, { status: 400 })
      let content = composeDoc(doc)
      if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
        return Response.json({ ok: false, error: '内容过大，已拒绝保存' }, { status: 413 })
      }
      try {
        await mkdir(dir, { recursive: true })
        if(file===HOST_ENV_FILE&&(!editing||payload.deviceId!==undefined&&payload.deviceId!==editing||payload.deviceId===undefined&&editing!=='local'||payload.editDevice&&typeof payload.expected!=='string'))
          return Response.json({ok:false,error:'设备已切换，请刷新后核对。'},{status:409})
        const path=await pathFor(file,editing)
        const prior=await safeRead(path,null)
        if(typeof payload.expected==='string'&&(prior??'')!==payload.expected)
          return Response.json({ok:false,error:'原文已变化，请保留草稿并刷新核对。'},{status:409})
        // Markdown parsing normalizes line endings. Preserve the original bytes on a no-op.
        if(prior!==null&&composeDoc(normalizeDoc(parseDoc(prior)))===content)content=prior
        else {
          if(prior?.includes('\r\n')&&!/(^|[^\r])\n/.test(prior))content=content.replace(/\r?\n/g,'\r\n')
          if(Buffer.byteLength(content)>MAX_CONTENT_BYTES)throw Error('文件过大')
          await atomic(path,content)
        }
      } catch (error) {
        ctx.logger?.warn?.(`user-memory: save failed for ${file}: ${String(error)}`)
        return Response.json({ ok: false, error: '写入失败，请查看日志' }, { status: 500 })
      }
      await refresh()
      return Response.json({
        ok: true,
        file,
        content,
        doc: parseDoc(content),
        entries: entryCountFor(file, parseDoc(content)),
        injection: describeInjection(file, content, current().report),
        report: panelReport(current().report),
      })
    }

    if (action === 'save') {
      const file = payload?.file
      const content = payload?.content
      if (typeof file !== 'string' || !EDITABLE_FILES.includes(file)) {
        return Response.json({ ok: false, error: '不允许的文件名' }, { status: 400 })
      }
      if (typeof content !== 'string') {
        return Response.json({ ok: false, error: '内容必须是文本' }, { status: 400 })
      }
      if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
        return Response.json({ ok: false, error: '内容过大，已拒绝保存' }, { status: 413 })
      }
      try {
        await mkdir(dir, { recursive: true })
        if(file===HOST_ENV_FILE&&(!device.id||payload.deviceId!==undefined&&payload.deviceId!==device.id||payload.deviceId===undefined&&device.id!=='local'))
          return Response.json({ok:false,error:'设备已切换，请刷新后核对。'},{status:409})
        const path=await pathFor(file,device.id)
        if(typeof payload.expected==='string'&&await safeRead(path)!==payload.expected)
          return Response.json({ok:false,error:'原文已变化，请保留草稿并刷新核对。'},{status:409})
        await atomic(path,content)
      } catch (error) {
        ctx.logger?.warn?.(`user-memory: save failed for ${file}: ${String(error)}`)
        return Response.json({ ok: false, error: '写入失败，请查看日志' }, { status: 500 })
      }
      // Make the change visible to the very next model step instead of waiting
      // out the poll interval.
      await refresh()
      return Response.json({ ok: true, file, injection: describeInjection(file, content, current().report) })
    }

    return Response.json({ ok: false, error: '未知操作' }, { status: 400 })
  }

  const handle=request=>transact(async()=>{
    try{return await processRequest(request)}
    catch(e){return Response.json({ok:false,error:e.code?'文件不可用或没有权限':String(e.message||'操作失败')},{status:400})}
  })
  ctx.inject(['connection'], (scope) => {
    const connection = scope.get('connection')
    const register =
      typeof connection?.fetch?.register === 'function'
        ? connection.fetch.register.bind(connection.fetch)
        : undefined
    if (register === undefined) {
      ctx.logger?.warn?.('user-memory: connection.fetch.register 不可用，图形面板将无法读写记忆。')
      return
    }
    scope.effect(() =>
      register({
        path: ROUTE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: handle,
      }),
    )
    ctx.logger?.info?.(`user-memory: 图形面板接口已注册 ${ROUTE_PATH}`)
  })

  // Spelled out, not summarised: a profile patch replaces `config` wholesale
  // (Loader never deep-merges), so a patch that restates one key silently drops
  // the rest back to these defaults. Printing the resolved values is the only way
  // to notice that from the outside.
  ctx.logger?.info?.(
    `user-memory: watching ${dir} ` +
      `(budget ${maxChars} chars, autoCapture ${configAutoCapture ? 'on' : 'off'}` +
      `, tempMemory ${tempEnabled ? `on (${tempMaxChars} chars)` : 'off'})`,
  )
}
