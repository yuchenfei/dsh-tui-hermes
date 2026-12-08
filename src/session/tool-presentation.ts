import { homedir } from 'node:os'
import { isAbsolute, relative } from 'node:path'
import type {
  TodoPanelItem,
  ToolCallPresentation,
  ToolFileDiff,
  ToolPresentationMeta,
  ToolResultPresentation,
} from '../contracts/dsh-tui.js'

type Rec = Record<string, unknown>

const READ_META: ToolPresentationMeta = { displayKey: 'tool-name-read', category: 'other' }
const WRITE_META: ToolPresentationMeta = { displayKey: 'tool-name-write', category: 'mutate' }
const EDIT_META: ToolPresentationMeta = { displayKey: 'tool-name-edit', category: 'mutate' }
const EXEC_META: ToolPresentationMeta = { displayKey: 'tool-name-bash', category: 'exec' }
const CODE_EXEC_META: ToolPresentationMeta = { category: 'exec' }
const GLOB_META: ToolPresentationMeta = { displayKey: 'tool-name-glob', category: 'other' }
const GREP_META: ToolPresentationMeta = { displayKey: 'tool-name-grep', category: 'other' }
const WEB_SEARCH_META: ToolPresentationMeta = { displayKey: 'tool-name-web_search', category: 'other' }
const WEB_FETCH_META: ToolPresentationMeta = { displayKey: 'tool-name-webfetch', category: 'other' }
const SKILL_META: ToolPresentationMeta = { displayKey: 'tool-name-skill', category: 'other' }
const MUTATE_META: ToolPresentationMeta = { category: 'mutate' }
const OTHER_META: ToolPresentationMeta = { category: 'other' }

export function displayPath(path: string, cwd: string, home?: string): string {
  if (!isAbsolute(path)) return path
  if (cwd !== '') {
    const rel = relative(cwd, path)
    if (rel === '') return '.'
    if (!rel.startsWith('..') && !isAbsolute(rel)) return rel
  }
  const effectiveHome = home ?? homedir()
  if (effectiveHome !== '') {
    const relHome = relative(effectiveHome, path)
    if (relHome === '') return '~'
    if (!relHome.startsWith('..') && !isAbsolute(relHome)) {
      return `~/${relHome.replace(/\\/gu, '/')}`
    }
  }
  return path
}

export function asRecord(value: unknown): Rec | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Rec
  }
  return undefined
}

export function parseJsonObject(value: unknown): Rec | undefined {
  const direct = asRecord(value)
  if (direct !== undefined) return direct
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  try {
    return asRecord(JSON.parse(trimmed))
  } catch {
    return undefined
  }
}

export function parseToolResult(name: string, value: unknown): Rec | undefined {
  const parsed = parseJsonObject(value)
  if (parsed !== undefined || typeof value !== 'string') return parsed
  const text = value.trim()
  const opening = `<untrusted_tool_result source="${name}">\n`
  const closing = '\n</untrusted_tool_result>'
  if (!text.startsWith(opening) || !text.endsWith(closing)) return undefined
  // Hermes puts a trust-boundary notice before the JSON. Unwrap only for display;
  // the stored result and the model's untrusted-data boundary remain intact.
  const bodyStart = text.indexOf('\n\n', opening.length)
  return bodyStart === -1 ? undefined : parseJsonObject(text.slice(bodyStart + 2, -closing.length))
}

function todoItems(parsed: Rec | undefined): readonly TodoPanelItem[] | undefined {
  if (!Array.isArray(parsed?.todos)) return undefined
  const items: TodoPanelItem[] = []
  for (const raw of parsed.todos) {
    const todo = asRecord(raw)
    const content = nonEmptyStr(todo?.content)
    const status = todo?.status
    if (content !== undefined && (status === 'pending' || status === 'in_progress' || status === 'completed')) {
      items.push({ content, status })
    }
  }
  return items
}

export function extractHermesTodoItems(raw: unknown): readonly TodoPanelItem[] | undefined {
  return todoItems(parseToolResult('todo_list', raw))
}

export function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function finiteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function capitalize(name: string): string {
  return name.length === 0 ? name : `${name[0]!.toUpperCase()}${name.slice(1)}`
}

function withVerb(verb: string, detail: string | undefined): string | undefined {
  return detail === undefined ? undefined : `${verb} ${detail}`
}

function mcpTitle(name: string): string | undefined {
  const match = /^mcp__(.+?)__(.+)$/u.exec(name)
  return match === null ? undefined : `${match[1]} › ${match[2]}`
}

