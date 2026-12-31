/**
 * Model-facing UTF-8 read. It performs one provider stat for type, routing, and observed version,
 * streams large or size-unknown files, renders a bounded window, then emits the observation.
 * @module @deepseek-ai/dsh-tool-fs/src/read
 */

import { fileFields, filePathOf, optionalFilePath } from './file-path.ts'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ReadResultView, ToolResult } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-fs'
import { buildWindow, formatReadOutput, langFromPath, readMetaFromMeta } from './read-render.ts'
import { resolveRegularReadTarget } from './read-target.ts'

/** Default and maximum number of lines returned by one `read` call (the `readLimit` config). */
export const READ_LIMIT = 2000

/**
 * Default streaming threshold (the `readStreamMinSize` config): files at or
 * above this size stream; smaller files read whole into memory.
 */
export const STREAM_MIN_SIZE = 10 * 1024 * 1024

/** Resolved read-tool caps — plugin config after defaulting (see `Config` in index.ts). */
export interface ReadToolCaps {
  /** Default and maximum number of lines returned by one call. */
  limit: number
  /** Maximum characters returned for a single line. */
  maxLineLength: number
  /** Maximum bytes returned for selected file lines. */
  maxBytes: number
  /** Files at or above this size stream; smaller files read whole into memory. */
  streamMinSize: number
}

/** Validated `read` arguments after defaulting. */
interface ReadInput {
  filePath: string
  offset: number
  limit: number
}

function parsePositiveInteger(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new ToolArgsError([`${name} must be a positive integer`])
  }
  return value
}

/**
 * Validate value constraints the schema DSL can't express. `maxLimit` is the deployment's line cap.
 * @param args - the schema-validated raw tool arguments; `offset`/`limit` must be positive integers when given.
 * @param maxLimit - the configured line cap: both the default `limit` and the largest one accepted.
 * @returns the validated input with `offset` defaulted to 1 and `limit` to `maxLimit`.
 */
export function parseReadArgs(args: { path?: string; file_path?: string; offset?: number; limit?: number }, maxLimit: number): ReadInput {
  const filePath = filePathOf(args)
  // Treat zero-value placeholders (common under OpenAI strict tool schemas) as omitted defaults.
  const offset = args.offset === undefined || args.offset === 0 ? 1 : parsePositiveInteger(args.offset, 'offset')
  const limit = args.limit === undefined || args.limit === 0 ? maxLimit : parsePositiveInteger(args.limit, 'limit')
  if (limit > maxLimit) throw new ToolArgsError([`limit must be less than or equal to ${maxLimit}`])
  return { filePath, offset, limit }
}

const windowFields = {
  ...fileFields,
  offset: { type: 'number', description: 'First line (1-based).' },
  limit: { type: 'number', description: 'Number of lines.' },
  ranges: {
    type: 'array', items: { type: 'array', items: { type: 'integer' } },
    description: 'Inclusive [start,end] pairs instead of offset/limit.',
  },
} as const

type Request = { path?: string; file_path?: string; offset?: number; limit?: number; ranges?: number[][] }
type Coverage = { version: string; ranges: [number, number][] }

function recordRead(files: Map<string, Coverage>, path: string, version: string, start: number, end: number) {
  const old = files.get(path)
  const ranges = old?.version === version ? old.ranges : []
  const previous = ranges.find(([a, b]) => a <= start && end <= b)
  if (previous) return `Previously returned lines ${previous[0]}-${previous[1]} in this session (same file version).`
  const merged: [number, number][] = []
  ranges.push([start, end])
  for (const pair of ranges.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1)
    if (last && pair[0] <= last[1] + 1) last[1] = Math.max(last[1], pair[1])
    else merged.push(pair)
  }
  files.set(path, { version, ranges: merged })
  return undefined
}

/**
 * Register the `read` tool and its scope-aware system-prompt guidance.
 * @param ctx - the plugin context; registrations are effects scoped to it, and execution uses its `fs` service.
 * @param caps - the deployment's resolved read caps (plugin config after defaulting).
 */
