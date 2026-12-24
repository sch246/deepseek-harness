// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Each row subscribes to one stable node key.

import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  NodeKey, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  Button, FenceCodeBlock, IconChevronDownOutlineRegular, MarkdownDelegateProvider, Modal,
  type MarkdownDelegateFenceInfo, type MarkdownMenuTarget,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { isAtOrOutside } from '../contract/group-tree.ts'
import type { ChatFlowHookContext, ChatViewSlotProps, OpenFileOptions } from '../contract/slots.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { markdownLabels } from '../markdown-labels.ts'
import { TurnNavigator } from './TurnNavigator.tsx'
import { mergeTurnRailItems } from './turn-rail-items.ts'
import { useTextInteraction } from './text-interaction.ts'
import { useChatScroll } from './use-chat-scroll.ts'
import type { ChatViewExtensionInput, ChatViewExtensionOverride } from '../contract/chat-extension.ts'
import { fileMediaUrl, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import css from './ChatView.module.css'

/** Host/OS refusal text for the file-open dialog; empty throws keep a locale fallback. */
function openFailureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? fallback : message
}

/**
 * Durable input identities suppress matching echoes in the same render.
 * The last input's Turn also distinguishes an empty opening control from
 * one whose human input or trigger notice is already present.
 */
function observedInputs(
  order: readonly string[],
  nodes: ChatSnapshot['nodes'],
): { readonly rpcIds: ReadonlySet<string>; readonly lastInputTurn: number | undefined } {
  const observed = new Set<string>()
  let lastInputTurn: number | undefined
  for (const key of order) {
    const node = nodes.get(key)
    if (node === undefined || !isAtOrOutside(node, 'input')) continue
    if (node.location.kind === 'turn' || node.location.kind === 'step') lastInputTurn = node.location.turn.turn
    const data: unknown = node.data
    const source = typeof data === 'object' && data !== null && 'source' in data ? data.source : undefined
    if (typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'user'
      && 'rpcId' in source && typeof source.rpcId === 'string') observed.add(source.rpcId)
  }
  return { rpcIds: observed, lastInputTurn }
}

type PendingInput = PendingSubmission | InboxState['next-step'][number]

/** How long fold transitions stay enabled after a Turn stops running. */
const MOTION_TAIL_MS = 800

/**
 * The chat view slot entry: pure component over the composed props; each
 * ordered business Node crosses the keyed renderer seat.
 */
export function ChatView(props: ChatViewSlotProps) {
  const extensions = props.useChatExtensions(list => list)
  const chatSnapshot = props.useChat(snapshot => snapshot)
  const groupedChat = props.useConversation(snapshot => snapshot.views.grouped('chat'))
  const sessionRow = props.useSessions(snapshot => snapshot.byId[props.sessionId])
  const projectionValues = props.useSessions(snapshot => snapshot.projectionsBySession[props.sessionId]?.values
    ?? snapshot.byId[props.sessionId]?.projectionValues)
  const agentPreset = projectionValues !== undefined && 'agentPreset' in projectionValues ? projectionValues.agentPreset : undefined
  const running = props.useSession(snapshot => snapshot.running)
  const blank = props.useSession(snapshot => snapshot.blank)
  const entries = useMemo<readonly RenderEntry[]>(() => groupedChat?.entries
    ?? chatSnapshot.order.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedChat?.entries, chatSnapshot.order])
  const extensionInput: ChatViewExtensionInput = {
    sessionId: props.sessionId, running, blank, sessionRow,
    agentPreset,
    chatSnapshot, entries, order: chatSnapshot.order, groupedChat,
    turnNavigationItems: chatSnapshot.navigation.items(),
  }
  const renderExtension = (index: number, override: ChatViewExtensionOverride | null): ReactElement => {
    const extension = extensions[index]
    if (extension === undefined) return <ChatViewBody {...props} override={override} />
    return <extension.Wrapper key={extension.id} input={extensionInput} hostKit={props.chatExtensionHostKit}>
      {nextOverride => renderExtension(index + 1, override ?? nextOverride)}
    </extension.Wrapper>
  }
  return extensions.length === 0 ? <ChatViewBody {...props} override={null} /> : renderExtension(0, null)
}