function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim()
    if (trimmed !== '') {
      const stripped = trimmed.startsWith('#') ? trimmed.replace(/^#+\s*/u, '').trim() : trimmed
      return stripped || trimmed
    }
  }
  return undefined
}

function formatReadTitle(path: string, args: Rec | undefined, cwd: string): string {
  const shown = displayPath(path, cwd)
  const offset = finiteNum(args?.offset)
  const limit = finiteNum(args?.limit)
  if (offset !== undefined && limit !== undefined && offset >= 1 && limit >= 1) {
    return `Read ${shown} (${offset} - ${offset + limit - 1})`
  }
  if (offset !== undefined && offset > 1) {
    return `Read ${shown}:${offset}`
  }
  return `Read ${shown}`
}

function formatSearchTitle(args: Rec | undefined, cwd: string, context?: string | null): string | undefined {
  const verb = args?.target === 'files' ? 'Glob' : 'Grep'
  const pattern = nonEmptyStr(args?.pattern)
  const where = nonEmptyStr(args?.path)
  const shownWhere = where === undefined ? undefined : displayPath(where, cwd)
  if (shownWhere !== undefined && pattern !== undefined) {
    return `${verb} ${shownWhere} (${pattern})`
  }
  if (shownWhere !== undefined) {
    return `${verb} ${shownWhere}`
  }
  if (pattern !== undefined) {
    return `${verb}(${pattern})`
  }
  return withVerb(verb, nonEmptyStr(context))
}

function searchMetaFor(args: Rec | undefined): ToolPresentationMeta {
  return args?.target === 'files' ? GLOB_META : GREP_META
}

function parseDensifiedMatches(
  text: string,
  cwd: string,
): Array<{ readonly path: string; readonly matches: Array<{ readonly lineNumber: number; readonly line: string }> }> {
  const files: Array<{ path: string; matches: Array<{ lineNumber: number; line: string }> }> = []
  let current: { path: string; matches: Array<{ lineNumber: number; line: string }> } | undefined
  for (const raw of text.split('\n')) {
    if (raw === '') continue
    const matchLine = /^ {2}(\d+): ?(.*)$/u.exec(raw)
    if (matchLine !== null && current !== undefined) {
      current.matches.push({ lineNumber: Number(matchLine[1]), line: matchLine[2] ?? '' })
      continue
    }
    current = { path: displayPath(raw, cwd), matches: [] }
    files.push(current)
  }
  return files.filter(file => file.matches.length > 0)
}

function groupMatchItems(
  items: readonly unknown[],
  cwd: string,
): Array<{ readonly path: string; readonly matches: Array<{ readonly lineNumber: number; readonly line: string }> }> {
  const byPath = new Map<string, Array<{ lineNumber: number; line: string }>>()
  for (const raw of items) {
    const rec = asRecord(raw)
    const rawPath = nonEmptyStr(rec?.path)
    const lineNumber = finiteNum(rec?.line) ?? finiteNum(rec?.line_number)
    const line = str(rec?.content) ?? str(rec?.text) ?? ''
    if (rawPath === undefined || lineNumber === undefined) continue
    const shown = displayPath(rawPath, cwd)
    const list = byPath.get(shown) ?? []
    list.push({ lineNumber, line: line.trimEnd() })
    byPath.set(shown, list)
  }
  return [...byPath].map(([path, matches]) => ({ path, matches }))
}

function formatSearchMatchesText(
  files: ReadonlyArray<{ readonly path: string; readonly matches: ReadonlyArray<{ readonly lineNumber: number; readonly line: string }> }>,
): string {
  const lines: string[] = []
  for (const file of files) {
    lines.push(file.path)
    for (const m of file.matches) {
      lines.push(`  ${m.lineNumber}: ${m.line}`)
    }
  }
  return lines.join('\n')
}

function formatWebSearchResults(parsed: Rec): string | undefined {
  const data = asRecord(parsed.data)
  const web = Array.isArray(data?.web) ? data.web : Array.isArray(parsed.results) ? parsed.results : undefined
  if (web === undefined) return undefined
  if (web.length === 0) return 'No results.'
  const blocks: string[] = []
  for (const item of web) {
    const rec = asRecord(item)
    if (rec === undefined) continue
    const title = nonEmptyStr(rec.title)
    const url = nonEmptyStr(rec.url)
    const desc = nonEmptyStr(rec.description) ?? nonEmptyStr(rec.snippet)
    const lines: string[] = []
    if (title !== undefined) lines.push(title)
    if (url !== undefined) lines.push(url)
    if (desc !== undefined) lines.push(desc)
    if (lines.length > 0) blocks.push(lines.join('\n'))
  }
  return blocks.length > 0 ? blocks.join('\n\n') : undefined
}

