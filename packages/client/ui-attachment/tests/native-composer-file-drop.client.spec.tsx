// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ComposerFileDropOwnerProps, ComposerFileDropProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { FILE_DRAG_TOKEN_TYPE } from '@deepseek-ai/dsh-util-file-drag'
import { NativeComposerFileDrop } from '../src/client/NativeComposerFileDrop.tsx'

afterEach(cleanup)
function attachment(id: string) { return { file: new File([Uint8Array.of(1)], `${id}.png`, { type: 'image/png' }) } }
function props(
  overrides: Partial<ComposerFileDropOwnerProps> & { dropLimits?: { count: number; size: string } } = {},
): ComposerFileDropProps {
  const accepting = overrides.canAcceptDrop !== false
  return {
    canAcceptDrop: true,
    onAddFiles: () => {},
    labels: {
      title: accepting ? '文件或图片拖动到此处即可添加' : '当前无法添加文件或图片',
      desc: overrides.dropLimits === undefined ? undefined : `图片限制：最多 ${overrides.dropLimits.count} 张，每张 ${overrides.dropLimits.size}`,
    },
    ...overrides,
  } as ComposerFileDropProps
}
describe('native Composer file drop', () => {
  it('accepts file drops anywhere on the document and keeps non-file drags native', () => {
    const onAddFiles = vi.fn()
    const view = render(<NativeComposerFileDrop {...props({
      onAddFiles,
      dropLimits: { count: 20, size: '5MB' },
    })} />)

    expect(fireEvent.dragEnter(document.body, { dataTransfer: null })).toBe(true)
    const textTransfer = { types: ['text/plain'], files: [], dropEffect: 'none' }
    expect(fireEvent.dragEnter(document.body, { dataTransfer: textTransfer })).toBe(true)
    expect(fireEvent.dragOver(document.body, { dataTransfer: textTransfer })).toBe(true)
    expect(fireEvent.drop(document.body, { dataTransfer: textTransfer })).toBe(true)
    expect(view.queryByRole('status')).toBeNull()

    const image = attachment('dropped').file
    const dataTransfer = { types: ['Files'], files: [image], items: [], dropEffect: 'none' }
    expect(fireEvent.dragEnter(document.body, { dataTransfer })).toBe(false)
    expect(view.getByRole('status').textContent).toContain('文件或图片拖动到此处即可添加')
    expect(view.getByRole('status').textContent).toContain('图片限制：最多 20 张，每张 5MB')
    expect(fireEvent.dragOver(document.body, { dataTransfer })).toBe(false)
    expect(dataTransfer.dropEffect).toBe('copy')
    expect(fireEvent.drop(document.body, { dataTransfer })).toBe(false)
    expect(onAddFiles).toHaveBeenCalledWith([image], new Set())
    expect(view.queryByRole('status')).toBeNull()
  })

  it('ignores in-app file drags carrying the internal drag token', () => {
    const onAddFiles = vi.fn()
    const view = render(<NativeComposerFileDrop {...props({ onAddFiles })} />)
    const image = attachment('in-app').file
    const transfer = { types: ['Files', FILE_DRAG_TOKEN_TYPE], files: [image], items: [], dropEffect: 'none' }
    expect(fireEvent.dragEnter(document.body, { dataTransfer: transfer })).toBe(true)
    expect(fireEvent.dragOver(document.body, { dataTransfer: transfer })).toBe(true)
    expect(fireEvent.drop(document.body, { dataTransfer: transfer })).toBe(true)
    expect(view.queryByRole('status')).toBeNull()
    expect(onAddFiles).not.toHaveBeenCalled()
  })

  it('reports dropped directories from the entry API beside the dropped files', () => {
    const onAddFiles = vi.fn()
    render(<NativeComposerFileDrop {...props({ onAddFiles })} />)
    const folder = new File([], 'project')
    const note = new File([Uint8Array.of(1)], 'notes.md', { type: 'text/markdown' })
    const entry = (isDirectory: boolean | null, file: File) => ({
      kind: 'file', getAsFile: () => new File([], file.name), webkitGetAsEntry: () => (isDirectory === null ? null : { isDirectory }),
    })
    fireEvent.drop(document.body, {
      dataTransfer: {
        types: ['Files'],
        files: [folder, note],
        items: [entry(true, folder), entry(false, note), { kind: 'string', getAsFile: () => null }],
        dropEffect: 'none',
      },
    })
    expect(onAddFiles).toHaveBeenCalledWith([folder, note], new Set([folder]))
    // An entry API that answers nothing, or a browser without it, reports no directories.
    fireEvent.drop(document.body, {
      dataTransfer: {
        types: ['Files'],
        files: [note],
        items: [entry(null, note), { kind: 'file', getAsFile: () => note }, entry(true, folder)],
        dropEffect: 'none',
      },
    })
    expect(onAddFiles).toHaveBeenLastCalledWith([note], new Set())
  })

  it('tracks nested file drags and clears an aborted drag', () => {
    const view = render(<NativeComposerFileDrop {...props()} />)
    const dataTransfer = { types: ['Files'], files: [], items: [], dropEffect: 'none' }
    fireEvent.dragLeave(document.body, {
      dataTransfer: { types: ['text/plain'], files: [], dropEffect: 'none' },
    })
    fireEvent.dragEnter(document.body, { dataTransfer })
    fireEvent.dragEnter(document.body, { dataTransfer })
    fireEvent.dragLeave(document.body, { dataTransfer, clientX: 5, clientY: 5 })
    expect(view.getByRole('status')).toBeTruthy()
    fireEvent.dragLeave(document.body, { dataTransfer, clientX: 5, clientY: 5 })
    expect(view.queryByRole('status')).toBeNull()
    fireEvent.dragEnter(document.documentElement, { dataTransfer })
    const leftViewport = new Event('dragleave', { bubbles: true, cancelable: true })
    Object.defineProperties(leftViewport, {
      dataTransfer: { value: dataTransfer },
      clientX: { value: -1 },
      clientY: { value: 5 },
    })
    fireEvent(document.documentElement, leftViewport)
    expect(view.queryByRole('status')).toBeNull()
    fireEvent.dragEnter(document.body, { dataTransfer })
    fireEvent.dragEnd(window, { dataTransfer })
    expect(view.queryByRole('status')).toBeNull()
  })

  it('shows a blocked drop without forwarding its files', () => {
    const onAddFiles = vi.fn()
    const view = render(<NativeComposerFileDrop {...props({ canAcceptDrop: false, onAddFiles })} />)
    const image = attachment('blocked').file
    const dataTransfer = { types: ['Files'], files: [image], items: [], dropEffect: 'copy' }
    fireEvent.dragEnter(document.body, { dataTransfer })
    expect(view.getByRole('status').textContent).toBe('当前无法添加文件或图片')
    fireEvent.dragOver(document.body, { dataTransfer })
    expect(dataTransfer.dropEffect).toBe('none')
    fireEvent.drop(document.body, { dataTransfer })
    expect(onAddFiles).not.toHaveBeenCalled()
    expect(view.queryByRole('status')).toBeNull()
  })

  it('updates intake policy and callback without retaining the previous listener', () => {
    const oldIntake = vi.fn(), newIntake = vi.fn()
    const view = render(<NativeComposerFileDrop {...props({ onAddFiles: oldIntake })} />)
    const dataTransfer = { types: ['Files'], files: [attachment('one').file], items: [], dropEffect: 'copy' }
    fireEvent.dragEnter(document.body, { dataTransfer })
    view.rerender(<NativeComposerFileDrop {...props({ canAcceptDrop: false, onAddFiles: newIntake })} />)
    expect(view.getByRole('status').textContent).toBe('当前无法添加文件或图片')
    fireEvent.drop(document.body, { dataTransfer })
    expect(oldIntake).not.toHaveBeenCalled()
    expect(newIntake).not.toHaveBeenCalled()
    view.rerender(<NativeComposerFileDrop {...props({ onAddFiles: newIntake })} />)
    fireEvent.drop(document.body, { dataTransfer })
    expect(newIntake).toHaveBeenCalledTimes(1)
  })

  it('removes document listeners when another occupant replaces the native view', () => {
    const intake = vi.fn()
    const view = render(<NativeComposerFileDrop {...props({ onAddFiles: intake })} />)
    const dataTransfer = { types: ['Files'], files: [attachment('one').file], items: [] }
    fireEvent.drop(document.body, { dataTransfer })
    expect(intake).toHaveBeenCalledTimes(1)
    view.rerender(<div data-external-drop="true" />)
    expect(fireEvent.drop(document.body, { dataTransfer })).toBe(true)
    expect(intake).toHaveBeenCalledTimes(1)
  })

  it('uses only the new Session intake after binding remount and cleans up on disposal', () => {
    const oldIntake = vi.fn(), newIntake = vi.fn()
    const view = render(<NativeComposerFileDrop key="first" {...props({ onAddFiles: oldIntake })} />)
    view.rerender(<NativeComposerFileDrop key="second" {...props({ onAddFiles: newIntake })} />)
    const dataTransfer = { types: ['Files'], files: [attachment('two').file], items: [] }
    fireEvent.drop(document.body, { dataTransfer })
    expect(oldIntake).not.toHaveBeenCalled()
    expect(newIntake).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(fireEvent.drop(document.body, { dataTransfer })).toBe(true)
    expect(newIntake).toHaveBeenCalledTimes(1)
  })
})
