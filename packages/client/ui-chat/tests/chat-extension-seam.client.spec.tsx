// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { EMPTY_CONVERSATION_SNAPSHOT } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { KeyedSnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ChatFlowOwnerProps, ChatFlowSlotProps, ChatViewSlotProps } from '../src/client/contract/slots.ts'
import {
  createChatExtensionRegistry, type ChatViewExtension, type ChatViewExtensionInput,
  type ChatViewExtensionRawFilter, type ChatViewExtensionWrapperProps,
} from '../src/client/contract/chat-extension.ts'
import { ChatView } from '../src/client/chat/ChatView.tsx'
import { ChatFlow } from '../src/client/chat/ChatFlow.tsx'
import { createChatStore } from '../src/client/stores.ts'
import { derivePresentationPolicy } from '../src/client/presentation-policy.ts'
import { en } from '../src/client/locale.ts'
import { chatSnapshotFixture } from './chat-snapshot-fixture.client.ts'
import { CHAT_EXTENSION_HOST_KIT as chatExtensionHostKit } from '../src/client/apply.ts'
import { installTurnNavigatorObserver } from './turn-navigator-fixture.ts'

const SID = 'extension-session' as SessionId
const Inactive = ({ children }: ChatViewExtensionWrapperProps) => children(null)

afterEach(() => { cleanup(); vi.restoreAllMocks() })
beforeEach(() => { localStorage.clear(); installTurnNavigatorObserver() })

function constantKeyed<Value>(value: Value): KeyedSnapshotSelectorHook<Value> {
  function useValue(_key: string): Value | undefined
  function useValue<Selected>(_key: string, select: (value: Value | undefined) => Selected): Selected
  function useValue(_key: string, select?: (value: Value | undefined) => unknown): unknown {
    return select === undefined ? value : select(value)
  }
  return useValue
}

