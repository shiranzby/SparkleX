import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent
} from 'react'

export interface UsePointerReorderOptions<T extends string> {
  groupId: string
  items: readonly T[]
  onReorder: (nextItems: T[]) => void
  holdMs?: number
  slopPx?: number
  disabled?: boolean
}

export interface ReorderDragState<T extends string> {
  draggingId: T | null
  overId: T | null
  previewOrder: T[] | null
  isDragging: boolean
  shouldSuppressClick: (id?: T) => boolean
  bindDragSource: (id: T) => {
    'data-reorder-group': string
    'data-reorder-id': T
    'data-reorder-dragging': 'true' | undefined
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void
    onLostPointerCapture: (e: ReactPointerEvent<HTMLElement>) => void
  }
}

export function reorderArray<T>(list: readonly T[], fromId: T, toId: T): T[] {
  if (fromId === toId) return [...list]
  const fromIdx = list.indexOf(fromId)
  const toIdx = list.indexOf(toId)
  if (fromIdx < 0 || toIdx < 0) return [...list]
  const next = [...list]
  const [moved] = next.splice(fromIdx, 1)
  next.splice(toIdx, 0, moved)
  return next
}

const SWAP_COOLDOWN_MS = 45
const FLIP_DURATION_MS = 220
const SETTLE_DURATION_MS = 120
const DRAG_SCALE = 1.018

