import { ToolArgsError } from '@deepseek-ai/dsh-tools'

/** Accepted spellings of a single file target. */
export const fileFields = {
  path: { type: 'string', description: 'File path.' },
  file_path: { type: 'string', description: 'Alias for path.' },
} as const

/** Resolve aliases before any filesystem operation. */
export function filePathOf(args: { path?: string; file_path?: string }): string {
  const path = args.path ?? args.file_path
  if (!path?.trim()) throw new ToolArgsError(['Provide a file path using path or file_path.'])
  if (args.file_path !== undefined && path !== args.file_path) {
    throw new ToolArgsError(['path and file_path disagree. Supply just one.'])
  }
  return path
}
