import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { Input } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { isPlainObject, parseJson, formatJson } from '../utils/format'
import { insertTemplateAtCursor } from '../utils/variables'

export interface JsonFieldHandle {
  /** Insert `${ref}` at the last caret position (quoted when outside a JSON string). */
  insertVariable: (ref: string) => void
}

export interface JsonFieldProps {
  value: unknown
  onChange: (value: unknown) => void
  onInvalidChange?: (invalid: boolean) => void
  id?: string
  rows?: number
  disabled?: boolean
  testId?: string
  placeholder?: string
  ariaLabel?: string
  ariaInvalid?: boolean
  ariaDescribedBy?: string
  /** 要求必须是 JSON 对象（默认参数、钩子配置等） */
  requireObject?: boolean
  /** 要求必须是 JSON 数组 */
  requireArray?: boolean
}

/**
 * JSON 文本编辑：只把合法 JSON 回传给上层；非法输入保留原文并在就地显示错误，
 * 同时通过 onInvalidChange 通知表单阻止保存/校验。
 */
export const JsonField = forwardRef<JsonFieldHandle, JsonFieldProps>(function JsonField(
  {
    value,
    onChange,
    onInvalidChange,
    id,
    rows = 6,
    disabled,
    testId,
    placeholder,
    ariaLabel,
    ariaInvalid,
    ariaDescribedBy,
    requireObject = false,
    requireArray = false,
  },
  ref,
) {
  const [text, setText] = useState<string>(() => formatJson(value))
  const [error, setError] = useState<string | null>(null)
  const lastEmittedRef = useRef<string>(formatJson(value))
  const invalidCallbackRef = useRef(onInvalidChange)
  const textareaRef = useRef<TextAreaRef>(null)
  const lastSelectionRef = useRef<{ start: number; end: number }>({ start: text.length, end: text.length })
  invalidCallbackRef.current = onInvalidChange

  // 外部值变化（如回滚、保存返回）时同步文本；用户正在输入造成的自身变化不回写以保留格式
  useEffect(() => {
    const formatted = formatJson(value)
    if (formatted !== lastEmittedRef.current) {
      lastEmittedRef.current = formatted
      setText(formatted)
      lastSelectionRef.current = { start: formatted.length, end: formatted.length }
      setError(null)
      invalidCallbackRef.current?.(false)
    }
  }, [value])

  useEffect(() => {
    return () => {
      invalidCallbackRef.current?.(false)
    }
  }, [])

  const validate = (nextText: string): void => {
    const result = parseJson(nextText)
    if (!result.ok) {
      setError('格式有误：请检查引号、逗号与括号是否成对出现')
      invalidCallbackRef.current?.(true)
      return
    }
    const parsed = result.value
    if (requireObject && !isPlainObject(parsed)) {
      setError('请填写键值对格式，例如 {"key": "value"}')
      invalidCallbackRef.current?.(true)
      return
    }
    if (requireArray && !Array.isArray(parsed)) {
      setError('请填写列表格式，例如 [1, 2, 3]')
      invalidCallbackRef.current?.(true)
      return
    }
    setError(null)
    invalidCallbackRef.current?.(false)
    lastEmittedRef.current = formatJson(parsed)
    onChange(parsed)
  }

  const handleChange = (nextText: string): void => {
    setText(nextText)
    validate(nextText)
  }

  const captureSelection = (element?: HTMLTextAreaElement | null): void => {
    const target = element ?? textareaRef.current?.resizableTextArea?.textArea ?? null
    if (!target) return
    lastSelectionRef.current = { start: target.selectionStart, end: target.selectionEnd }
  }

  useImperativeHandle(ref, () => ({
    insertVariable(refName: string) {
      const target = textareaRef.current?.resizableTextArea?.textArea ?? null
      const fallback = id ? (document.getElementById(id) as HTMLTextAreaElement | null) : null
      const element = target ?? fallback
      const start = element?.selectionStart ?? lastSelectionRef.current.start
      const end = element?.selectionEnd ?? lastSelectionRef.current.end
      const next = insertTemplateAtCursor(text, { start, end }, refName, 'json')
      handleChange(next.value)
      lastSelectionRef.current = { start: next.cursor, end: next.cursor }
      requestAnimationFrame(() => {
        const nextTarget = textareaRef.current?.resizableTextArea?.textArea ?? null
        if (!nextTarget) return
        nextTarget.focus()
        nextTarget.setSelectionRange(next.cursor, next.cursor)
      })
    },
  }))

  const errorId = id ? `${id}-error` : undefined
  const describedBy =
    [error ? errorId : null, ariaDescribedBy ?? null].filter(Boolean).join(' ') || undefined
  return (
    <div className="json-field">
      <Input.TextArea
        ref={textareaRef}
        id={id}
        value={text}
        onChange={(e) => handleChange(e.target.value)}
        onSelect={(e) => captureSelection(e.currentTarget)}
        onBlur={(e) => captureSelection(e.currentTarget)}
        rows={rows}
        disabled={disabled}
        spellCheck={false}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-invalid={error || ariaInvalid ? true : undefined}
        aria-describedby={describedBy}
        data-testid={testId}
        className="mono-input"
      />
      {error && (
        <p className="field-error" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  )
})