/** Native viewport and interaction behavior under an optional extension projection. */
function ChatViewBody({
  useSession, useChat, useConversation, useSessions, renderSlot,
  sessionId, openFile, resolveTextLinks, openTextLink, openExternalLink, resolveFilePath, useContextMenu,
  loadOlder, consumeOlder, loadThrough, loadImage, inspectCall, chatScroll, forkAt,
  usePresentation, useProjection, useInteractionIds, dispatchInteraction, t, fileDrag,
  override, chatExtensionHostKit,
}: ChatViewSlotProps & { readonly override: ChatViewExtensionOverride | null }) {
  const { getTriggerProps } = useContextMenu()
  const getMarkdownTriggerProps = useCallback((target: MarkdownMenuTarget) => getTriggerProps(() => {
    switch (target.kind) {
      case 'file': return { kind: 'file', value: { sessionId, path: resolveFilePath(target.path),
        ...(target.line === undefined ? {} : { line: target.line }) } }
      case 'url': return { kind: 'url', value: { sessionId, url: target.url } }
      case 'image': return { kind: 'image', value: { sessionId, url: target.url,
        ...(target.name === undefined ? {} : { name: target.name }),
        ...(target.mediaType === undefined ? {} : { mediaType: target.mediaType }),
        ...(target.path === undefined ? {} : { path: resolveFilePath(target.path) }) } }
    }
  }), [getTriggerProps, resolveFilePath, sessionId])
  const order = useChat(s => s.order)
  const groupedEntries = useConversation(snapshot => snapshot.views.grouped('chat')?.entries)
  const entries = useMemo<readonly RenderEntry[]>(() => groupedEntries
    ?? order.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedEntries, order])
  const nodeStore = useChat(s => s.nodes)
  const deferCompletedTurns = usePresentation(policy => policy.collapseTiming === 'next-input')
  const transcriptView = usePresentation(policy => policy.mode)
  // The rail's items are accumulated in the Chat snapshot, so this selector is
  // both the data and its change signal: the array identity moves only when a
  // Turn enters, leaves, or changes its preview.
  const turnNavigationItems = useChat(s => s.navigation.items())
  // Host-computed whole-log outline; the merge is view-layer only (the
  // conversation snapshot never carries projection values).
  const turnOutline = useProjection('turnOutline')
  const railItems = useMemo(
    () => mergeTurnRailItems(turnNavigationItems, turnOutline),
    [turnNavigationItems, turnOutline],
  )
  const inbox = useProjection('inbox') as InboxState | undefined
  // Workspace root off the session list row: path summaries display relative to it.
  const sessionRow = useSessions(s => s.byId[sessionId])
  const cwd = sessionRow?.cwd
  const fileImages = useMemo(() => ({
    fileDrag,
    resolve: (path: string) => fileMediaUrl(document.baseURI, resolveWorkspacePath(cwd, path)),
    resourceAddress: (path: string) => sessionFileAddress(sessionId, resolveWorkspacePath(cwd, path)),
    labels: {
      open: t('image.open'), loading: t('image.loading'), failed: t('image.failed'),
      dialog: t('image.dialog'), close: t('image.close'),
    },
  }), [cwd, t, fileDrag, sessionId])
  const codeLabels = useMemo(() => markdownLabels(t).code, [t])
  // Every fence in the flow dispatches by language; the content is the plain
  // code block, so a language without a layer renders as code without diff rows.
  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => renderSlot('conversation.chat.markdown.fence', fence, {
    entryKey: fence.lang,
    children: (
      <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={codeLabels} diff={false} />
    ),
  }), [renderSlot, codeLabels])
  const running = useSession(s => s.running)
  // Fold transitions run while a Turn is live, while an input is pending, and briefly after settling.
  const [motionTail, setMotionTail] = useState(false)
  useEffect(() => {
    if (!deferCompletedTurns) {
      setMotionTail(false)
      return
    }
    if (running) {
      setMotionTail(true)
      return
    }
    const timer = setTimeout(() => { setMotionTail(false) }, MOTION_TAIL_MS)
    return () => { clearTimeout(timer) }
  }, [running, deferCompletedTurns])
  const openState = useSession(s => s.openState)
  const openError = useSession(s => s.openError)
  const hasMore = useSession(s => s.hasMore)
  const loadingOlder = useSession(s => s.loadingOlder)
  const historyLoadStatus = useSession(s => s.historyLoadStatus)
  const historyWasPartial = useSession(s => s.historyWasPartial)
  const [fileOpenError, setFileOpenError] = useState<{ retry: () => void; message: string; kind: 'file' | 'resource' } | null>(null)
  const [fileOpenBusy, setFileOpenBusy] = useState(false)
  // Close/retry must ignore a settlement that started before the latest
  // gesture; otherwise a cancelled in-flight refusal reopens the dialog.
  const fileOpenRequest = useRef(0)
  const fileOpenController = useRef<AbortController>()
  useEffect(() => () => { fileOpenRequest.current += 1; fileOpenController.current?.abort() }, [])

  const requestOpen = useCallback((
    run: (signal: AbortSignal) => Promise<void>, retry: () => void, kind: 'file' | 'resource', callerSignal?: AbortSignal,
  ) => {
    fileOpenController.current?.abort()
    const controller = new AbortController()
    fileOpenController.current = controller
    const signal = callerSignal === undefined ? controller.signal : AbortSignal.any([controller.signal, callerSignal])
    const id = ++fileOpenRequest.current
    setFileOpenBusy(true)
    void run(signal).then(
      () => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError(null)
        setFileOpenBusy(false)
      },
      (error: unknown) => {
        if (id !== fileOpenRequest.current) return
        setFileOpenBusy(false)
        if (signal.aborted) { setFileOpenError(null); return }
        setFileOpenError({ retry, kind, message: openFailureMessage(error, t(kind === 'file' ? 'fileOpen.unknown' : 'resourceOpen.unknown')) })
      },
    )
  }, [t])

  const requestOpenFile = useCallback((path: string, options?: OpenFileOptions) => {
    const retry = (): void => { requestOpen(signal => openFile(path, { ...options, signal }), retry, 'file', options?.signal) }
    retry()
  }, [openFile, requestOpen])

  const textLinks = useMemo(() => ({
    resolve: resolveTextLinks,
    open: (target: string): void => {
      const retry = (): void => { requestOpen(signal => openTextLink(target, signal), retry, 'resource') }
      retry()
    },
  }), [resolveTextLinks, openTextLink, requestOpen])

  const closeFileOpenError = useCallback(() => {
    fileOpenController.current?.abort()
    fileOpenRequest.current += 1
    setFileOpenError(null)
    setFileOpenBusy(false)
  }, [])

  const inboxSteering = useMemo(
    () => inbox?.['next-step'].filter(message => message.source.kind === 'user') ?? [],
    [inbox],
  )
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  // Submission echoes still awaiting their durable counterpart. `order` is the
  // recompute trigger: durable user material always arrives as an append, and
  // every append replaces the order array.
  const [visibleSubmissions, lastInputTurn] = useMemo(() => {
    if (pendingSubmissions.length === 0) return [pendingSubmissions, undefined] as const
    const observed = observedInputs(order, nodeStore)
    return [pendingSubmissions.filter(submission => (
      submission.placement !== 'queued' && !observed.rpcIds.has(submission.requestId)
    )), observed.lastInputTurn] as const
  }, [pendingSubmissions, order, nodeStore])
  const pendingInputs = useMemo(() => {
    const local = new Map(visibleSubmissions.map(submission => [submission.requestId, submission]))
    // Admitted local identities outlive their bubbles until the Inbox claim watermark.
    const localIds = new Set(pendingSubmissions.filter(submission => submission.placement !== 'queued')
      .map(submission => submission.requestId))
    const pending = inboxSteering.flatMap<PendingInput>((item) => {
      const source = item.source
      if (source.kind !== 'user' || !('rpcId' in source)) return [item]
      const submission = local.get(source.rpcId)
      if (submission === undefined) return localIds.has(source.rpcId) ? [] : [item]
      local.delete(source.rpcId)
      return [submission]
    })
    return [...pending, ...local.values()]
  }, [inboxSteering, pendingSubmissions, visibleSubmissions])
  const deferCollapse = deferCompletedTurns
    && !pendingInputs.some(item => 'requestId' in item && item.placement === 'transcript')

  const renderFlow = override?.renderFlow
  const scrollOverride = override?.scrollOverride
  const filteredRawView = override?.rawFilter
  const effectiveEntries = filteredRawView ? filteredRawView.entries : entries
  const firstKey = filteredRawView ? filteredRawView.order[0] : order[0]
  const firstSeq = firstKey === undefined ? null : nodeStore.get(firstKey)?.anchorSeq ?? null
  const lastKey = filteredRawView ? (filteredRawView.order.at(-1) ?? null) : (order.at(-1) ?? null)
  const latestSteering = pendingInputs.findLast(item => 'source' in item)
  const steeringId = latestSteering?.source.kind === 'user' && 'rpcId' in latestSteering.source
    ? latestSteering.source.rpcId : latestSteering?.id ?? null
  const activeScrollOrder = scrollOverride?.order ?? filteredRawView?.order ?? order
  const activeLastKey = scrollOverride === undefined || scrollOverride === null ? lastKey : scrollOverride.lastKey
  const extensionTurns = scrollOverride?.turns
  const activeRailItems = useMemo(() => extensionTurns === undefined
    ? filteredRawView?.railItems ?? railItems
    : mergeTurnRailItems(extensionTurns, undefined), [extensionTurns, filteredRawView?.railItems, railItems])
  const scroll = useChatScroll({
    isOpen: openState === 'open',
    order: activeScrollOrder,
    firstSeq: scrollOverride?.firstSeq === undefined ? firstSeq : scrollOverride.firstSeq,
    lastKey: activeLastKey,
    running,
    loadingOlder: scrollOverride?.disableHistoryPaging ? false : loadingOlder,
    historyLoadStatus,
    hasMore: scrollOverride?.disableHistoryPaging ? false : hasMore,
    chatScroll,
    loadOlder, consumeOlder, loadThrough,
    deferCompletedTurns: scrollOverride?.disableDeferCollapse ? false : deferCompletedTurns,
    lastIsUser: scrollOverride?.disableDeferCollapse ? false : (lastKey !== null && nodeStore.get(lastKey)?.kind === 'user'),
    steeringId,
    submissionId: visibleSubmissions.at(-1)?.requestId ?? null,
    submissionSteers: visibleSubmissions.at(-1)?.placement === 'steering',
    loadedTurns: scrollOverride?.turns ?? filteredRawView?.loadedTurns ?? turnNavigationItems,
    transcriptView,
    releaseFollowToken: scrollOverride?.releaseFollowToken,
  })
  const interactionSurfaceRef = useRef<HTMLDivElement>(null)
  const interactionIds = useInteractionIds(ids => ids)
  const textInteraction = useTextInteraction(scroll.columnRef, interactionSurfaceRef, dispatchInteraction, interactionIds)
  const flowContext = useMemo<ChatFlowHookContext>(() => ({ motion: scroll.motion }), [scroll.motion])

  const customNavigator = scroll.initialized
    ? override?.renderNavigator?.({
      items: activeRailItems,
      activeTurn: scroll.activeTurn,
      busyTurn: scroll.busyTurn,
      initialized: scroll.initialized,
      onNavigate: scroll.navigateToTurn,
      scrollContainerRef: scroll.listRef,
      flowColumnRef: scroll.columnRef,
      t,
    }, chatExtensionHostKit)
    : undefined

  return (
    <div className={css.frame}>
      {override?.renderFloatingBar?.()}
      {scroll.initialized && (
        customNavigator !== undefined
          ? customNavigator
          : (
            <TurnNavigator
              items={activeRailItems}
              activeTurn={scroll.activeTurn}
              busyTurn={scroll.busyTurn}
              onNavigate={scroll.navigateToTurn}
              t={t}
            />
          )
      )}
      <div className={css.root} data-chat-following-tail={scroll.followingTail ? '' : undefined}>
        <div ref={scroll.listRef} className={css.scroll}>
          <div ref={scroll.columnRef} className={css.column} data-chat-flow=""
            data-chat-floating-bar={override?.hasFloatingBar ? '' : undefined}
            data-chat-motion={deferCompletedTurns && scroll.initialized
              && (running || motionTail || pendingInputs.length > 0) ? '' : undefined}>
            {openState === 'loading' && <div className={css.hint}>{t('chat.loadingHistory')}</div>}
            {openState === 'error' && openError !== null && (
              <div className={css.openError}>
                {t('chat.loadError', { message: openError.message, code: openError.code })}
              </div>
            )}
            {!override?.hideLoadOlder && (hasMore || historyWasPartial) && (
              <div className={css.older} ref={scroll.historyEdgeRef} data-chat-history={historyLoadStatus}>
                <button type="button" disabled={!hasMore}
                  onClick={scroll.loadEarlier}>
                  {([
                    ['more', t('chat.loadOlder')],
                    ['loading', t('chat.loadingOlder')],
                    ['processing', t('chat.processingOlder')],
                    ['error', t('chat.retryOlder')],
                    ['start', t('chat.historyStart')],
                  ] as const).map(([state, label]) => {
                    const current = !hasMore ? 'start' : loadingOlder ? 'loading'
                      : historyLoadStatus === 'error' ? 'error'
                        : scroll.historyInputHeld ? 'more'
                          : scroll.historyProcessing ? 'processing' : 'more'
                    return <span key={state} aria-hidden={state !== current}
                      className={state === current ? undefined : css.historyHidden}>{label}</span>
                  })}
                </button>
              </div>
            )}
            <MarkdownDelegateProvider
              getTriggerProps={getMarkdownTriggerProps}
              openFile={requestOpenFile}
              openExternalLink={openExternalLink}
              fileImages={fileImages}
              renderCode={renderCode}
              textLinks={textLinks}
            >
              {renderSlot('conversation.chat.flow', {
                entries: effectiveEntries, pendingInputs, lastInputTurn, deferCollapse,
                cwd, openFile: requestOpenFile, inspectCall, forkAt, loadImage,
                customFlowRenderer: renderFlow === undefined
                  ? undefined : flowProps => renderFlow(flowProps, chatExtensionHostKit),
                ...(filteredRawView
                  ? {
                    filteredGroups: filteredRawView.filteredGroups,
                    filteredNodes: filteredRawView.filteredNodes,
                  }
                  : {}),
              }, { hookContext: flowContext })}
            </MarkdownDelegateProvider>
            <div ref={interactionSurfaceRef} className={css.textInteraction} data-text-interaction-surface=""
              aria-hidden={textInteraction.active === null}>
              {textInteraction.active !== null && renderSlot('conversation.chat.text-interaction', {
                trigger: textInteraction.active.trigger, readText: textInteraction.readText,
                dismiss: textInteraction.dismiss, clearSelection: textInteraction.clearSelection,
              }, { entryKey: textInteraction.active.id })}
            </div>
            {/* No pending placeholders: questions (ui-user-questions) and approvals
                (ApprovalPanel) both take over the composer, so a flow card would
                double-render the same wait. */}
          </div>
          {/* Fold room is reclaimed by viewport scroll, content-growth, and display-mode policies. */}
          <div className={css.turnSpacer} data-chat-turn-spacer aria-hidden="true" />
        </div>
      </div>
      {!scroll.followingTail && (
        <div className={css.toBottomSlot}>
          <button
            type="button"
            className={css.toBottom}
            aria-label={t('chat.toBottom')}
            onClick={scroll.returnToBottom}
          >
            <IconChevronDownOutlineRegular />
          </button>
        </div>
      )}
      {fileOpenError !== null && (
        <FileOpenErrorDialog
          message={fileOpenError.message}
          kind={fileOpenError.kind}
          busy={fileOpenBusy}
          onClose={closeFileOpenError}
          onRetry={fileOpenError.retry}
          t={t}
        />
      )}
    </div>
  )
}

/** In-page opening refusal with its original reason and retry operation. */
function FileOpenErrorDialog({
  message, kind, busy, onClose, onRetry, t,
}: {
  kind: 'file' | 'resource'
  message: string
  busy: boolean
  onClose: () => void
  onRetry: () => void
  t: ChatViewSlotProps['t']
}) {
  return (
    <Modal
      open
      onClose={onClose}
      closeLabel={t('close')}
      title={t(kind === 'file' ? 'fileOpen.title' : 'resourceOpen.title')}
      description={message}
      footer={(
        <>
          <Button variant="outline" className={css.modalAction} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" className={css.modalAction} disabled={busy} onClick={onRetry}>{t('retry')}</Button>
        </>
      )}
    />
  )
}
