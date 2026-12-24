/** Bind independent disclosure state to a Chat seat's reset source. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { UseDisclosure } from '../contract/slots.ts'

/**
 * Own one initially collapsed disclosure without an external subscription.
 * @param version - reset generation; unchanged generations retain local open state.
 * @returns the open state, an explicit setter, and a toggle action.
 */
export function useDisclosure(version = 0): ReturnType<UseDisclosure> {
  const [expandedVersion, setExpandedVersion] = useState<number | null>(null)
  const expanded = expandedVersion === version
  const setExpanded = useCallback((open: boolean) => {
    setExpandedVersion(open ? version : null)
  }, [version])
  const toggle = useCallback(() => {
    setExpandedVersion(previous => previous === version ? null : version)
  }, [version])
  return { expanded, setExpanded, toggle }
}

/**
 * Bind a Hook without subscribing until a component calls it.
 * @param reset - stable source whose version advances when the seat is hidden by its Turn.
 * @returns a Hook with independent open state for each invocation.
 */
export function bindDisclosure(reset: ObservableSnapshot<number>): UseDisclosure {
  const subscribe = (listener: () => void) => reset.subscribe(listener)
  const getSnapshot = () => reset.getSnapshot()
  return function useBoundDisclosure() {
    const version = useSyncExternalStore(subscribe, getSnapshot)
    return useDisclosure(version)
  }
}

/**
 * Bind an externally controlled disclosure for the root row of a rendered tool node,
 * while nested sub-call rows fall back to independent local disclosure state.
 * @param reset - Stable source whose version resets local nested disclosures.
 * @param openStore - Stable source of the root disclosure state.
 * @param onOpenChange - Request a controlled root disclosure change.
 * @returns Hook shared by the root and its nested rows.
 */
export function bindControlledDisclosure(
  reset: ObservableSnapshot<number>,
  openStore: ObservableSnapshot<boolean>,
  onOpenChange: (open: boolean) => void,
): UseDisclosure {
  let ownerToken: symbol | null = null
  const subscribeOpen = (listener: () => void) => openStore.subscribe(listener)
  const getOpen = () => openStore.getSnapshot()
  const subscribeReset = (listener: () => void) => reset.subscribe(listener)
  const getReset = () => reset.getSnapshot()

  return function useControlledOrBoundDisclosure() {
    const tokenRef = useRef<symbol | null>(null)
    if (tokenRef.current === null) {
      tokenRef.current = Symbol('controlled-disclosure')
    }
    const token = tokenRef.current
    const [isOwner, setIsOwner] = useState<boolean>(() => {
      if (ownerToken === null || ownerToken === token) {
        ownerToken = token
        return true
      }
      return false
    })

    useEffect(() => {
      if (ownerToken === null || ownerToken === token) {
        ownerToken = token
        setIsOwner(true)
      }
      return () => {
        if (ownerToken === token) ownerToken = null
      }
    }, [token])

    const controlledOpen = useSyncExternalStore(subscribeOpen, getOpen)
    const version = useSyncExternalStore(subscribeReset, getReset)
    const local = useDisclosure(version)

    const setExpanded = useCallback((open: boolean) => {
      onOpenChange(open)
    }, [])
    const toggle = useCallback(() => {
      onOpenChange(!openStore.getSnapshot())
    }, [])

    if (isOwner) {
      return { expanded: controlledOpen, setExpanded, toggle }
    }
    return local
  }
}