function formatWebExtractResults(parsed: Rec): { text: string; allFailed: boolean } | undefined {
  const data = asRecord(parsed.data)
  const results = Array.isArray(parsed.results)
    ? parsed.results
    : Array.isArray(data?.results)
      ? data.results
      : undefined
  if (results === undefined || results.length === 0) return undefined
  const sections: string[] = []
  let allFailed = true
  for (const item of results) {
    const rec = asRecord(item)
    if (rec === undefined) continue
    const title = nonEmptyStr(rec.title)
    const url = nonEmptyStr(rec.url)
    const content = nonEmptyStr(rec.content)
    const error = nonEmptyStr(rec.error)
    const header = title !== undefined && url !== undefined
      ? `${title} (${url})`
      : (title ?? url)
    const body = error !== undefined ? `Error: ${error}` : content
    if (error === undefined) allFailed = false
    if (header !== undefined && body !== undefined) {
      sections.push(`${header}\n${body}`)
    } else if (body !== undefined) {
      sections.push(body)
    } else if (header !== undefined) {
      sections.push(header)
    }
  }
  return sections.length > 0 ? { text: sections.join('\n\n'), allFailed } : undefined
}

function formatSkillsList(parsed: Rec): string | undefined {
  const skills = Array.isArray(parsed.skills) ? parsed.skills : undefined
  if (skills === undefined) return undefined
  if (skills.length === 0) return 'No skills.'
  const lines: string[] = []
  for (const item of skills) {
    if (typeof item === 'string') {
      lines.push(item)
      continue
    }
    const rec = asRecord(item)
    const name = nonEmptyStr(rec?.name)
    if (name === undefined) continue
    const desc = nonEmptyStr(rec?.description)
    lines.push(desc === undefined ? name : `${name} — ${desc}`)
  }
  return lines.length > 0 ? lines.join('\n') : undefined
}

function firstString(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined
  for (const item of value) {
    if (typeof item === 'string' && item.trim() !== '') return item
  }
  return undefined
}

function operationCount(count: number): string {
  return `${count} ${count === 1 ? 'operation' : 'operations'}`
}

function skillOperationDetail(operation: Rec | undefined): string | undefined {
  const action = nonEmptyStr(operation?.action)
  const name = nonEmptyStr(operation?.name) ?? nonEmptyStr(operation?.category)
  const file = nonEmptyStr(operation?.file_path)
  const detail = [action, name].filter(Boolean).join(' ')
  return detail === '' ? file : file === undefined ? detail : `${detail} (${file})`
}

export interface PresentCallOptions {
  readonly cwd?: string | undefined
  readonly context?: string | null | undefined
}

/**
 * Translate a Hermes tool call into `dsh-TUI`'s backend-neutral card view.
 * Returns `undefined` when the tool has no structured representation so the
 * host falls back to the raw card.
 */