function fixture() {
  const registry = createChatExtensionRegistry()
  const snapshot = chatSnapshotFixture({
    nodes: [{
      kind: 'user', seq: 1, time: 1000,
      content: [{ type: 'text', text: 'native row' }], source: null,
    }],
  })
  const session = createSnapshotStore<SessionSnapshot>({
    sessionId: SID, pendingSubmissions: [], running: false, removed: false,
    openState: 'open', openError: null, hasMore: false, loadingOlder: false,
    historyLoadStatus: 'idle', historyWasPartial: false, promptError: null,
    blank: false, subagent: null, lastAgentError: null, promptAttempted: true,
    awaitingFirstTurn: false,
  })
  const sessions = createSnapshotStore<SessionListState>({
    ids: [], byId: {}, phase: 'ready',
    projectionsBySession: { [SID]: { values: { agentPreset: 'extension-preset' }, state: 'ready', error: null } },
  })
  const workspace = createSnapshotStore<WorkspaceSnapshot>({
    items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  })
  const store = createChatStore().create()
  const presentation = derivePresentationPolicy(
    createSnapshotStore<'compact'>('compact'),
    createSnapshotStore<'completion'>('completion'),
    createSnapshotStore<'all'>('all'),
  )
  const flowOwners: object[] = []
  const props: ChatViewSlotProps = {
    sessionId: SID,
    useSession: bindSnapshotSelector(session),
    useChat: bindSnapshotSelector(createSnapshotStore(snapshot)),
    useChatNode: constantKeyed(undefined),
    useChatNodeBottom: constantKeyed(false),
    useChatNodeProcess: constantKeyed(undefined),
    useChatGroup: constantKeyed(undefined),
    useConversation: bindSnapshotSelector(createSnapshotStore(EMPTY_CONVERSATION_SNAPSHOT)),
    useTrajectory: () => { throw new Error('unused trajectory') },
    useSessions: bindSnapshotSelector(sessions),
    useWorkspaces: bindSnapshotSelector(workspace),
    useSessionRetainInfo: () => undefined,
    useSessionStatus: bindSnapshotSelector(createSnapshotStore(new Map())),
    useContextMenu: contextMenuHook(),
    useResource: () => ({ status: 'none', value: undefined, failure: undefined }),
    usePanelInfo: select => select({ activePanelId: null }),
    ...allowAllAccess,
    useProjection: () => undefined,
    useInput: () => { throw new Error('unused input') },
    inputActions: {
      insertQuote: () => false,
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
      insertText: () => false, setDraft: () => {}, persistDraft: () => {},
      addAttachments: () => true, removeAttachment: () => {},
      pruneAttachments: () => {}, submit: () => {},
    },
    useStore: bindSnapshotSelector(store), actions: store.actions,
    useChatExtensions: bindSnapshotSelector(registry.extensions),
    chatExtensionHostKit,
    usePresentation: bindSnapshotSelector(presentation),
    useInteractionIds: bindSnapshotSelector(createSnapshotStore<readonly string[]>([])),
    dispatchInteraction: () => null,
    renderSlot: (name: string, owner: object, options?: { children?: ReactNode }) => {
      if (name === 'conversation.chat.flow') {
        flowOwners.push(owner)
        if ('entries' in owner && Array.isArray(owner.entries)) {
          const flowOwner = owner as ChatFlowOwnerProps
          if (flowOwner.customFlowRenderer !== undefined) return flowOwner.customFlowRenderer({
            ...props, ...flowOwner, __renders: undefined,
            renderSlot: () => null, renderFactorySlot: () => null,
            useConnectionState: select => select('connected'),
            useGroupAction: () => ({ current: null }), useGroupHeaderAction: () => {},
          })
          return <div data-testid="native-flow">{owner.entries.length} native rows</div>
        }
      }
      return options && 'children' in options ? options.children : null
    },
    SessionProvider: ({ children }) => <>{children}</>,
    viewRequest: null, openView: () => {}, completeViewRequest: () => {},
    openFile: async () => {}, inspectCall: undefined,
    resolveTextLinks: async () => [], openTextLink: async () => {},
    openExternalLink: () => {}, resolveFilePath: path => path,
    loadOlder: () => {}, consumeOlder: () => false, loadThrough: async () => {},
    loadImage: async () => { throw new Error('unused image') },
    chatScroll: { save: () => {}, read: () => null }, forkAt: () => {},
    fileDrag: {
      prepare: async () => ({ start: () => true, release: () => {} }), reportFailure: () => {},
    },
    t: makeTranslate(en),
  }
  return { props, registry, snapshot, flowOwners, session }
}

describe('Chat extension registry', () => {
  it('publishes registration, ascending priority, stable ties, and default priority', () => {
    const registry = createChatExtensionRegistry()
    const notify = vi.fn()
    const unsubscribe = registry.extensions.subscribe(notify)
    const source = registry.extensions
    expect(source.getSnapshot()).toEqual([])
    registry.register({ id: 'late', priority: 10, Wrapper: Inactive })
    registry.register({ id: 'first', Wrapper: Inactive })
    registry.register({ id: 'second', priority: 0, Wrapper: Inactive })
    registry.register({ id: 'early', priority: -1, Wrapper: Inactive })
    expect(registry.extensions).toBe(source)
    expect(source.getSnapshot().map(item => item.id)).toEqual(['early', 'first', 'second', 'late'])
    expect(notify).toHaveBeenCalledTimes(4)
    unsubscribe()
  })

  it('replaces an id in place and makes stale and repeated disposers harmless', () => {
    const registry = createChatExtensionRegistry()
    const old = registry.register({ id: 'same', Wrapper: Inactive })
    registry.register({ id: 'peer', Wrapper: Inactive })
    const replacement: ChatViewExtension = { id: 'same', Wrapper: ({ children }) => children({ hasFloatingBar: true }) }
    const remove = registry.register(replacement)
    const published = registry.extensions.getSnapshot()
    const notify = vi.fn()
    registry.extensions.subscribe(notify)
    old(); old()
    expect(registry.extensions.getSnapshot()).toBe(published)
    expect(published).toEqual([replacement, { id: 'peer', Wrapper: Inactive }])
    expect(notify).not.toHaveBeenCalled()
    remove(); remove()
    expect(registry.extensions.getSnapshot().map(item => item.id)).toEqual(['peer'])
    expect(notify).toHaveBeenCalledTimes(1)
  })
})

