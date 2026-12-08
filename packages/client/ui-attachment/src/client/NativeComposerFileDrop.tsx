/** Native document drop behavior supplied by the replaceable Composer drop seat. */
import { useEffect, useRef, useState } from 'react'
import type { ComposerFileDropProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { DropOverlay } from '../DropOverlay.tsx'
import { installDocumentFileDropEvents } from './drop-events.ts'

/**
 * Mount document listeners only while the native seat occupant is rendered.
 * @param props - current Composer intake policy, callback and localized invitation.
 * @returns the active native drop invitation, or no content.
 */
export function NativeComposerFileDrop({ canAcceptDrop, onAddFiles, labels }: ComposerFileDropProps) {
  const [dragActive, setDragActive] = useState(false)
  const dragDepth = useRef(0)
  useEffect(() => installDocumentFileDropEvents(canAcceptDrop, onAddFiles, dragDepth, setDragActive), [canAcceptDrop, onAddFiles])
  return dragActive ? <DropOverlay disabled={!canAcceptDrop} labels={labels} /> : null
}