export function presentHermesToolCall(
  name: string,
  rawArgs: unknown,
  options: PresentCallOptions = {},
): ToolCallPresentation | undefined {
  const cwd = options.cwd ?? ''
  const context = nonEmptyStr(options.context)
  const args = parseJsonObject(rawArgs)

  switch (name) {
    case 'todo_list':
      return { card: 'todo' }
    case 'delegate_task': {
      const action = nonEmptyStr(args?.action) ?? 'spawn'
      if (action === 'spawn') return { card: 'subagent' }
      const title = `Subagent ${action}`
      return { card: 'generic', title: withVerb(title, nonEmptyStr(args?.subagent_id)) ?? title, ...OTHER_META }
    }
    case 'read_file': {
      const path = nonEmptyStr(args?.path)
      if (path === undefined) return context === undefined ? undefined : { card: 'generic', title: `Read ${context}`, ...READ_META }
      return { card: 'generic', title: formatReadTitle(path, args, cwd), ...READ_META }
    }
    case 'write_file': {
      const path = nonEmptyStr(args?.path)
      if (path === undefined) return context === undefined ? undefined : { card: 'generic', title: `Write ${context}`, ...WRITE_META }
      const content = str(args?.content)
      if (content !== undefined) {
        return {
          card: 'diff',
          title: `Write ${displayPath(path, cwd)}`,
          diffs: [{ path, oldText: null, newText: content }],
          ...WRITE_META,
        }
      }
      return { card: 'generic', title: `Write ${displayPath(path, cwd)}`, ...WRITE_META }
    }
    case 'patch': {
      const path = nonEmptyStr(args?.path)
      const oldText = str(args?.old_string)
      const newText = str(args?.new_string)
      if (path !== undefined && oldText !== undefined && newText !== undefined) {
        return {
          card: 'diff',
          title: `Edit ${displayPath(path, cwd)}`,
          diffs: [{ path, oldText, newText }],
          ...EDIT_META,
        }
      }
      if (path !== undefined) {
        return { card: 'generic', title: `Edit ${displayPath(path, cwd)}`, ...EDIT_META }
      }
      const v4a = nonEmptyStr(args?.patch)
      if (v4a !== undefined) {
        return { card: 'generic', title: context === undefined ? 'Edit' : `Edit ${context}`, ...EDIT_META }
      }
      return context === undefined ? undefined : { card: 'generic', title: `Edit ${context}`, ...EDIT_META }
    }
    case 'terminal': {
      const command = nonEmptyStr(args?.command)
      if (command === undefined) return context === undefined ? undefined : { card: 'terminal', title: context, ...EXEC_META }
      const workdir = nonEmptyStr(args?.workdir)
      const effectiveCwd = workdir ?? (cwd !== '' ? cwd : undefined)
      return {
        card: 'terminal',
        title: command,
        ...(effectiveCwd === undefined ? {} : { cwd: effectiveCwd }),
        ...EXEC_META,
      }
    }
    case 'execute_code': {
      const title = firstNonEmptyLine(nonEmptyStr(args?.code)) ?? context
      if (title === undefined) return undefined
      return { card: 'terminal', title, ...CODE_EXEC_META }
    }
    case 'search_files': {
      const title = formatSearchTitle(args, cwd, context)
      if (title === undefined) return undefined
      return { card: 'generic', title, ...searchMetaFor(args) }
    }
    case 'web_search': {
      const query = nonEmptyStr(args?.query) ?? context
      return query === undefined ? undefined : { card: 'generic', title: `WebSearch ${query}`, ...WEB_SEARCH_META }
    }
    case 'web_extract': {
      const urls = Array.isArray(args?.urls)
        ? args.urls.filter((u): u is string => typeof u === 'string' && u.trim() !== '')
        : []
      const target = urls.length === 1
        ? urls[0]!
        : urls.length > 1
          ? `${urls[0]} (+${urls.length - 1})`
          : context
      return target === undefined ? undefined : { card: 'generic', title: `WebFetch ${target}`, ...WEB_FETCH_META }
    }
    case 'skill_view':
    case 'skills_list': {
      const skillName = nonEmptyStr(args?.name)
      const filePath = nonEmptyStr(args?.file_path)
      const category = nonEmptyStr(args?.category)
      const detail = skillName !== undefined
        ? (filePath === undefined ? skillName : `${filePath} · ${skillName}`)
        : (category ?? context)
      return detail === undefined ? undefined : { card: 'generic', title: `Skill ${detail}`, ...SKILL_META }
    }
    case 'skill_manage': {
      const operations = Array.isArray(args?.operations) ? args.operations : undefined
      const detail = operations === undefined ? skillOperationDetail(args)
        : operations.length === 1 ? skillOperationDetail(asRecord(operations[0])) : undefined
      const title = operations !== undefined && operations.length > 1
        ? `Skill · ${operationCount(operations.length)}`
        : withVerb('Skill', detail ?? context) ?? 'Skill management'
      return { card: 'generic', title, ...SKILL_META }
    }
    case 'memory': {
      const target = withVerb('Memory', nonEmptyStr(args?.target) ?? context) ?? 'Memory'
      const operations = Array.isArray(args?.operations) ? args.operations : undefined
      const detail = operations === undefined ? nonEmptyStr(args?.action)
        : operations.length === 1 ? nonEmptyStr(asRecord(operations[0])?.action) : operationCount(operations.length)
      return { card: 'generic', title: detail === undefined ? target : `${target} · ${detail}`, ...MUTATE_META }
    }
    default: {
      const mcp = mcpTitle(name)
      if (mcp !== undefined) {
        return { card: 'generic', title: `MCP ${context === undefined ? mcp : `${mcp} · ${context}`}`, ...OTHER_META }
      }
      if (context !== undefined) {
        return { card: 'generic', title: `${capitalize(name)} ${context}`, ...OTHER_META }
      }
      return undefined
    }
  }
}

export interface PresentResultOptions {
  readonly cwd?: string | undefined
  readonly isError?: boolean | undefined
  readonly error?: string | null | undefined
  readonly summary?: string | null | undefined
  readonly resultText?: string | null | undefined
  readonly inlineDiff?: string | null | undefined
}

export interface PresentedToolResult {
  readonly text: string
  readonly isError: boolean
  readonly errorText?: string
  readonly presentation?: ToolResultPresentation
}

