import { useEffect, type RefObject } from 'react'
import { closeMobileSider, openMobileSider, useMobileSider } from '../components/sider/mobileSiderState.js'
import { useSettingsDialog } from '../components/settings/settingsDialogState.js'
import { useSearchPanel } from '../components/search/searchPanelState.js'

type Start = { x: number; y: number; id: number; at: number; open: boolean }

/** 避开输入、弹窗、可横向滚动的代码/公式，以及系统边缘手势。 */
const ignoresSwipe = (target: EventTarget | null, frame: HTMLElement): boolean => {
  if (!(target instanceof Element)) {
    return true
  }
  if (target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], a, button, img, video')) {
    return true
  }
  for (let el: Element | null = target; el && el !== frame; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 2 && /auto|scroll/.test(getComputedStyle(el).overflowX)) {
      return true
    }
  }
  return false
}

export const useMobileSiderSwipe = (enabled: boolean, frameRef: RefObject<HTMLDivElement>) => {
  useEffect(() => {
    const frame = frameRef.current
    if (!enabled || !frame) {
      return
    }
    let start: Start | null = null
    const blocked = () =>
      useSettingsDialog.getState().open ||
      useSearchPanel.getState().entry !== null ||
      Boolean(document.querySelector('[aria-modal="true"]')) ||
      Boolean(window.getSelection()?.toString()) ||
      (window.visualViewport?.scale ?? 1) > 1.01
    const reset = () => {
      start = null
    }
    const onStart = (event: TouchEvent) => {
      reset()
      if (event.touches.length !== 1 || blocked() || ignoresSwipe(event.target, frame)) {
        return
      }
      const touch = event.touches[0]
      const open = useMobileSider.getState().open
      const width = frame.clientWidth
      if (touch.clientX < 18 || touch.clientX > width - 18 || (!open && touch.clientX > width * 0.75)) {
        return
      }
      start = { x: touch.clientX, y: touch.clientY, id: touch.identifier, at: Date.now(), open }
    }
    const onMove = (event: TouchEvent) => {
      if (!start || event.touches.length !== 1) {
        reset()
        return
      }
      const touch = event.touches[0]
      const dx = touch.clientX - start.x
      const dy = touch.clientY - start.y
      if (touch.identifier !== start.id || (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx))) {
        reset()
      }
    }
    const onEnd = (event: TouchEvent) => {
      const origin = start
      reset()
      if (!origin || event.touches.length !== 0 || blocked() ||
          useMobileSider.getState().open !== origin.open) {
        return
      }
      const touch = Array.from(event.changedTouches).find((item) => item.identifier === origin.id)
      if (!touch) {
        return
      }
      const dx = touch.clientX - origin.x
      const dy = touch.clientY - origin.y
      if (Date.now() - origin.at > 900 || Math.abs(dx) < 75 || Math.abs(dx) < Math.abs(dy) * 1.6) {
        return
      }
      if ((!origin.open && dx > 0) || (origin.open && dx < 0)) {
        if (event.cancelable) {
          event.preventDefault()
        }
        if (origin.open) {
          closeMobileSider()
        } else {
          openMobileSider()
        }
      }
    }
    frame.addEventListener('touchstart', onStart, { passive: true })
    frame.addEventListener('touchmove', onMove, { passive: true })
    frame.addEventListener('touchend', onEnd, { passive: false })
    frame.addEventListener('touchcancel', reset, { passive: true })
    return () => {
      frame.removeEventListener('touchstart', onStart)
      frame.removeEventListener('touchmove', onMove)
      frame.removeEventListener('touchend', onEnd)
      frame.removeEventListener('touchcancel', reset)
    }
  }, [enabled, frameRef])
}
