import { useEffect, useRef, useState } from 'react'

/**
 * `value`, passed on at most once per `intervalMs` while it keeps changing; the latest value always
 * lands at the end of a burst. For streaming text whose every update would re-render heavy output.
 */
export function useThrottledValue<T>(value: T, intervalMs: number): T {
  const [shown, setShown] = useState(value)
  const lastUpdateRef = useRef(0)

  useEffect(() => {
    const wait = lastUpdateRef.current + intervalMs - Date.now()
    if (wait <= 0) {
      lastUpdateRef.current = Date.now()
      setShown(value)
      return
    }
    const timer = setTimeout(() => {
      lastUpdateRef.current = Date.now()
      setShown(value)
    }, wait)
    return () => clearTimeout(timer)
  }, [value, intervalMs])

  return shown
}
