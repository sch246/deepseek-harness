import { ToolArgsError } from '@deepseek-ai/dsh-tools'

/** Accepted spellings of a single file target. */
export const fileFields = {
  path: { type: 'string', description: 'File path.' },
  file_path: { type: 'string', description: 'Alias for path.' },
} as const

/** Return a non-blank file path from aliases, treating empty/whitespace strings as omitted. */
export function optionalFilePath(args: { path?: string; file_path?: string }): string | undefined {
  const path = args.path?.trim() ? args.path : undefined
  const filePath = args.file_path?.trim() ? args.file_path : undefined
  return path ?? filePath
}

/** Resolve aliases before any filesystem operation, ignoring empty-string placeholders. */
export function filePathOf(args: { path?: string; file_path?: string }): string {
  const path = args.path?.trim() ? args.path : undefined
  const filePath = args.file_path?.trim() ? args.file_path : undefined
  if (!path && !filePath) throw new ToolArgsError(['Provide a file path using path or file_path.'])
  if (path !== undefined && filePath !== undefined && path !== filePath) {
    throw new ToolArgsError(['path and file_path disagree. Supply just one.'])
  }
  return (path ?? filePath)!
}
