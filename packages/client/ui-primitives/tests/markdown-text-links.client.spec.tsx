// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MarkdownDelegateProvider } from '../src/index.ts'
import { MarkdownText } from './markdown-test-components.tsx'

afterEach(cleanup)
it('discovers only parsed inline code and keeps fences, prose and authored destinations ordinary', async () => {
  const resolve = vi.fn(async (text: string, mode: string) => mode === 'inline-code' ? [{ start: 0, end: text.length, target: text }] : [])
  const open = vi.fn()
  const view = render(<MarkdownDelegateProvider textLinks={{ resolve, open }}>
    <MarkdownText text={'a.ts `write` / `edit` \\`escaped\\` [source](a.ts)\n\n```\nfenced\n```'} />
  </MarkdownDelegateProvider>)
  await waitFor(() => { expect(view.getByRole('button', { name: 'write' })).toBeTruthy() })
  fireEvent.click(view.getByRole('button', { name: 'edit' }))
  expect(open).toHaveBeenCalledExactlyOnceWith('edit')
  expect(resolve.mock.calls.filter(call => call[1] === 'inline-code').map(call => call[0])).toEqual(['write', 'edit'])
  expect(resolve.mock.calls.some(call => call[0] === 'a.ts' && call[1] === 'target')).toBe(false)
})
it('retains explicit session labels and suppresses superseded resolutions', async () => {
  let finish!: (value: readonly { start: number; end: number; target: string }[]) => void
  const resolve = vi.fn(async (text: string, mode: string) => {
    if (text === 'old.ts') return await new Promise<readonly { start: number; end: number; target: string }[]>((done) => { finish = done })
    return mode === 'target' ? [{ start: 0, end: text.length, target: text }] : []
  })
  const open = vi.fn()
  const content = (text: string) => (
    <MarkdownDelegateProvider textLinks={{ resolve, open }}><MarkdownText text={text} /></MarkdownDelegateProvider>
  )
  const view = render(content('`old.ts`'))
  await waitFor(() => { expect(finish).toBeTypeOf('function') })
  view.rerender(content('[Session label](dsh-session:known)'))
  finish([{ start: 0, end: 6, target: 'old.ts' }])
  await waitFor(() => { expect(view.getByRole('button', { name: 'Session label' })).toBeTruthy() })
  fireEvent.click(view.getByRole('button', { name: 'Session label' }))
  expect(open).toHaveBeenCalledExactlyOnceWith('dsh-session:known')
  expect(view.queryByRole('button', { name: 'old.ts' })).toBeNull()
})
it('leaves declined and failed discovery as source text', async () => {
  const resolve = vi.fn(async () => { throw new Error('offline') })
  const view = render(<MarkdownDelegateProvider textLinks={{ resolve, open: vi.fn() }}><MarkdownText text={'`plain.ts`'} /></MarkdownDelegateProvider>)
  await waitFor(() => { expect(resolve).toHaveBeenCalled() })
  expect(view.queryByRole('button')).toBeNull()
  expect(view.getByText('plain.ts')).toBeTruthy()
})
