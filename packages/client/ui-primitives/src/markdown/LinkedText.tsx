/** Async display decoration scoped to the nearest Markdown owner. */
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { useMarkdownDelegate } from './MarkdownDelegate.tsx'
import type { TextLink, TextLinks } from './text-links.ts'
import css from './MarkdownText.module.css'

/**
 * Resolve parsed values; superseded promises cannot decorate the replacement text.
 * @param props - Parsed value, node context and ordinary rendering.
 * @returns confirmed buttons or unchanged content.
 */
export function LinkedText({ text, mode, children }: {
  text: string
  mode: Parameters<TextLinks['resolve']>[1]
  children?: ReactNode
}): ReactNode {
  const { textLinks } = useMarkdownDelegate()
  const [result, setResult] = useState<{ text: string; owner: TextLinks; mode: typeof mode; links: readonly TextLink[] }>()
  useEffect(() => {
    if (textLinks === undefined) return
    let active = true
    void Promise.resolve().then(() => textLinks.resolve(text, mode)).then(
      (links) => { if (active) setResult({ text, owner: textLinks, mode, links }) },
      (_error: unknown) => { if (active) setResult({ text, owner: textLinks, mode, links: [] }) },
    )
    return () => { active = false }
  }, [text, mode, textLinks])
  const ranges = result?.text === text && result.mode === mode && result.owner === textLinks ? result.links : []
  const button = (link: TextLink, content: ReactNode): ReactNode => <button key={link.start}
    type="button" className={css.fileMention} title={link.title}
    onClick={() => { textLinks?.open(link.target) }}>{content}</button>
  if (mode !== 'text') {
    const link = ranges.length === 1 ? ranges[0] : undefined
    return link?.start === 0 && link.end === text.length ? button(link, children ?? link.label ?? text) : children ?? text
  }
  const parts: ReactNode[] = []
  let cursor = 0
  for (const link of ranges) {
    if (cursor < link.start) parts.push(<Fragment key={`text-${cursor}`}>{text.slice(cursor, link.start)}</Fragment>)
    parts.push(button(link, link.label ?? text.slice(link.start, link.end)))
    cursor = link.end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return <>{parts}</>
}