function fallbackRawText(
  rawResult: unknown,
  options: PresentResultOptions,
): string {
  if (typeof options.resultText === 'string') return options.resultText
  if (typeof options.summary === 'string') return options.summary
  if (typeof rawResult === 'string') return rawResult
  if (rawResult == null) return ''
  return JSON.stringify(rawResult) ?? ''
}

function skillLintLines(result: Rec): string[] {
  const warnings = Array.isArray(result.lint_warnings) ? result.lint_warnings : []
  const lines: string[] = []
  for (const warning of warnings) {
    const finding = asRecord(warning)
    const message = nonEmptyStr(warning) ?? nonEmptyStr(finding?.message)
    if (message === undefined) continue
    const rule = nonEmptyStr(finding?.rule)
    lines.push(rule === undefined ? `Warning: ${message}` : `Warning (${rule}): ${message}`)
  }
  const hint = nonEmptyStr(result.lint_hint)
  if (hint !== undefined) lines.push(hint)
  return lines
}

function formatSkillManageResult(result: Rec, cwd: string): string {
  if (Array.isArray(result.results)) {
    const count = finiteNum(result.operations_applied) ?? result.results.length
    const lines = [`Applied ${operationCount(count)}.`]
    for (const item of result.results) {
      const operation = asRecord(item)
      if (operation === undefined) continue
      const detail = skillOperationDetail(operation)
      if (detail !== undefined) lines.push(`- ${detail}`)
      lines.push(...skillLintLines(operation))
    }
    return lines.join('\n')
  }
  const path = nonEmptyStr(result.path)
  return [nonEmptyStr(result.message) ?? 'Skill updated.', path === undefined ? undefined : displayPath(path, cwd),
    ...skillLintLines(result)].filter(Boolean).join('\n')
}

function durationText(value: unknown): string | undefined {
  const seconds = finiteNum(value)
  return seconds === undefined ? undefined : `${seconds}s`
}

function formatDelegateControlResult(action: string, result: Rec, args: Rec | undefined): string {
  const note = nonEmptyStr(result.note)
  const lines: Array<string | undefined> = []
  switch (action) {
    case 'list': {
      const agents = Array.isArray(result.subagents) ? result.subagents : []
      const count = finiteNum(result.count) ?? agents.length
      lines.push(count === 0 ? 'No subagents.' : `${count} ${count === 1 ? 'subagent' : 'subagents'}`)
      for (const item of agents) {
        const agent = asRecord(item)
        const id = nonEmptyStr(agent?.subagent_id)
        if (id === undefined) continue
        const details = [id, nonEmptyStr(agent?.status), nonEmptyStr(agent?.model),
          durationText(agent?.running_seconds), nonEmptyStr(agent?.goal)]
        lines.push(`- ${details.filter(Boolean).join(' · ')}`)
      }
      break
    }
    case 'steer':
    case 'stop': {
      const id = nonEmptyStr(result.subagent_id) ?? nonEmptyStr(args?.subagent_id)
      lines.push([`Subagent ${action}`, id, nonEmptyStr(result.status)].filter(Boolean).join(' · '))
      break
    }
    case 'continue': {
      if (result.mode === 'background' || result.status === 'dispatched') {
        const goals = Array.isArray(result.goals) ? result.goals : []
        const ids = Array.isArray(result.subagent_ids) ? result.subagent_ids : []
        const count = finiteNum(result.count) ?? Math.max(goals.length, ids.length)
        const title = `Dispatched ${count} background ${count === 1 ? 'task' : 'tasks'}`
        lines.push([title, nonEmptyStr(result.delegation_id)].filter(Boolean).join(' · '))
        for (let index = 0; index < Math.max(goals.length, ids.length); index += 1) {
          const detail = [nonEmptyStr(ids[index]), nonEmptyStr(goals[index])].filter(Boolean).join(' · ')
          if (detail !== '') lines.push(`- ${detail}`)
        }
      } else if (Array.isArray(result.results)) {
        const duration = durationText(result.total_duration_seconds)
        lines.push(duration === undefined ? 'Subagent continue' : `Subagent continue · ${duration} total`)
        result.results.forEach((item: unknown, index: number) => {
          const task = asRecord(item)
          if (task === undefined) return
          const number = (finiteNum(task.task_index) ?? index) + 1
          const details = [nonEmptyStr(task.subagent_id), nonEmptyStr(task.status), durationText(task.duration_seconds)]
          lines.push([`Task ${number}`, ...details].filter(Boolean).join(' · '),
            nonEmptyStr(task.summary), withVerb('Error:', nonEmptyStr(task.error)))
        })
      } else {
        lines.push('Subagent continue')
      }
      break
    }
    default:
      lines.push(`Subagent ${action}`)
  }
  return [...lines, note].filter(Boolean).join('\n')
}