function stripCloneAttributes(root: HTMLElement): void {
  const attrs = [
    'id',
    'data-testid',
    'data-reorder-id',
    'data-reorder-group',
    'data-reorder-dragging',
    'aria-label',
    'aria-labelledby',
    'aria-describedby',
    'aria-current',
    'aria-controls',
    'aria-owns',
    'role',
    'tabindex',
    'name',
    'for',
    'title',
    'autofocus',
    'accesskey',
    'contenteditable',
    'href'
  ]
  const selector = attrs.map((a) => `[${a}]`).join(', ')
  for (const attr of attrs) {
    root.removeAttribute(attr)
  }
  const descendants = root.querySelectorAll<HTMLElement>(selector)
  for (const el of descendants) {
    for (const attr of attrs) {
      el.removeAttribute(attr)
    }
  }
  root.setAttribute('inert', '')
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export function usePointerReorder<T extends string>({
  groupId,
  items,
  onReorder,
  holdMs = 0,
  slopPx = 5,
  disabled = false
}: UsePointerReorderOptions<T>): ReorderDragState<T> {
  const [draggingId, setDraggingId] = useState<T | null>(null)
  const [overId, setOverId] = useState<T | null>(null)
  const [previewOrder, setPreviewOrder] = useState<T[] | null>(null)

  const itemsRef = useRef<readonly T[]>(items)
  const previewOrderRef = useRef<T[] | null>(previewOrder)
  const onReorderRef = useRef(onReorder)
  const holdMsRef = useRef(holdMs)
  const slopPxRef = useRef(slopPx)
  itemsRef.current = items
  previewOrderRef.current = previewOrder
  onReorderRef.current = onReorder
  holdMsRef.current = holdMs
  slopPxRef.current = slopPx

  const prevRectsRef = useRef<Map<T, DOMRect>>(new Map())
  const flipAnimsRef = useRef<Map<HTMLElement, Animation>>(new Map())
  const pendingCommittedOrderRef = useRef<T[] | null>(null)
  const pendingCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearPendingCommit = useCallback(() => {
    if (pendingCommitTimerRef.current !== null) {
      clearTimeout(pendingCommitTimerRef.current)
      pendingCommitTimerRef.current = null
    }
    pendingCommittedOrderRef.current = null
  }, [])

  const stateRef = useRef<{
    pointerId: number | null
    sourceId: T | null
    startX: number
    startY: number
    grabOffsetX: number
    grabOffsetY: number
    armed: boolean
    active: boolean
    holdTimer: ReturnType<typeof setTimeout> | null
    startOrder: T[]
    order: T[]
    lastOverId: T | null
    lastSwapPair: string | null
    lastSwapAt: number
    suppressClickForId: T | null
    prevUserSelect: string | null
    floatingEl: HTMLElement | null
    settlingEl: HTMLElement | null
    floatingCleanupTimer: ReturnType<typeof setTimeout> | null
    suppressClickTimer: ReturnType<typeof setTimeout> | null
  }>({
    pointerId: null,
    sourceId: null,
    startX: 0,
    startY: 0,
    grabOffsetX: 0,
    grabOffsetY: 0,
    armed: false,
    active: false,
    holdTimer: null,
    startOrder: [...items],
    order: [...items],
    lastOverId: null,
    lastSwapPair: null,
    lastSwapAt: 0,
    suppressClickForId: null,
    prevUserSelect: null,
    floatingEl: null,
    settlingEl: null,
    floatingCleanupTimer: null,
    suppressClickTimer: null
  })

  const clearHoldTimer = useCallback(() => {
    if (stateRef.current.holdTimer !== null) {
      clearTimeout(stateRef.current.holdTimer)
      stateRef.current.holdTimer = null
    }
  }, [])

  const clearFlipAnimations = useCallback(() => {
    for (const anim of flipAnimsRef.current.values()) {
      try {
        anim.cancel()
      } catch {
        // Ignore jsdom or already-finished animations
      }
    }
    flipAnimsRef.current.clear()
  }, [])

  const removeFloatingPreview = useCallback((immediate: boolean, targetEl: HTMLElement | null) => {
    const s = stateRef.current
    if (s.floatingCleanupTimer !== null) {
      clearTimeout(s.floatingCleanupTimer)
      s.floatingCleanupTimer = null
    }
    if (s.settlingEl) {
      s.settlingEl.remove()
      s.settlingEl = null
    }
    const el = s.floatingEl
    if (!el) return
    s.floatingEl = null

    if (!immediate && targetEl && !prefersReducedMotion()) {
      const targetRect = targetEl.getBoundingClientRect()
      if (targetRect.width > 0 && targetRect.height > 0) {
        s.settlingEl = el
        el.classList.add('is-settling')
        el.style.transition = `transform ${SETTLE_DURATION_MS}ms cubic-bezier(0.2, 0, 0, 1), opacity ${SETTLE_DURATION_MS}ms ease`
        el.style.transform = `translate3d(${targetRect.left}px, ${targetRect.top}px, 0) scale(1)`
        el.style.opacity = '0.96'
        s.floatingCleanupTimer = setTimeout(() => {
          s.floatingCleanupTimer = null
          if (s.settlingEl === el) {
            s.settlingEl = null
          }
          el.remove()
        }, SETTLE_DURATION_MS + 16)
        return
      }
    }
    el.remove()
  }, [])

  const restoreUserSelect = useCallback(() => {
    const s = stateRef.current
    if (typeof document !== 'undefined' && s.prevUserSelect !== null) {
      document.body.style.userSelect = s.prevUserSelect
      s.prevUserSelect = null
    }
  }, [])

  const getGroupElements = useCallback((): HTMLElement[] => {
    if (typeof document === 'undefined') return []
    const all = document.querySelectorAll<HTMLElement>('[data-reorder-group]')
    const matched: HTMLElement[] = []
    for (const el of all) {
      if (el.getAttribute('data-reorder-group') === groupId) {
        matched.push(el)
      }
    }
    return matched
  }, [groupId])

  const findSourceElement = useCallback(
    (id: T): HTMLElement | null => {
      for (const el of getGroupElements()) {
        if (el.getAttribute('data-reorder-id') === id) {
          return el
        }
      }
      return null
    },
    [getGroupElements]
  )

  const snapshotGroupRects = useCallback(() => {
    clearFlipAnimations()
    const map = new Map<T, DOMRect>()
    for (const el of getGroupElements()) {
      const rid = el.getAttribute('data-reorder-id') as T | null
      if (!rid) continue
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 || rect.height > 0) {
        map.set(rid, rect)
      }
    }
    prevRectsRef.current = map
  }, [clearFlipAnimations, getGroupElements])

  const resetInteraction = useCallback(
    (settleTargetEl: HTMLElement | null = null, keepPreview = false) => {
      clearHoldTimer()
      const s = stateRef.current
      s.pointerId = null
      s.sourceId = null
      s.armed = false
      s.active = false
      s.lastOverId = null
      s.lastSwapPair = null
      s.lastSwapAt = 0
      prevRectsRef.current.clear()
      restoreUserSelect()
      removeFloatingPreview(settleTargetEl === null, settleTargetEl)
      setDraggingId(null)
      setOverId(null)
      if (!keepPreview) {
        clearPendingCommit()
        setPreviewOrder(null)
      }
    },
    [clearHoldTimer, clearPendingCommit, removeFloatingPreview, restoreUserSelect]
  )

  const finishDrag = useCallback(
    (commit: boolean) => {
      const s = stateRef.current
      const wasActive = s.active
      const draggedId = s.sourceId
      const finalOrder = [...s.order]
      const baseOrder = s.startOrder
      const changed =
        wasActive &&
        commit &&
        finalOrder.length === baseOrder.length &&
        finalOrder.some((v, idx) => v !== baseOrder[idx])

      if (changed) {
        // Keep previewOrder latched at finalOrder so the real card stays placed immediately
        // until the parent/IPC updates `items` (zero snap-back-then-jump bounce).
        clearPendingCommit()
        pendingCommittedOrderRef.current = finalOrder
        previewOrderRef.current = finalOrder
        setPreviewOrder(finalOrder)
        resetInteraction(null, true)
        pendingCommitTimerRef.current = setTimeout(() => {
          pendingCommitTimerRef.current = null
          pendingCommittedOrderRef.current = null
          setPreviewOrder(null)
        }, 1500)
      } else {
        const settleTarget = draggedId ? findSourceElement(draggedId) : null
        const preservePending = !wasActive && pendingCommittedOrderRef.current !== null
        resetInteraction(wasActive && commit ? settleTarget : null, preservePending)
      }

      if (wasActive) {
        if (s.suppressClickTimer !== null) {
          clearTimeout(s.suppressClickTimer)
        }
        s.suppressClickForId = draggedId
        s.suppressClickTimer = setTimeout(() => {
          s.suppressClickTimer = null
          s.suppressClickForId = null
        }, 250)
        if (changed) {
          onReorderRef.current(finalOrder)
        }
      }
    },
    [clearPendingCommit, findSourceElement, resetInteraction]
  )

  useLayoutEffect(() => {
    const pending = pendingCommittedOrderRef.current
    if (stateRef.current.active || pending === null) return
    const matchesPending =
      items.length === pending.length && items.every((v, idx) => v === pending[idx])
    const setChanged =
      items.length !== pending.length || items.some((v) => !pending.includes(v))
    if (matchesPending || setChanged) {
      clearPendingCommit()
      setPreviewOrder(null)
    }
  }, [items, clearPendingCommit])

  useEffect(() => {
    if (disabled) {
      resetInteraction(null, false)
    }
  }, [disabled, resetInteraction])

  useEffect(() => {
    const s = stateRef.current
    return () => {
      clearHoldTimer()
      clearPendingCommit()
      clearFlipAnimations()
      prevRectsRef.current.clear()
      if (s.suppressClickTimer !== null) {
        clearTimeout(s.suppressClickTimer)
        s.suppressClickTimer = null
      }
      restoreUserSelect()
      removeFloatingPreview(true, null)
    }
  }, [clearFlipAnimations, clearHoldTimer, clearPendingCommit, removeFloatingPreview, restoreUserSelect])

  useLayoutEffect(() => {
    if (
      draggingId === null ||
      previewOrder === null ||
      prevRectsRef.current.size === 0 ||
      prefersReducedMotion()
    ) {
      return
    }
    const prev = prevRectsRef.current
    prevRectsRef.current = new Map()
    for (const el of getGroupElements()) {
      const rid = el.getAttribute('data-reorder-id') as T | null
      if (!rid || rid === draggingId) continue
      const prevRect = prev.get(rid)
      if (!prevRect) continue
      const nextRect = el.getBoundingClientRect()
      const dx = prevRect.left - nextRect.left
      const dy = prevRect.top - nextRect.top
      if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) continue
      if (typeof el.animate === 'function') {
        const existing = flipAnimsRef.current.get(el)
        if (existing) {
          try {
            existing.cancel()
          } catch {
            // Ignore finished animation cancel errors
          }
        }
        const anim = el.animate(
          [
            { transform: `translate3d(${dx}px, ${dy}px, 0)` },
            { transform: 'translate3d(0, 0, 0)' }
          ],
          {
            duration: FLIP_DURATION_MS,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
          }
        )
        flipAnimsRef.current.set(el, anim)
        anim.onfinish = () => {
          if (flipAnimsRef.current.get(el) === anim) {
            flipAnimsRef.current.delete(el)
          }
        }
      }
    }
  }, [draggingId, getGroupElements, previewOrder])

  const findTargetAtPoint = useCallback(
    (clientX: number, clientY: number, skipId?: T | null): { id: T; el: HTMLElement } | null => {
      if (typeof document === 'undefined') return null
      if (typeof document.elementsFromPoint === 'function') {
        const stack = document.elementsFromPoint(clientX, clientY)
        for (const node of stack) {
          let cur: HTMLElement | null = node instanceof HTMLElement ? node : null
          while (cur) {
            const rid = cur.getAttribute('data-reorder-id')
            const grp = cur.getAttribute('data-reorder-group')
            if (rid && grp === groupId && itemsRef.current.includes(rid as T)) {
              if (skipId && rid === skipId) {
                break
              }
              return { id: rid as T, el: cur }
            }
            cur = cur.parentElement
          }
        }
        return null
      }
      // Fallback bounding-box hit test strictly when elementsFromPoint is unavailable (e.g. jsdom)
      for (const el of getGroupElements()) {
        const rid = el.getAttribute('data-reorder-id') as T | null
        if (!rid || !itemsRef.current.includes(rid)) continue
        if (skipId && rid === skipId) continue
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) continue
        if (
          clientX >= rect.left &&
          clientX <= rect.right &&
          clientY >= rect.top &&
          clientY <= rect.bottom
        ) {
          return { id: rid, el }
        }
      }
      return null
    },
    [getGroupElements, groupId]
  )

  const activateDrag = useCallback(
    (id: T, pointerId: number, currentX?: number, currentY?: number) => {
      const s = stateRef.current
      if (!s.armed || s.active || s.pointerId !== pointerId || s.sourceId !== id) return
      s.active = true
      const seedOrder = previewOrderRef.current ?? itemsRef.current
      clearPendingCommit()
      s.startOrder = [...seedOrder]
      s.order = [...seedOrder]
      s.lastOverId = id
      if (typeof document !== 'undefined' && s.prevUserSelect === null) {
        s.prevUserSelect = document.body.style.userSelect
        document.body.style.userSelect = 'none'
      }

      // Spawn CF Monitor-style translucent floating clone when real layout geometry exists
      removeFloatingPreview(true, null)
      const sourceEl = findSourceElement(id)
      if (sourceEl && typeof document !== 'undefined') {
        const rect = sourceEl.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          s.grabOffsetX = s.startX - rect.left
          s.grabOffsetY = s.startY - rect.top
          const clone = sourceEl.cloneNode(true) as HTMLElement
          stripCloneAttributes(clone)
          clone.classList.add('sx-drag-floating-preview')
          clone.setAttribute('aria-hidden', 'true')
          const px = (currentX ?? s.startX) - s.grabOffsetX
          const py = (currentY ?? s.startY) - s.grabOffsetY
          clone.style.position = 'fixed'
          clone.style.left = '0px'
          clone.style.top = '0px'
          clone.style.width = `${rect.width}px`
          clone.style.height = `${rect.height}px`
          clone.style.margin = '0px'
          clone.style.pointerEvents = 'none'
          clone.style.zIndex = '9999'
          clone.style.willChange = 'transform'
          clone.style.transformOrigin = 'top left'
          clone.style.transform = `translate3d(${px}px, ${py}px, 0) scale(${DRAG_SCALE})`
          document.body.appendChild(clone)
          s.floatingEl = clone
        }
      }

      setDraggingId(id)
      setOverId(id)
      setPreviewOrder([...s.order])
    },
    [clearPendingCommit, findSourceElement, removeFloatingPreview]
  )

  const processPointerMove = useCallback(
    (pointerId: number, clientX: number, clientY: number) => {
      const s = stateRef.current
      if (!s.armed || s.pointerId !== pointerId || s.sourceId === null) return
      const id = s.sourceId

      const dist = Math.hypot(clientX - s.startX, clientY - s.startY)
      if (!s.active) {
        if (holdMsRef.current > 0) {
          if (dist > slopPxRef.current + 2) {
            resetInteraction(null)
          }
          return
        }
        if (dist < slopPxRef.current) return
        activateDrag(id, pointerId, clientX, clientY)
      }

      // Move floating translucent preview directly via transform (zero React re-render lag)
      if (s.floatingEl) {
        const px = clientX - s.grabOffsetX
        const py = clientY - s.grabOffsetY
        s.floatingEl.style.transform = `translate3d(${px}px, ${py}px, 0) scale(${DRAG_SCALE})`
      }

      const hit = findTargetAtPoint(clientX, clientY, id)
      if (!hit || hit.id === id) return

      const fromIdx = s.order.indexOf(id)
      const toIdx = s.order.indexOf(hit.id)
      if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return

      // Row-aware 45% / 55% midpoint hysteresis prevents 60Hz ping-pong flicker
      const targetRect = hit.el.getBoundingClientRect()
      if (targetRect.width > 0 || targetRect.height > 0) {
        const sourceEl = findSourceElement(id)
        const sourceRect = sourceEl?.getBoundingClientRect()
        const sameHorizontalRow =
          Boolean(sourceRect && (sourceRect.width > 0 || sourceRect.height > 0)) &&
          Math.abs(targetRect.top - (sourceRect?.top ?? 0)) < Math.max(20, targetRect.height * 0.4)
        const movingForward = toIdx > fromIdx
        if (sameHorizontalRow && targetRect.width > 0) {
          const threshold = movingForward
            ? targetRect.left + targetRect.width * 0.55
            : targetRect.left + targetRect.width * 0.45
          if (movingForward ? clientX < threshold : clientX > threshold) return
        } else if (targetRect.height > 0) {
          const threshold = movingForward
            ? targetRect.top + targetRect.height * 0.55
            : targetRect.top + targetRect.height * 0.45
          if (movingForward ? clientY < threshold : clientY > threshold) return
        }
      }

      const pairKey = id < hit.id ? `${id}\0${hit.id}` : `${hit.id}\0${id}`
      const now = Date.now()
      if (s.lastSwapPair === pairKey && now - s.lastSwapAt < SWAP_COOLDOWN_MS) {
        return
      }
      s.lastSwapPair = pairKey
      s.lastSwapAt = now
      s.lastOverId = hit.id
      snapshotGroupRects()
      setOverId(hit.id)
      const nextOrder = reorderArray(s.order, id, hit.id)
      s.order = nextOrder
      setPreviewOrder(nextOrder)
    },
    [activateDrag, findSourceElement, findTargetAtPoint, resetInteraction, snapshotGroupRects]
  )

  // Window-level drag tracking avoids WebView2/Chromium lostpointercapture cancellation
  // caused by React reordering DOM nodes during downward drags.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleWindowMove = (e: PointerEvent) => {
      processPointerMove(e.pointerId, e.clientX, e.clientY)
    }
    const handleWindowUp = (e: PointerEvent) => {
      const s = stateRef.current
      if (!s.armed || s.pointerId !== e.pointerId) return
      finishDrag(true)
    }
    const handleWindowCancel = (e: PointerEvent) => {
      const s = stateRef.current
      if (!s.armed || s.pointerId !== e.pointerId) return
      finishDrag(false)
    }
    const handleWindowBlur = () => {
      if (stateRef.current.armed) {
        finishDrag(false)
      }
    }
    const handleScrollOrWheel = () => {
      const s = stateRef.current
      if (s.armed && !s.active) {
        resetInteraction(null, pendingCommittedOrderRef.current !== null)
      }
    }
    window.addEventListener('pointermove', handleWindowMove)
    window.addEventListener('pointerup', handleWindowUp)
    window.addEventListener('pointercancel', handleWindowCancel)
    window.addEventListener('blur', handleWindowBlur)
    window.addEventListener('wheel', handleScrollOrWheel, { passive: true })
    window.addEventListener('scroll', handleScrollOrWheel, { passive: true, capture: true })
    return () => {
      window.removeEventListener('pointermove', handleWindowMove)
      window.removeEventListener('pointerup', handleWindowUp)
      window.removeEventListener('pointercancel', handleWindowCancel)
      window.removeEventListener('blur', handleWindowBlur)
      window.removeEventListener('wheel', handleScrollOrWheel)
      window.removeEventListener('scroll', handleScrollOrWheel, true)
    }
  }, [finishDrag, processPointerMove, resetInteraction])

  const shouldSuppressClick = useCallback((id?: T) => {
    const s = stateRef.current
    if (s.suppressClickForId === null) return false
    if (id !== undefined && s.suppressClickForId !== id) return false
    s.suppressClickForId = null
    return true
  }, [])

  const bindDragSource = useCallback(
    (id: T) => ({
      'data-reorder-group': groupId,
      'data-reorder-id': id,
      'data-reorder-dragging': (draggingId === id ? 'true' : undefined) as 'true' | undefined,
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        if (disabled || e.isPrimary === false || e.button !== 0) return
        const s = stateRef.current
        s.suppressClickForId = null
        const target = e.target as HTMLElement | null
        if (target?.closest('[data-reorder-ignore="true"]')) return

        clearHoldTimer()
        s.pointerId = e.pointerId
        s.sourceId = id
        s.startX = e.clientX
        s.startY = e.clientY
        s.armed = true
        s.active = false
        const seed = previewOrderRef.current ?? itemsRef.current
        s.startOrder = [...seed]
        s.order = [...seed]
        s.lastOverId = id
        s.lastSwapPair = null
        s.lastSwapAt = 0

        if (holdMs > 0) {
          s.holdTimer = setTimeout(() => {
            s.holdTimer = null
            activateDrag(id, e.pointerId, e.clientX, e.clientY)
          }, holdMs)
        }
      },
      onPointerMove: () => {
        // Handled at window level to remain uninterrupted across DOM node reordering
      },
      onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
        const s = stateRef.current
        if (!s.armed || s.pointerId !== e.pointerId || s.sourceId !== id) return
        finishDrag(true)
      },
      onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => {
        const s = stateRef.current
        if (!s.armed || s.pointerId !== e.pointerId || s.sourceId !== id) return
        finishDrag(false)
      },
      onLostPointerCapture: () => {
        // Intentionally ignored because we no longer capture on reorderable elements
      }
    }),
    [activateDrag, clearHoldTimer, disabled, draggingId, finishDrag, groupId, holdMs]
  )

  return {
    draggingId,
    overId,
    previewOrder,
    isDragging: draggingId !== null,
    shouldSuppressClick,
    bindDragSource
  }
}
