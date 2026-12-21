import { useEffect, useState } from 'react'

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(query)
    const handleChange = (): void => setMatches(mql.matches)
    handleChange()
    mql.addEventListener('change', handleChange)
    return () => mql.removeEventListener('change', handleChange)
  }, [query])
  return matches
}

/** 编辑器三栏阈值：≥1360px 三栏并列；<1360px（含 1280）两侧面板收入抽屉 */
export const WIDE_EDITOR_QUERY = '(min-width: 1360px)'
/** 运行详情左右两栏阈值 */
export const TWO_COLUMN_QUERY = '(min-width: 1100px)'