/**
 * Translate a Hermes tool result (object or JSON string) into clean display
 * text and a `dsh-TUI` `ToolResultPresentation` card view.
 */
export function presentHermesToolResult(
  name: string,
  rawArgs: unknown,
  rawResult: unknown,
  options: PresentResultOptions = {},
): PresentedToolResult {
  const cwd = options.cwd ?? ''
  const args = parseJsonObject(rawArgs)
  const parsed = parseToolResult(name, rawResult) ?? parseToolResult(name, options.resultText)
  const gatewayError = nonEmptyStr(options.error)
  const isError = options.isError === true || gatewayError !== undefined
  const delegationAction = name === 'delegate_task' ? nonEmptyStr(args?.action) ?? 'spawn' : undefined

  if (name === 'skill_manage' || name === 'memory' || (delegationAction !== undefined && delegationAction !== 'spawn')) {
    const label = name === 'skill_manage' ? 'Skill management' : name === 'memory' ? 'Memory' : 'Subagent control'
    const error = gatewayError ?? nonEmptyStr(parsed?.error)
    const usage = name === 'memory' ? withVerb('Usage:', nonEmptyStr(parsed?.usage)) : undefined
    if (isError || error !== undefined || parsed?.success === false) {
      const text = [error ?? `${label} failed.`, usage].filter(Boolean).join('\n')
      return { text, isError: true, errorText: text }
    }

    let text = `${label} returned no result details.`
    const meta = name === 'skill_manage' ? SKILL_META : name === 'memory' ? MUTATE_META : OTHER_META
    if (parsed !== undefined) {
      if (delegationAction !== undefined) {
        text = formatDelegateControlResult(delegationAction, parsed, args)
      } else if (parsed.staged === true) {
        text = ['Awaiting approval', nonEmptyStr(parsed.gist), nonEmptyStr(parsed.message)].filter(Boolean).join('\n')
      } else if (parsed.success === true) {
        text = name === 'skill_manage' ? formatSkillManageResult(parsed, cwd)
          : [nonEmptyStr(parsed.message) ?? 'Memory updated.', usage, nonEmptyStr(parsed.note)].filter(Boolean).join('\n')
      }
    }
    return { text, isError: false, presentation: { card: 'generic', content: [{ type: 'text', text }], ...meta } }
  }

  if (name === 'todo_list') {
    const error = gatewayError ?? nonEmptyStr(parsed?.error)
    if (isError || error !== undefined) {
      const text = error ?? 'Todo tool failed.'
      return { text, isError: true, errorText: text }
    }
    const items = todoItems(parsed) ?? extractHermesTodoItems(options.resultText)
    if (items === undefined) return { text: 'No todo snapshot returned.', isError: false }
    const text = items.length === 0 ? 'No todos.' : items.map(item => `- ${item.status.replace('_', ' ')} · ${item.content}`).join('\n')
    return { text, isError: false }
  }

  // dsh-TUI renders isError results as error text only. A structured execution
  // result reports failure via the terminal card's exit code instead.
  if ((name === 'terminal' || name === 'execute_code') && parsed !== undefined) {
    const shell = name === 'terminal'
    const output = str(parsed.output) ?? ''
    const err = nonEmptyStr(parsed.error)
    if (shell && parsed.status === 'pending_approval') {
      const reason = nonEmptyStr(parsed.description)
      const text = nonEmptyStr(parsed.user_summary) ?? (reason ? `Awaiting approval: ${reason}` : 'Awaiting approval')
      return { text, isError: true, errorText: text }
    }
    // Hermes also supplies exit codes for pre-execution refusals and runner failures.
    if (shell && (parsed.status === 'blocked' || parsed.status === 'disabled' || parsed.status === 'degraded'
      || parsed.status === 'error' || (err !== undefined && (parsed.exit_code === -1 || parsed.exit_code == null)))) {
      const text = nonEmptyStr(parsed.user_summary) ?? err ?? gatewayError ?? 'Terminal execution failed'
      return { text, isError: true, errorText: text }
    }
    const failedStatus = parsed.status === 'error' || parsed.status === 'timeout'
    const exitCode = shell ? finiteNum(parsed.exit_code) : (failedStatus || err !== undefined ? 1 : 0)
    const executionFailed = shell ? exitCode !== undefined && exitCode !== 0 : failedStatus
    if (!isError || executionFailed) {
      const detail = nonEmptyStr(parsed.user_summary) ?? err ?? gatewayError
        ?? nonEmptyStr(parsed.exit_code_meaning)
      // Hermes includes timeout notices and the last traceback line in stdout as well as error.
      const body = `\n${output.trimEnd()}`
      const diagnostic = detail?.trimEnd()
      const alreadyShown = diagnostic !== undefined
        && (body.endsWith(`\n${diagnostic}`) || body.endsWith(`\n⏰ ${diagnostic}`))
      const text = detail === undefined || alreadyShown ? output
        : `${output}${output === '' || output.endsWith('\n') ? '' : '\n'}${detail}`
      return {
        text,
        isError: false,
        presentation: {
          card: 'terminal',
          output: text,
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(shell ? EXEC_META : CODE_EXEC_META),
        },
      }
    }
  }

  if (name === 'web_extract' && parsed !== undefined && nonEmptyStr(parsed.error) === undefined) {
    const formatted = formatWebExtractResults(parsed)
    if (formatted !== undefined) {
      const failed = isError || formatted.allFailed
      if (failed) {
        return {
          text: formatted.text,
          isError: true,
          errorText: gatewayError === undefined ? formatted.text : `${gatewayError}\n${formatted.text}`,
        }
      }
      return {
        text: formatted.text,
        isError: false,
        presentation: {
          card: 'generic',
          content: [{ type: 'text', text: formatted.text }],
          ...WEB_FETCH_META,
        },
      }
    }
  }

  if (isError) {
    const parsedError = nonEmptyStr(parsed?.error)
    const fallback = fallbackRawText(rawResult, options)
    const errorText = gatewayError ?? parsedError ?? (fallback || 'Tool execution failed')
    return {
      text: parsedError ?? fallback,
      isError: true,
      errorText,
    }
  }

  switch (name) {
    case 'delegate_task': {
      if ((nonEmptyStr(args?.action) ?? 'spawn') === 'spawn' && parsed?.error) {
        const errorText = String(parsed.error)
        return { text: errorText, isError: true, errorText }
      }
      break
    }
    case 'read_file': {
      if (parsed === undefined) break
      const err = nonEmptyStr(parsed.error)
      if (err !== undefined) {
        return { text: err, isError: true, errorText: err }
      }
      const content = str(parsed.content)
      if (content === undefined) break
      const path = nonEmptyStr(args?.path)
      const shown = path === undefined ? undefined : displayPath(path, cwd)
      const viewPath = path === undefined
        ? undefined
        : (shown !== undefined && shown !== '~' && !shown.startsWith('~/') ? shown : path)
      const title = path === undefined ? undefined : formatReadTitle(path, args, cwd)
      return {
        text: content,
        isError: false,
        presentation: {
          card: 'read',
          ...(title === undefined ? {} : { title }),
          ...(viewPath === undefined ? {} : { path: viewPath }),
          content: [{ type: 'text', text: content }],
          ...READ_META,
        },
      }
    }
    case 'search_files': {
      if (parsed === undefined) break
      const err = nonEmptyStr(parsed.error)
      if (err !== undefined) {
        return { text: err, isError: true, errorText: err }
      }
      const meta = searchMetaFor(args)
      const truncated = parsed.truncated === true
      const total = finiteNum(parsed.total_count)

      if (Array.isArray(parsed.files)) {
        const paths = parsed.files
          .filter((item): item is string => typeof item === 'string' && item !== '')
          .map(p => displayPath(p, cwd))
        return {
          text: paths.join('\n'),
          isError: false,
          presentation: {
            card: 'search',
            shape: 'paths',
            paths,
            truncated,
            total: total ?? paths.length,
            ...meta,
          },
        }
      }

      const matchesText = str(parsed.matches_text)
      if (matchesText !== undefined) {
        const files = parseDensifiedMatches(matchesText, cwd)
        const matchTotal = total ?? files.reduce((sum, f) => sum + f.matches.length, 0)
        return {
          text: formatSearchMatchesText(files),
          isError: false,
          presentation: {
            card: 'search',
            shape: 'matches',
            files,
            truncated,
            total: matchTotal,
            ...meta,
          },
        }
      }

      if (Array.isArray(parsed.matches)) {
        const files = groupMatchItems(parsed.matches, cwd)
        const matchTotal = total ?? files.reduce((sum, f) => sum + f.matches.length, 0)
        return {
          text: formatSearchMatchesText(files),
          isError: false,
          presentation: {
            card: 'search',
            shape: 'matches',
            files,
            truncated,
            total: matchTotal,
            ...meta,
          },
        }
      }

      const counts = asRecord(parsed.counts)
      if (counts !== undefined) {
        const lines = Object.entries(counts)
          .map(([p, count]) => `${displayPath(p, cwd)}: ${String(count)}`)
        const text = lines.join('\n')
        return {
          text,
          isError: false,
          presentation: {
            card: 'generic',
            content: text === '' ? [] : [{ type: 'text', text }],
            ...meta,
          },
        }
      }

      if (total === 0) {
        return {
          text: '',
          isError: false,
          presentation: {
            card: 'search',
            shape: 'paths',
            paths: [],
            truncated: false,
            total: 0,
            ...meta,
          },
        }
      }
      break
    }
    case 'patch': {
      if (parsed === undefined) break
      const err = nonEmptyStr(parsed.error)
      if (err !== undefined) {
        return { text: err, isError: true, errorText: err }
      }
      const path = nonEmptyStr(args?.path)
        ?? nonEmptyStr(parsed.resolved_path)
        ?? firstString(parsed.files_modified)
        ?? firstString(parsed.files_created)
        ?? firstString(parsed.files_deleted)
      const diffText = nonEmptyStr(parsed.diff) ?? nonEmptyStr(options.inlineDiff)
      if (diffText !== undefined && path !== undefined) {
        const diffs: ToolFileDiff[] = [{ path, patch: diffText, change: 'update' }]
        return {
          text: diffText,
          isError: false,
          presentation: {
            card: 'diff',
            title: `Edit ${displayPath(path, cwd)}`,
            diffs,
            ...EDIT_META,
          },
        }
      }
      const oldText = str(args?.old_string)
      const newText = str(args?.new_string)
      if (path !== undefined && oldText !== undefined && newText !== undefined) {
        const note = nonEmptyStr(parsed.note) ?? ''
        return {
          text: note,
          isError: false,
          presentation: {
            card: 'diff',
            title: `Edit ${displayPath(path, cwd)}`,
            diffs: [{ path, oldText, newText }],
            ...EDIT_META,
          },
        }
      }
      const note = nonEmptyStr(parsed.note)
      if (note !== undefined) {
        return {
          text: note,
          isError: false,
          presentation: {
            card: 'generic',
            ...(path === undefined ? {} : { title: `Edit ${displayPath(path, cwd)}` }),
            content: [{ type: 'text', text: note }],
            ...EDIT_META,
          },
        }
      }
      break
    }
    case 'write_file': {
      if (parsed === undefined) break
      const err = nonEmptyStr(parsed.error)
      if (err !== undefined) {
        return { text: err, isError: true, errorText: err }
      }
      const path = nonEmptyStr(args?.path)
      const content = str(args?.content)
      if (path !== undefined && content !== undefined) {
        return {
          text: '',
          isError: false,
          presentation: {
            card: 'diff',
            title: `Write ${displayPath(path, cwd)}`,
            diffs: [{ path, oldText: null, newText: content, newStart: 1 }],
            ...WRITE_META,
          },
        }
      }
      break
    }
    case 'web_search': {
      if (parsed === undefined) break
      const err = nonEmptyStr(parsed.error)
      if (err !== undefined) {
        return { text: err, isError: true, errorText: err }
      }
      const formatted = formatWebSearchResults(parsed)
      if (formatted !== undefined) {
        return {
          text: formatted,
          isError: false,
          presentation: {
            card: 'generic',
            content: [{ type: 'text', text: formatted }],
            ...WEB_SEARCH_META,
          },
        }
      }
      break
    }
    case 'web_extract': {
      if (parsed === undefined) break
      const err = nonEmptyStr(parsed.error)
      if (err !== undefined) {
        return { text: err, isError: true, errorText: err }
      }
      break
    }
    case 'skill_view': {
      if (parsed === undefined) break
      const err = nonEmptyStr(parsed.error)
      if (err !== undefined) {
        return { text: err, isError: true, errorText: err }
      }
      const content = str(parsed.content)
      if (content !== undefined) {
        return {
          text: content,
          isError: false,
          presentation: {
            card: 'generic',
            content: content === '' ? [] : [{ type: 'text', text: content }],
            ...SKILL_META,
          },
        }
      }
      break
    }
    case 'skills_list': {
      if (parsed === undefined) break
      const formatted = formatSkillsList(parsed)
      if (formatted !== undefined) {
        return {
          text: formatted,
          isError: false,
          presentation: {
            card: 'generic',
            content: [{ type: 'text', text: formatted }],
            ...SKILL_META,
          },
        }
      }
      break
    }
    default:
      break
  }

  return {
    text: fallbackRawText(rawResult, options),
    isError: false,
  }
}
