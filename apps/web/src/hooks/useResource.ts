import { useCallback, useEffect, useRef, useState } from 'react'
import { isAbortError } from '../api/client'

export interface ResourceState<T> {
  data: T | null
  loading: boolean
  error: unknown
  reload: () => void
  setData: (updater: T | ((prev: T | null) => T | null)) => void
  setError: (error: unknown) => void
}

/**
 * 通用资源加载：首次加载显示 loading；重新加载时清空 data，除非 keepPreviousData。
 * loader 每次渲染都取最新闭包，仅在 deps 变化或手动 reload 时重新请求。
 */
export function useResource<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: unknown[],
  options: { keepPreviousData?: boolean } = {},
): ResourceState<T> {
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const optionsRef = useRef(options)
  optionsRef.current = options
  const [tick, setTick] = useState(0)
  const [state, setState] = useState<{ data: T | null; loading: boolean; error: unknown }>({
    data: null,
    loading: true,
    error: null,
  })
  const requestId = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    const id = requestId.current + 1
    requestId.current = id
    setState((prev) => ({
      data: optionsRef.current.keepPreviousData ? prev.data : null,
      loading: true,
      error: null,
    }))
    loaderRef.current(controller.signal).then(
      (data) => {
        if (requestId.current === id) setState({ data, loading: false, error: null })
      },
      (err) => {
        if (isAbortError(err)) return
        if (requestId.current === id) setState({ data: null, loading: false, error: err })
      },
    )
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick])

  const reload = useCallback(() => setTick((t) => t + 1), [])
  const setData = useCallback((updater: T | ((prev: T | null) => T | null)) => {
    setState((prev) => ({
      ...prev,
      data: typeof updater === 'function' ? (updater as (p: T | null) => T | null)(prev.data) : updater,
    }))
  }, [])
  const setError = useCallback((error: unknown) => {
    setState((prev) => ({ ...prev, error }))
  }, [])

  return { ...state, reload, setData, setError }
}