describe('Chat view extension seam', () => {
  it('supplies live input and every native host capability, then restores native flow on disposal', () => {
    const h = fixture()
    let input: ChatViewExtensionInput | undefined
    let host: ChatViewExtensionWrapperProps['hostKit'] | undefined
    const customFlow = vi.fn((_props: ChatFlowSlotProps, kit: typeof chatExtensionHostKit): ReactNode => (
      <div>custom flow {kit === chatExtensionHostKit ? 'with kit' : 'without kit'}</div>
    ))
    const view = render(<ChatView {...h.props} />)
    expect(screen.getByTestId('native-flow')).toBeTruthy()
    let dispose = () => {}
    act(() => {
      dispose = h.registry.register({ id: 'custom', Wrapper: (props) => {
        input = props.input; host = props.hostKit
        return props.children({
          hasFloatingBar: true,
          renderFloatingBar: () => <div role="toolbar">extension toolbar</div>,
          renderFlow: customFlow,
        })
      } })
    })
    expect(screen.getByText('custom flow with kit')).toBeTruthy()
    expect(screen.getByRole('toolbar').textContent).toBe('extension toolbar')
    expect(input).toMatchObject({
      sessionId: SID, running: false, blank: false, agentPreset: 'extension-preset',
      chatSnapshot: h.snapshot, order: h.snapshot.order,
    })
    expect(host).toBe(chatExtensionHostKit)
    if (host === undefined) throw new Error('Extension did not receive the host kit')
    expect(Object.keys(host.components).sort()).toEqual([
      'ChatNodeSeat', 'CompactionItem', 'MessageIconActions',
      'PendingSteeringBubble', 'PendingSubmissionBubble', 'RunningStatus',
    ])
    expect(Object.keys(host.utils).sort()).toEqual([
      'PartialArguments', 'bindControlledDisclosure', 'contextForm', 'contextProducer',
      'formatRunDuration', 'isRunningTool', 'markdownLabels', 'processActivity',
    ])
    expect(Object.keys(host.styles).sort()).toEqual(['messageIconActions', 'messageItem', 'turnProcessNodeView'])
    expect(view.container.querySelector('[data-chat-floating-bar]')).not.toBeNull()
    act(() => { h.session.set({ ...h.session.getSnapshot(), running: true, blank: true }) })
    expect(input).toMatchObject({ running: true, blank: true })
    act(() => { dispose() })
    expect(view.container.querySelector('[data-chat-floating-bar]')).toBeNull()
    expect(screen.queryByText('custom flow with kit')).toBeNull()
    expect(screen.queryByRole('toolbar')).toBeNull()
    expect(screen.getByTestId('native-flow').textContent).toBe('1 native rows')
    view.unmount()
  })

  it('passes filtered native rows and maps to the default flow and restores the original rows', () => {
    const h = fixture()
    const filteredNodes: ChatViewExtensionRawFilter['filteredNodes'] = new Map()
    const filteredGroups: ChatViewExtensionRawFilter['filteredGroups'] = new Map()
    const dispose = h.registry.register({
      id: 'filter',
      Wrapper: ({ children }) => children({
        rawFilter: { entries: [], order: [], railItems: [], loadedTurns: [], filteredNodes, filteredGroups },
      }),
    })
    render(<ChatView {...h.props} />)
    expect(screen.getByTestId('native-flow').textContent).toBe('0 native rows')
    expect(h.flowOwners.at(-1)).toMatchObject({ entries: [], filteredNodes, filteredGroups })
    act(() => { dispose() })
    expect(screen.getByTestId('native-flow').textContent).toBe('1 native rows')
  })

  it('uses the first active override in priority order and skips inactive wrappers', () => {
    const h = fixture()
    const earlyInput = vi.fn()
    const lateInput = vi.fn()
    h.registry.register({ id: 'inactive', priority: -10, Wrapper: Inactive })
    h.registry.register({ id: 'late', priority: 10, Wrapper: ({ input, children }) => {
      lateInput(input)
      return children({ renderFloatingBar: () => <div>late toolbar</div> })
    } })
    const removeEarly = h.registry.register({ id: 'early', priority: 0, Wrapper: ({ input, children }) => {
      earlyInput(input)
      return children({ renderFloatingBar: () => <div>early toolbar</div> })
    } })
    render(<ChatView {...h.props} />)
    expect(screen.getByText('early toolbar')).toBeTruthy()
    expect(screen.queryByText('late toolbar')).toBeNull()
    expect(earlyInput.mock.calls[0]?.[0]).toBe(lateInput.mock.calls[0]?.[0])
    act(() => { removeEarly() })
    expect(screen.getByText('late toolbar')).toBeTruthy()
    expect(screen.queryByText('early toolbar')).toBeNull()
  })

  it('keeps the default flow when a wrapper is inactive', () => {
    const h = fixture()
    h.registry.register({ id: 'inactive', Wrapper: Inactive })
    render(<ChatView {...h.props} />)
    expect(screen.getByTestId('native-flow').textContent).toBe('1 native rows')
  })

  it('dispatches a custom ChatFlow renderer with its full props or renders native rows by default', () => {
    const h = fixture()
    const props: ChatFlowSlotProps = {
      ...h.props, __renders: undefined,
      entries: [], pendingInputs: [], lastInputTurn: undefined, deferCollapse: false,
      cwd: undefined, openFile: () => {},
      renderSlot: () => null, renderFactorySlot: () => null,
      useConnectionState: select => select('connected'),
      useGroupAction: () => ({ current: null }), useGroupHeaderAction: () => {},
    }
    const custom = vi.fn((received: ChatFlowSlotProps) => <div>{received.entries.length} custom rows</div>)
    const view = render(<ChatFlow {...props} customFlowRenderer={custom} />)
    expect(screen.getByText('0 custom rows')).toBeTruthy()
    expect(custom.mock.calls[0]?.[0].entries).toBe(props.entries)
    view.rerender(<ChatFlow {...props} />)
    expect(screen.queryByText('0 custom rows')).toBeNull()
  })

  it('replaces TurnNavigator when renderNavigator returns content and falls back when returning undefined', () => {
    const h = fixture()
    let receivedScrollRef = false
    let receivedColumnRef = false
    let active = true
    const dispose = h.registry.register({
      id: 'custom-nav',
      Wrapper: ({ children }) => children({
        renderNavigator: (navProps, kit) => {
          receivedScrollRef = navProps.scrollContainerRef !== undefined
          receivedColumnRef = navProps.flowColumnRef !== undefined
          if (!active) return undefined
          return (
            <nav data-testid="custom-navigator">
              custom rail {kit === chatExtensionHostKit ? 'with kit' : 'without kit'}
            </nav>
          )
        },
      }),
    })
    const view = render(<ChatView {...h.props} />)
    expect(screen.getByTestId('custom-navigator').textContent).toBe('custom rail with kit')
    expect(receivedScrollRef).toBe(true)
    expect(receivedColumnRef).toBe(true)
    active = false
    view.rerender(<ChatView {...h.props} />)
    expect(screen.queryByTestId('custom-navigator')).toBeNull()
    act(() => { dispose() })
  })
})