export function applyReadTool(ctx: Context, caps: ReadToolCaps): void {
  const coverage = new WeakMap<object, Map<string, Coverage>>()
  async function readOne(input: ReadInput, exec: ToolExecution, maxBytes: number) {
    const { target, info } = await resolveRegularReadTarget(ctx, exec, input.filePath)
    const chunks = info.size === undefined || info.size >= caps.streamMinSize
      ? await ctx.fs.streamText(target, exec.signal)
      : [await ctx.fs.readText(target, exec.signal)]
    const window = await buildWindow(chunks, {
      offset: input.offset, limit: input.limit, maxLineLength: caps.maxLineLength, maxBytes,
    }, target.displayPath)
    const path = ctx.fs.processPath(target)
    ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
    const session = exec.agent?.session
    const end = window.lines.at(-1)?.number
    let note: string | undefined
    if (session && end !== undefined) {
      const files = coverage.get(session) ?? new Map<string, Coverage>()
      coverage.set(session, files)
      note = recordRead(files, path, info.version, input.offset, end)
    }
    return { path, offset: input.offset, lines: window.lines, totalLines: window.totalLines, ...(note ? { note } : {}) }
  }

  async function readBatch(files: Request[], exec: ToolExecution) {
    const parts: string[] = []
    let remaining = caps.limit
    let bytes = caps.maxBytes
    let successes = 0
    let pending = files.reduce((sum, file) => sum + (file.ranges?.length || 1), 0)
    for (const [index, file] of files.entries()) {
      const ranges = file.ranges?.length ? file.ranges : [undefined]
      for (const range of ranges) {
        const share = pending--
        exec.signal.throwIfAborted()
        if (remaining <= 0 || bytes <= 0) {
          parts.push(`Output capped. Resume at files[${index}] (${optionalFilePath(file) ?? ''}), line ${range?.[0] ?? (file.offset && file.offset > 0 ? file.offset : 1)}.`)
          return { batch: parts.join('\n') }
        }
        try {
          if (range && (range.length !== 2 || range[1]! < range[0]!)) throw new Error('Use [start,end] in ascending order.')
          const input = parseReadArgs(range ? { ...file, offset: range[0]!, limit: Math.min(caps.limit, range[1]! - range[0]! + 1) } : file, caps.limit)
          // Leave room for later windows. Unused capacity passes to the next one.
          input.limit = Math.min(input.limit, Math.ceil(remaining / share))
          const value = await readOne(input, exec, Math.ceil(bytes / share))
          successes++
          const text = formatReadOutput(value.path, { ...value, ...(value.lines.length < input.limit && (value.lines.at(-1)?.number ?? input.offset - 1) < value.totalLines ? { truncatedByBytes: true as const } : {}) })
          parts.push(value.note ? `${value.note}\n${text}` : text)
          remaining -= value.lines.length
          bytes -= Buffer.byteLength(parts.at(-1)!) + 1
        } catch (error) {
          exec.signal.throwIfAborted()
          const message = `files[${index}] ${optionalFilePath(file) ?? ''}: ${error instanceof Error ? error.message : String(error)}`
          parts.push(message)
          bytes -= Buffer.byteLength(message) + 1
        }
      }
    }
    if (!successes) throw new ToolArgsError(parts.length ? parts : ['Provide path or files.'])
    return { batch: parts.join('\n') }
  }

  ctx.systemPrompt.section({
    name: 'tool:read',
    order: ctx.systemPrompt.getSectionOrder('TOOL_READ'),
    text: ({ scope }) => ctx.tools.get('read', scope) === undefined
      ? ''
      : 'Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files. Group independent reads in one call using files, e.g. {"files":[{"path":"a","ranges":[[1,20],[80,90]]},{"path":"b"}]}.',
  })

  ctx.tools.register(defineTool({
    name: 'read',
    description: `Read numbered UTF-8 lines from path or files. Up to ${caps.limit} lines per call.`,
    parameters: {
      ...windowFields,
      files: { type: 'array', items: { type: 'object', additionalProperties: false, properties: windowFields } },
    },
    output: {
      schema: { oneOf: [{
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true, description: 'Canonical absolute path in the filesystem execution world.' },
          offset: { type: 'integer', required: true },
          lines: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                number: { type: 'integer', required: true },
                text: { type: 'string', required: true },
              },
            },
          },
          note: { type: 'string' },
          totalLines: { type: 'integer', required: true },
        },
      }, {
        type: 'object', additionalProperties: false, properties: { batch: { type: 'string', required: true } },
      }] },
      render: (args, value) => {
        if ('batch' in value) return [{ type: 'text', text: value.batch }]
        const input = parseReadArgs(args, caps.limit)
        const endLine = value.lines.at(-1)?.number ?? Math.max(0, value.offset - 1)
        const truncatedByBytes = value.lines.length < input.limit && endLine < value.totalLines
        return [{
          type: 'text',
          text: (value.note ? `${value.note}\n` : '') + formatReadOutput(value.path, {
            offset: value.offset,
            lines: value.lines,
            totalLines: value.totalLines,
            ...truncatedByBytes ? { truncatedByBytes: true } : {},
          }),
        }]
      },
      // Project the structured window into persisted `meta` so a UI's read card
      // survives replay: the raw canonical output object is not on the wire, only
      // the model-facing text, from which the line/lang data cannot be recovered.
      presentationMeta: (_args, value) => {
        if ('batch' in value) return {}
        const lang = langFromPath(value.path)
        return {
          path: value.path,
          offset: value.offset,
          lines: value.lines.map(({ number, text }) => ({ number, text })),
          totalLines: value.totalLines,
          ...lang === undefined ? {} : { lang },
        }
      },
    },
    // Observation races fail closed because guarded mutations re-check the version in-lock.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (args.files?.length) {
        return readBatch(optionalFilePath(args) ? [args, ...args.files] : args.files, exec)
      }
      if (args.ranges?.length) return readBatch([args], exec)
      return readOne(parseReadArgs(args, caps.limit), exec, caps.maxBytes)
    },
    // Result-time display: a `read` card carrying the structured line window a
    // capable UI renders as a line-numbered, syntax-highlighted view. The
    // structured data is narrowed from the persisted `meta` (replay-safe); the
    // envelope-stripped model-facing text rides along as `content` so a UI without
    // the read capability still shows the file text. A malformed or absent meta,
    // or a result whose text is not the read envelope, declines to `undefined`
    // (the generic fallback), never throwing on replay of obsolete logged output.
    presentResult(_args, result: ToolResult): ReadResultView | undefined {
      if (result.isError) return undefined
      const meta = readMetaFromMeta(result.meta)
      if (meta === undefined) return undefined
      const only = result.content.length === 1 ? result.content[0] : undefined
      const text = only?.type === 'text' ? only.text : undefined
      if (text === undefined) return undefined
      // Group 1 always captures (possibly empty) when the envelope matches.
      const body = /^(?:Previously returned lines [^\n]*\n)?<path>[^\n]*<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/u.exec(text)?.[1]
      if (body === undefined) return undefined
      return {
        card: 'read',
        path: meta.path,
        offset: meta.offset,
        lines: meta.lines,
        totalLines: meta.totalLines,
        ...meta.lang === undefined ? {} : { lang: meta.lang },
        content: [{ type: 'text', text: body }],
      }
    },
    // Pure display: a generic card titled by the file with the read window appended (`Read
    // foo.txt (5 - 8)`), `read` kind (icon), and a follow-along location whose line is the
    // read's offset (defaulting to 1). The window reflects raw args, so an omitted limit keeps
    // the title bare instead of smuggling config into this pure presenter.
    presentCall(args): GenericCallView {
      const path = optionalFilePath(args) ?? ''
      if (args.files?.length || args.ranges?.length) {
        const files = [...(path ? [args] : []), ...args.files ?? []]
        const locations = files.map(file => ({
          path: optionalFilePath(file) ?? '',
          line: file.ranges?.[0]?.[0] ?? (file.offset && file.offset > 0 ? file.offset : 1),
        }))
        return { card: 'generic', kind: 'read', title: `Read ${locations.map(item => item.path).join(', ')}`, locations }
      }
      const offset = args.offset && args.offset > 0 ? args.offset : undefined
      const limit = args.limit && args.limit > 0 ? args.limit : undefined
      const window = limit !== undefined
        ? ` (${offset ?? 1} - ${(offset ?? 1) + limit - 1})`
        : offset !== undefined ? ` (from line ${offset})` : ''
      return {
        card: 'generic',
        title: `Read ${path}${window}`,
        kind: 'read',
        locations: [{ path, line: offset ?? 1 }],
      }
    },
  }))
}
