import { describe, expect, test } from 'bun:test'
import { createHermesEventTranslator } from '../../src/session/event-translator.js'
import { translateHermesHistory } from '../../src/session/history-translator.js'
import {
  displayPath,
  presentHermesToolCall,
  presentHermesToolResult,
} from '../../src/session/tool-presentation.js'

const CWD = '/Users/dev/project'

describe('Hermes tool presentation', () => {
  test.each([{}, { action: 'spawn' }])('suppresses the raw delegation spawn card for %j', args => {
    expect(presentHermesToolCall('delegate_task', args)).toEqual({ card: 'subagent' })
  })

  test.each([
    ['list', undefined, 'Subagent list'],
    ['steer', 'sa-1', 'Subagent steer sa-1'],
    ['stop', 'sa-1', 'Subagent stop sa-1'],
    ['continue', 'sa-1', 'Subagent continue sa-1'],
  ])('labels the %s delegation control card', (action, subagent_id, title) => {
    expect(presentHermesToolCall('delegate_task', { action, subagent_id })).toEqual({
      card: 'generic', title, category: 'other',
    })
  })

  test('formats paths relative to cwd when inside it and ~/ when inside home', () => {
    const home = '/Users/dev'
    expect(displayPath('/Users/dev/project/src/index.ts', CWD, home)).toBe('src/index.ts')
    expect(displayPath('/Users/dev/project', CWD, home)).toBe('.')
    expect(displayPath('/Users/dev/other/file.ts', CWD, home)).toBe('~/other/file.ts')
    expect(displayPath('/Users/dev', CWD, home)).toBe('~')
    expect(displayPath('/opt/outside/file.ts', CWD, home)).toBe('/opt/outside/file.ts')
    expect(displayPath('relative/file.ts', CWD, home)).toBe('relative/file.ts')
    expect(displayPath('/Users/dev/project/src/index.ts', '', home)).toBe('~/project/src/index.ts')
    expect(displayPath('/opt/outside/file.ts', '', '')).toBe('/opt/outside/file.ts')
  })

  test('presents read_file calls and unpacks JSON results into read cards', () => {
    expect(presentHermesToolCall('read_file', { path: '/Users/dev/project/docs/progress.md', offset: 1, limit: 200 }, { cwd: CWD })).toEqual({
      card: 'generic',
      title: 'Read docs/progress.md (1 - 200)',
      displayKey: 'tool-name-read',
      category: 'other',
    })

    expect(presentHermesToolCall('read_file', { path: '~/.hermes/plugins/quota/plugin.yaml' }, { cwd: CWD })).toEqual({
      card: 'generic',
      title: 'Read ~/.hermes/plugins/quota/plugin.yaml',
      displayKey: 'tool-name-read',
      category: 'other',
    })

    const result = presentHermesToolResult(
      'read_file',
      { path: '~/.hermes/plugins/quota/plugin.yaml' },
      { content: '1|name: quota\n2|version: 3.0.0', total_lines: 2, truncated: false },
      { cwd: CWD },
    )
    expect(result).toEqual({
      text: '1|name: quota\n2|version: 3.0.0',
      isError: false,
      presentation: {
        card: 'read',
        title: 'Read ~/.hermes/plugins/quota/plugin.yaml',
        path: '~/.hermes/plugins/quota/plugin.yaml',
        content: [{ type: 'text', text: '1|name: quota\n2|version: 3.0.0' }],
        displayKey: 'tool-name-read',
        category: 'other',
      },
    })

    expect(presentHermesToolResult('read_file', { path: 'missing.txt' }, { error: 'File not found' })).toEqual({
      text: 'File not found',
      isError: true,
      errorText: 'File not found',
    })
  })

  test('presents terminal and execute_code calls and unpacks stdout/exit_code', () => {
    expect(presentHermesToolCall('terminal', { command: 'git status -sb', workdir: '/tmp/repo' }, { cwd: CWD })).toEqual({
      card: 'terminal',
      title: 'git status -sb',
      cwd: '/tmp/repo',
      displayKey: 'tool-name-bash',
      category: 'exec',
    })

    expect(presentHermesToolResult('terminal', { command: 'git status -sb' }, { output: '## main\n', exit_code: 0 })).toEqual({
      text: '## main\n',
      isError: false,
      presentation: {
        card: 'terminal',
        output: '## main\n',
        exitCode: 0,
        displayKey: 'tool-name-bash',
        category: 'exec',
      },
    })

    expect(presentHermesToolResult('terminal', { command: 'false' }, { output: '', exit_code: 1, error: null })).toEqual({
      text: '',
      isError: false,
      presentation: {
        card: 'terminal',
        output: '',
        exitCode: 1,
        displayKey: 'tool-name-bash',
        category: 'exec',
      },
    })

    expect(presentHermesToolCall('execute_code', { code: '# Aggregate metrics\nprint(42)' })).toEqual({
      card: 'terminal',
      title: 'Aggregate metrics',
      category: 'exec',
    })

    expect(presentHermesToolResult('execute_code', {}, { status: 'error', output: '', error: 'Timeout' })).toEqual({
      text: 'Timeout',
      isError: false,
      presentation: {
        card: 'terminal',
        output: 'Timeout',
        exitCode: 1,
        category: 'exec',
      },
    })
  })

  test('presents search_files in files, densified matches_text, array matches, and counts shapes', () => {
    expect(presentHermesToolCall('search_files', { path: '/Users/dev/project/src', pattern: '*.ts', target: 'files' }, { cwd: CWD })).toEqual({
      card: 'generic',
      title: 'Glob src (*.ts)',
      displayKey: 'tool-name-glob',
      category: 'other',
    })

    expect(presentHermesToolCall('search_files', { path: '.', pattern: '*.ts', target: 'content' }, { cwd: CWD })).toEqual({
      card: 'generic',
      title: 'Grep . (*.ts)',
      displayKey: 'tool-name-grep',
      category: 'other',
    })

    expect(presentHermesToolCall('search_files', { pattern: 'foo', target: 'content' }, { cwd: CWD })).toEqual({
      card: 'generic',
      title: 'Grep(foo)',
      displayKey: 'tool-name-grep',
      category: 'other',
    })

    expect(presentHermesToolResult(
      'search_files',
      { target: 'files', pattern: '*quota*' },
      { total_count: 2, files: ['/Users/dev/project/a.ts', '/Users/dev/project/b.ts'], truncated: true },
      { cwd: CWD },
    )).toEqual({
      text: 'a.ts\nb.ts',
      isError: false,
      presentation: {
        card: 'search',
        shape: 'paths',
        paths: ['a.ts', 'b.ts'],
        truncated: true,
        total: 2,
        displayKey: 'tool-name-glob',
        category: 'other',
      },
    })

    const dense = presentHermesToolResult(
      'search_files',
      { target: 'content', pattern: 'foo' },
      {
        total_count: 2,
        matches_text: '/Users/dev/project/src/a.ts\n  10: const foo = 1\n  20: return foo',
      },
      { cwd: CWD },
    )
    expect(dense).toEqual({
      text: 'src/a.ts\n  10: const foo = 1\n  20: return foo',
      isError: false,
      presentation: {
        card: 'search',
        shape: 'matches',
        files: [{ path: 'src/a.ts', matches: [{ lineNumber: 10, line: 'const foo = 1' }, { lineNumber: 20, line: 'return foo' }] }],
        truncated: false,
        total: 2,
        displayKey: 'tool-name-grep',
        category: 'other',
      },
    })

    const smallMatches = presentHermesToolResult(
      'search_files',
      { target: 'content', pattern: 'bar' },
      { total_count: 1, matches: [{ path: '/Users/dev/project/src/b.ts', line: 5, content: 'const bar = 2' }] },
      { cwd: CWD },
    )
    expect(smallMatches.presentation).toEqual({
      card: 'search',
      shape: 'matches',
      files: [{ path: 'src/b.ts', matches: [{ lineNumber: 5, line: 'const bar = 2' }] }],
      truncated: false,
      total: 1,
      displayKey: 'tool-name-grep',
      category: 'other',
    })

    const counts = presentHermesToolResult(
      'search_files',
      { target: 'content', output_mode: 'count' },
      { total_count: 3, counts: { '/Users/dev/project/src/a.ts': 3 } },
      { cwd: CWD },
    )
    expect(counts).toEqual({
      text: 'src/a.ts: 3',
      isError: false,
      presentation: {
        card: 'generic',
        content: [{ type: 'text', text: 'src/a.ts: 3' }],
        displayKey: 'tool-name-grep',
        category: 'other',
      },
    })
  })

  test('presents patch and write_file calls and results as diff cards', () => {
    expect(presentHermesToolCall('patch', { path: '/Users/dev/project/src/a.ts', old_string: 'old', new_string: 'new' }, { cwd: CWD })).toEqual({
      card: 'diff',
      title: 'Edit src/a.ts',
      diffs: [{ path: '/Users/dev/project/src/a.ts', oldText: 'old', newText: 'new' }],
      displayKey: 'tool-name-edit',
      category: 'mutate',
    })

    const unified = '@@ -1,1 +1,1 @@\n-old\n+new\n'
    expect(presentHermesToolResult(
      'patch',
      { path: '/Users/dev/project/src/a.ts', old_string: 'old', new_string: 'new' },
      { success: true, diff: unified, files_modified: ['/Users/dev/project/src/a.ts'] },
      { cwd: CWD },
    )).toEqual({
      text: unified,
      isError: false,
      presentation: {
        card: 'diff',
        title: 'Edit src/a.ts',
        diffs: [{ path: '/Users/dev/project/src/a.ts', patch: unified, change: 'update' }],
        displayKey: 'tool-name-edit',
        category: 'mutate',
      },
    })

    expect(presentHermesToolCall('write_file', { path: '/Users/dev/project/src/new.ts', content: 'export const x = 1\n' }, { cwd: CWD })).toEqual({
      card: 'diff',
      title: 'Write src/new.ts',
      diffs: [{ path: '/Users/dev/project/src/new.ts', oldText: null, newText: 'export const x = 1\n' }],
      displayKey: 'tool-name-write',
      category: 'mutate',
    })

    expect(presentHermesToolResult(
      'write_file',
      { path: '/Users/dev/project/src/new.ts', content: 'export const x = 1\n' },
      { bytes_written: 19, verified: true },
      { cwd: CWD },
    )).toEqual({
      text: '',
      isError: false,
      presentation: {
        card: 'diff',
        title: 'Write src/new.ts',
        diffs: [{ path: '/Users/dev/project/src/new.ts', oldText: null, newText: 'export const x = 1\n', newStart: 1 }],
        displayKey: 'tool-name-write',
        category: 'mutate',
      },
    })
  })

  test('presents web_search, web_extract, skills, MCP, and context-bearing generic tools', () => {
    expect(presentHermesToolCall('web_search', { query: 'conventional commits' })).toEqual({
      card: 'generic',
      title: 'WebSearch conventional commits',
      displayKey: 'tool-name-web_search',
      category: 'other',
    })

    const webRes = presentHermesToolResult('web_search', { query: 'conventional commits' }, {
      success: true,
      data: {
        web: [{ title: 'Conventional Commits', url: 'https://www.conventionalcommits.org', description: 'Spec' }],
      },
    })
    expect(webRes).toEqual({
      text: 'Conventional Commits\nhttps://www.conventionalcommits.org\nSpec',
      isError: false,
      presentation: {
        card: 'generic',
        content: [{ type: 'text', text: 'Conventional Commits\nhttps://www.conventionalcommits.org\nSpec' }],
        displayKey: 'tool-name-web_search',
        category: 'other',
      },
    })

    expect(presentHermesToolCall('web_extract', { urls: ['https://a.test', 'https://b.test'] })).toEqual({
      card: 'generic',
      title: 'WebFetch https://a.test (+1)',
      displayKey: 'tool-name-webfetch',
      category: 'other',
    })

    expect(presentHermesToolResult('skill_view', { name: 'gac-commit' }, { success: true, content: '# Skill body' })).toEqual({
      text: '# Skill body',
      isError: false,
      presentation: {
        card: 'generic',
        content: [{ type: 'text', text: '# Skill body' }],
        displayKey: 'tool-name-skill',
        category: 'other',
      },
    })

    expect(presentHermesToolCall('mcp__github__list_prs', {}, { context: 'open PRs' })).toEqual({
      card: 'generic',
      title: 'MCP github › list_prs · open PRs',
      category: 'other',
    })

    expect(presentHermesToolCall('custom_plugin_tool', {}, { context: 'Checking quota' })).toEqual({
      card: 'generic',
      title: 'Custom_plugin_tool Checking quota',
      category: 'other',
    })
  })

  test('attaches presentations end-to-end in live event translation and history replay', () => {
    const translator = createHermesEventTranslator({ sessionId: 's1', cwd: CWD, now: () => 1000 })
    const startBatch = translator.translate({
      type: 'tool.start',
      payload: {
        tool_id: 'tc-1',
        name: 'read_file',
        args: { path: '/Users/dev/project/README.md', offset: 1, limit: 50 },
      },
    })
    const callEvent = startBatch.events.find(e => e.type === 'tool.call')
    expect(callEvent).toMatchObject({
      type: 'tool.call',
      presentation: { card: 'generic', title: 'Read README.md (1 - 50)', displayKey: 'tool-name-read', category: 'other' },
    })

    const completeBatch = translator.translate({
      type: 'tool.complete',
      payload: {
        tool_id: 'tc-1',
        result: { content: '1|# Hello', total_lines: 1 },
      },
    })
    const resultEvent = completeBatch.events.find(e => e.type === 'tool.result')
    expect(resultEvent).toMatchObject({
      type: 'tool.result',
      text: '1|# Hello',
      presentation: {
        card: 'read',
        title: 'Read README.md (1 - 50)',
        path: 'README.md',
        content: [{ type: 'text', text: '1|# Hello' }],
      },
    })

    const history = translateHermesHistory([
      {
        role: 'assistant',
        row_id: 1,
        tool_calls: [{ id: 'tc-2', function: { name: 'terminal', arguments: JSON.stringify({ command: 'pwd' }) } }],
      },
      {
        role: 'tool',
        tool_call_id: 'tc-2',
        content: JSON.stringify({ output: '/Users/dev/project\n', exit_code: 0 }),
      },
    ], { cwd: CWD, now: () => 1000 })

    expect(history.events.find(e => e.type === 'tool.call')).toMatchObject({
      type: 'tool.call',
      presentation: { card: 'terminal', title: 'pwd', cwd: CWD, displayKey: 'tool-name-bash', category: 'exec' },
    })
    expect(history.events.find(e => e.type === 'tool.result')).toMatchObject({
      type: 'tool.result',
      text: '/Users/dev/project\n',
      presentation: { card: 'terminal', output: '/Users/dev/project\n', exitCode: 0, displayKey: 'tool-name-bash', category: 'exec' },
    })
  })
})
