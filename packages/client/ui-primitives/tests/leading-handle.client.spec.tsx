// @vitest-environment jsdom
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { DisclosureRow } from '../src/DisclosureRow.tsx'
import type { LeadingHandleOptions } from '../src/LeadingHandle.tsx'

afterEach(cleanup)

describe('native leading handles', () => {
  it('keeps native disclosure chrome when no handle is requested', () => {
    const toggle = vi.fn()
    const view = render(<DisclosureRow icon={<span data-testid="type">type</span>} title="Title"
      expandable open={false} onToggle={toggle}>body</DisclosureRow>)
    expect(view.container.querySelector('[data-leading-handle]')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Title' }))
    expect(toggle).toHaveBeenCalledOnce()
    view.rerender(<DisclosureRow icon={<span data-testid="type">type</span>} title="Title"
      expandable open onToggle={toggle}>body</DisclosureRow>)
    expect(view.queryByTestId('type')).toBeNull()
    expect(view.getByText('body')).toBeTruthy()
  })

  it.each([false, true])('preserves the type icon and separate owner gestures when open=%s', (open) => {
    const toggle = vi.fn()
    const click = vi.fn<(event: import('react').MouseEvent<HTMLButtonElement>) => void>()
    const context = vi.fn()
    const enter = vi.fn()
    const leave = vi.fn()
    const focus = vi.fn()
    const blur = vi.fn()
    const drag = vi.fn()
    const end = vi.fn()
    const key = vi.fn()
    const outerClick = vi.fn()
    const ref = createRef<HTMLButtonElement>()
    const handle: LeadingHandleOptions = {
      label: 'Pinned context', pinned: true, buttonRef: ref,
      style: { '--dsh-leading-handle-left': '-28px', '--dsh-leading-handle-sticky-top': '46px',
        '--dsh-leading-handle-narrow-inset': '0px' },
      buttonProps: { onClick: click, onContextMenu: context, onMouseEnter: enter, onMouseLeave: leave,
        onFocus: focus, onBlur: blur, onKeyDown: key, draggable: true, onDragStart: drag, onDragEnd: end },
    }
    const view = render(<div onClick={outerClick}><DisclosureRow
      icon={<span data-testid="type">type</span>} title="Title" expandable expandOnRowClick
      open={open} onToggle={toggle} leadingHandle={handle}>body</DisclosureRow></div>)
    const button = view.getByRole('button', { name: 'Pinned context' })
    expect(ref.current).toBe(button)
    expect(button.hasAttribute('data-pinned')).toBe(true)
    expect(button.querySelector('[data-testid="type"]')).toBeTruthy()
    expect(view.getAllByTestId('type')).toHaveLength(1)
    expect(button.closest('[data-leading-handle-root]')?.getAttribute('style')).toContain('--dsh-leading-handle-narrow-inset: 0px')
    expect(button.closest('[data-leading-handle-rail]')?.getAttribute('style')).toContain('46px')
    fireEvent.click(button, { shiftKey: true })
    expect(click.mock.calls[0]?.[0].shiftKey).toBe(true)
    expect(toggle).not.toHaveBeenCalled()
    expect(outerClick).not.toHaveBeenCalled()
    fireEvent.contextMenu(button)
    fireEvent.mouseEnter(button)
    fireEvent.mouseLeave(button)
    fireEvent.focus(button)
    fireEvent.blur(button)
    fireEvent.keyDown(button, { key: 'Enter' })
    fireEvent.dragStart(button)
    fireEvent.dragEnd(button)
    for (const callback of [context, enter, leave, focus, blur, key, drag, end]) expect(callback).toHaveBeenCalledOnce()
    fireEvent.click(view.getByRole('button', { name: 'Title' }))
    expect(toggle).toHaveBeenCalledOnce()
  })

  it('offers an unpinned handle even when the native row has no disclosure', () => {
    const view = render(<DisclosureRow icon={<span>type</span>} title="Passive" open={false}
      expandable={false} onToggle={vi.fn()} leadingHandle={{ label: 'Context menu' }} />)
    const button = view.getByRole('button', { name: 'Context menu' })
    expect(button.hasAttribute('data-pinned')).toBe(false)
    fireEvent.click(button)
    fireEvent.contextMenu(button)
    fireEvent.keyDown(button, { key: ' ' })
  })
})
