import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Input, InputNumber, Popover, Select, Switch } from 'antd'
import type { InputRef } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { CodeOutlined, DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { Link } from 'react-router-dom'
import { api, errorMessage, isAbortError } from '../api/client'
import type { Issue, RuntimeEnvironments } from '../api/types'
import { InfoTip } from './InfoTip'
import { JsonField, type JsonFieldHandle } from './JsonField'
import { VariablePicker } from './VariablePicker'
import { insertTemplateAtCursor, type VariableGroup } from '../utils/variables'
import { isPlainObject } from '../utils/format'
import {
  applySchemaFieldChange,
  buildDefaultConfig,
  cloneJson,
  enumOptions,
  fieldMatchesKey,
  getFieldKind,
  getRequiredFields,
  getSchemaObject,
  getSchemaProperties,
  isHiddenSchemaField,
  isPasswordField,
  isRuntimeEnvironmentField,
  isRemoteSelectWidget,
  isTextareaField,
  remoteSelectEmptyLink,
  remoteSelectEmptyLinkLabel,
  remoteSelectEmptyText,
  remoteSelectOptionsUrl,
  schemaFieldHelp,
  schemaFieldLabel,
  type JsonSchema,
  type SchemaFieldKind,
} from '../utils/schema'
import {
  getCachedRuntimeEnvironments,
  isRuntimeValueAvailable,
  loadRuntimeEnvironments,
  runtimeCommandFor,
  runtimeOptionsForLanguage,
} from '../utils/runtimeEnvs'
import {
  REMOTE_SELECT_DEFAULT_EMPTY_TEXT,
  REMOTE_SELECT_UNKNOWN_NOTE,
  buildRemoteSelectOptions,
  isSafeRemotePath,
  normalizeRemoteOptions,
  type RemoteSelectOption,
} from '../utils/remoteSelect'

export interface SchemaFormProps {
  schema: Record<string, unknown>
  value: Record<string, unknown>
  onChange: (next: Record<string, unknown>) => void
  issues?: Issue[]
  idPrefix: string
  disabled?: boolean
  testIdPrefix?: string
  /** 额外隐藏的字段键（值仍保留在配置中，校验错误仍经 HiddenIssues 显示；如 Editor 由文件区承载 module_path/path） */
  hiddenFields?: readonly string[]
  /** 当前节点可引用的变量分组（上游输出、作业参数、内置变量）；首版不传则不显示插入入口 */
  variableGroups?: VariableGroup[]
}

/** 按 JSON Schema 渲染节点配置表单：properties/title/description/default/enum/required。 */
export function SchemaForm({
  schema,
  value,
  onChange,
  issues,
  idPrefix,
  disabled,
  testIdPrefix,
  hiddenFields,
  variableGroups,
}: SchemaFormProps) {
  const properties = getSchemaProperties(schema)
  const hiddenKeys = new Set(hiddenFields ?? [])
  // x-hidden: true 或调用方指定 hiddenFields 的字段不渲染，但其值保留在配置中，校验错误仍会显示出来
  const isFieldHidden = (key: string, prop: JsonSchema): boolean => hiddenKeys.has(key) || isHiddenSchemaField(prop)
  const visibleProperties = properties.filter(([key, prop]) => !isFieldHidden(key, prop))
  const hiddenProperties = properties.filter(([key, prop]) => isFieldHidden(key, prop))
  const runtimeKey =
    visibleProperties.find(([key, prop]) => isRuntimeEnvironmentField(key, prop))?.[0] ?? null
  const hasRuntimeField = runtimeKey !== null
  const [runtimeEnvs, setRuntimeEnvs] = useState<RuntimeEnvironments | null>(() => getCachedRuntimeEnvironments())
  const [runtimeLoading, setRuntimeLoading] = useState(false)
  const [runtimeError, setRuntimeError] = useState<unknown>(null)

  const loadRuntimes = useCallback(async (): Promise<void> => {
    const cached = getCachedRuntimeEnvironments()
    if (cached) {
      setRuntimeEnvs(cached)
      setRuntimeError(null)
      return
    }
    setRuntimeLoading(true)
    setRuntimeError(null)
    try {
      const envs = await loadRuntimeEnvironments()
      setRuntimeEnvs(envs)
    } catch (err) {
      setRuntimeError(err)
    } finally {
      setRuntimeLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!hasRuntimeField) return
    const cached = getCachedRuntimeEnvironments()
    if (cached) {
      setRuntimeEnvs(cached)
      return
    }
    void loadRuntimes()
  }, [hasRuntimeField, loadRuntimes])

  const hiddenIssues = hiddenProperties.flatMap(([key, prop]) =>
    (issues ?? [])
      .filter((issue) => fieldMatchesKey(issue.field, key))
      .map((issue) => ({ key, label: schemaFieldLabel(key, prop), message: issue.message })),
  )

  if (visibleProperties.length === 0) {
    if (hiddenIssues.length === 0) {
      return <div className="schema-form schema-form--empty">该节点没有可配置的字段。</div>
    }
    return (
      <div className="schema-form">
        <HiddenIssues issues={hiddenIssues} />
      </div>
    )
  }
  const required = new Set(getRequiredFields(schema))
  const base = isPlainObject(value) ? value : {}
  return (
    <div className="schema-form">
      {hiddenIssues.length > 0 && <HiddenIssues issues={hiddenIssues} />}
      {visibleProperties.map(([key, prop]) => (
        <SchemaField
          key={key}
          name={key}
          prop={prop}
          required={required.has(key)}
          value={base[key]}
          allValues={base}
          issues={issues}
          path={key}
          idPrefix={idPrefix}
          disabled={disabled}
          testIdPrefix={testIdPrefix}
          runtimeEnvs={runtimeEnvs}
          runtimeLoading={runtimeLoading}
          runtimeError={runtimeError}
          onRetryRuntime={loadRuntimes}
          variableGroups={variableGroups}
          onChange={(next) => onChange(applySchemaFieldChange(base, key, next, { resetKey: runtimeKey }))}
        />
      ))}
    </div>
  )
}

/** 隐藏字段（x-hidden）的服务端校验问题：字段不渲染，但错误不能静默丢失。 */
function HiddenIssues({ issues }: { issues: Array<{ key: string; label: string; message: string }> }) {
  return (
    <div className="schema-hidden-issues" role="alert" data-testid="schema-hidden-issues">
      <p className="schema-hidden-issues__title">以下旧配置需要先修正：</p>
      <ul className="schema-hidden-issues__list">
        {issues.map((item, index) => (
          <li key={`${item.key}-${index}`}>
            <strong>{item.label}</strong>：{item.message}
          </li>
        ))}
      </ul>
    </div>
  )
}

interface SchemaFieldProps {
  name: string
  prop: JsonSchema
  required: boolean
  value: unknown
  allValues?: Record<string, unknown>
  onChange: (next: unknown) => void
  issues?: Issue[]
  path: string
  idPrefix: string
  disabled?: boolean
  testIdPrefix?: string
  runtimeEnvs?: RuntimeEnvironments | null
  runtimeLoading?: boolean
  runtimeError?: unknown
  onRetryRuntime?: () => void
  variableGroups?: VariableGroup[]
  depth?: number
}

function lastTokenMatches(field: string | undefined, key: string): boolean {
  if (!field) return false
  const tokens = field.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
  return tokens[tokens.length - 1] === key
}

interface RemoteSelectFieldProps {
  optionsUrl?: string
  emptyText?: string
  emptyLink?: string
  emptyLinkLabel?: string
  controlId: string
  testId?: string
  label: string
  describedBy?: string
  hasError: boolean
  required: boolean
  disabled?: boolean
  value: unknown
  onChange: (next: unknown) => void
}

/**
 * 通用远程下拉（x-widget: 'remote-select'）：
 * - 按字段声明的 x-options-url 发起同源 GET（携带 cookie）加载 {items:[{value,label}]}；每次挂载/URL 变化重新拉取，
 *   不跨用户复用旧选项（用户切换/卸载挂载即清空）；
 * - 加载中/失败重试/空态（x-empty-text、x-empty-link、x-empty-link-label）均为通用展示，不写死任何业务；
 * - 当前值不在选项中时保留为禁用的「选项不可用（<原值>）」并提示，绝不静默清空。
 */
function RemoteSelectField({
  optionsUrl,
  emptyText,
  emptyLink,
  emptyLinkLabel,
  controlId,
  testId,
  label,
  describedBy,
  hasError,
  required,
  disabled,
  value,
  onChange,
}: RemoteSelectFieldProps) {
  const safeUrl = isSafeRemotePath(optionsUrl) ? optionsUrl : undefined
  const [remoteOptions, setRemoteOptions] = useState<RemoteSelectOption[]>([])
  const [loading, setLoading] = useState(Boolean(safeUrl))
  const [error, setError] = useState<unknown>(null)
  const [retryTick, setRetryTick] = useState(0)

  useEffect(() => {
    if (!safeUrl) {
      setRemoteOptions([])
      setError(null)
      setLoading(false)
      return undefined
    }
    let active = true
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    api
      .getRemoteOptions(safeUrl, controller.signal)
      .then((res) => {
        if (!active) return
        setRemoteOptions(normalizeRemoteOptions(res))
        setError(null)
      })
      .catch((err) => {
        if (!active || isAbortError(err)) return
        setError(err)
        setRemoteOptions([])
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [safeUrl, retryTick])

  const rawCurrent = typeof value === 'string' ? value : ''
  const { options, hasUnknownValue } = buildRemoteSelectOptions(remoteOptions, rawCurrent)
  const hasLoadError = error !== null && error !== undefined
  const isEmpty = !loading && !hasLoadError && remoteOptions.length === 0
  const emptyTextValue = emptyText || REMOTE_SELECT_DEFAULT_EMPTY_TEXT
  const linkTo = isSafeRemotePath(emptyLink) ? emptyLink : undefined

  return (
    <div className="schema-remote-select">
      <Select
        id={controlId}
        className="schema-control schema-remote-select__select"
        value={rawCurrent === '' ? undefined : rawCurrent}
        options={options}
        loading={loading}
        // 没有可选项时（空列表 / 加载中且无当前值）不展开下拉，避免 AntD 渲染非法空 listbox（axe: aria-required-children）
        open={options.length === 0 ? false : undefined}
        onChange={(next) => onChange(next === undefined || next === null ? undefined : next)}
        allowClear={!required && rawCurrent !== ''}
        disabled={disabled}
        placeholder={
          loading
            ? '正在加载选项…'
            : hasLoadError
              ? '选项加载失败'
              : isEmpty
                ? REMOTE_SELECT_DEFAULT_EMPTY_TEXT
                : '请选择'
        }
        showSearch
        optionFilterProp="label"
        data-testid={testId}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={hasError || undefined}
        status={hasError ? 'error' : undefined}
        notFoundContent={
          loading
            ? '正在加载选项…'
            : hasLoadError
              ? '选项加载失败'
              : isEmpty
                ? emptyTextValue
                : '没有匹配的选项'
        }
      />
      {loading && <p className="schema-field__help">正在加载选项…</p>}
      {hasLoadError && (
        <div className="schema-remote-select__error" role="alert">
          <span>选项列表加载失败，请稍后重试。</span>
          <Button size="small" onClick={() => setRetryTick((tick) => tick + 1)}>
            重试
          </Button>
          <details className="tech-details">
            <summary>技术信息（供管理员排查）</summary>
            <pre>{errorMessage(error)}</pre>
          </details>
        </div>
      )}
      {isEmpty && (
        <div className="schema-field__help schema-remote-select__empty">
          <span>{emptyTextValue}</span>
          {linkTo && (
            <Link
              to={linkTo}
              className="schema-remote-select__link"
              data-testid={testId ? `${testId}-empty-link` : undefined}
            >
              {emptyLinkLabel || '前往查看'}
            </Link>
          )}
        </div>
      )}
      {hasUnknownValue && (
        <p className="schema-remote-select__unknown" role="note" data-testid={testId ? `${testId}-unknown` : undefined}>
          {REMOTE_SELECT_UNKNOWN_NOTE}
        </p>
      )}
    </div>
  )
}

function SchemaField({
  name,
  prop,
  required,
  value,
  allValues,
  onChange,
  issues,
  path,
  idPrefix,
  disabled,
  testIdPrefix,
  runtimeEnvs,
  runtimeLoading,
  runtimeError,
  onRetryRuntime,
  variableGroups,
  depth = 0,
}: SchemaFieldProps) {
  const kind: SchemaFieldKind = getFieldKind(prop)
  const label = schemaFieldLabel(name, prop)
  const isRuntimeField = kind === 'string' && isRuntimeEnvironmentField(name, prop)
  const isRemoteField = isRemoteSelectWidget(prop)
  const placeholder = typeof prop.placeholder === 'string' ? prop.placeholder : undefined
  const controlId = `${idPrefix}-${path.replace(/[^A-Za-z0-9_-]/g, '-')}`
  const testId = testIdPrefix ? `${testIdPrefix}-${path}` : undefined
  const labelId = `${controlId}-label`
  // 字段说明只通过信息图标 Tooltip 展示；仅采用显式 x-help，description 保留为插件/agent 文档
  const helpText = schemaFieldHelp(prop as Record<string, unknown>)
  const helpId = helpText ? `${controlId}-help` : null
  const helpTip = helpText ? (
    <InfoTip
      label={label}
      help={helpText}
      className="schema-field__help-tip"
      testId={testId ? `${testId}-help` : undefined}
    />
  ) : null

  const nestedProps = kind === 'object' ? getSchemaProperties(prop) : []
  const isGroup = kind === 'object' && nestedProps.length > 0
  const matchedIssues = (issues ?? []).filter((issue) =>
    isGroup ? lastTokenMatches(issue.field, name) : fieldMatchesKey(issue.field, name),
  )
  const errorId = `${controlId}-error`

  const describedBy =
    [helpId, matchedIssues.length > 0 ? errorId : null].filter(Boolean).join(' ') || undefined

  const identifierOnlyField = name === 'entry' || name === 'module_path' || name === 'path'
  const canInsertVariables =
    !disabled &&
    !isGroup &&
    !isRuntimeField &&
    !isRemoteField &&
    Boolean(variableGroups && variableGroups.length > 0) &&
    ((kind === 'string' && !isPasswordField(prop) && !identifierOnlyField) ||
      kind === 'object' ||
      kind === 'unknown')
  const [variableOpen, setVariableOpen] = useState(false)
  const inputControlRef = useRef<InputRef>(null)
  const textAreaControlRef = useRef<TextAreaRef>(null)
  const jsonControlRef = useRef<JsonFieldHandle>(null)
  const lastSelectionRef = useRef<{ start: number; end: number } | null>(null)
  const controlElement = (): HTMLInputElement | HTMLTextAreaElement | null =>
    textAreaControlRef.current?.resizableTextArea?.textArea ?? inputControlRef.current?.input ?? null
  const rememberControlSelection = (): void => {
    const element = controlElement()
    if (!element) return
    lastSelectionRef.current = {
      start: element.selectionStart ?? element.value.length,
      end: element.selectionEnd ?? element.value.length,
    }
  }
  const handleVariableOpenChange = (next: boolean): void => {
    if (next) {
      const element = controlElement()
      if (element) {
        lastSelectionRef.current = {
          start: element.selectionStart ?? element.value.length,
          end: element.selectionEnd ?? element.value.length,
        }
      } else if (!lastSelectionRef.current) {
        const length = typeof value === 'string' ? value.length : 0
        lastSelectionRef.current = { start: length, end: length }
      }
    }
    setVariableOpen(next)
  }
  const insertVariable = (refName: string): void => {
    setVariableOpen(false)
    if (kind === 'string') {
      const current = typeof value === 'string' ? value : ''
      const element = controlElement()
      const start = element?.selectionStart ?? lastSelectionRef.current?.start ?? current.length
      const end = element?.selectionEnd ?? lastSelectionRef.current?.end ?? start
      const next = insertTemplateAtCursor(current, { start, end }, refName, 'text')
      onChange(next.value === '' ? undefined : next.value)
      lastSelectionRef.current = { start: next.cursor, end: next.cursor }
      requestAnimationFrame(() => {
        const target = controlElement()
        if (!target) return
        target.focus()
        target.setSelectionRange(next.cursor, next.cursor)
      })
      return
    }
    jsonControlRef.current?.insertVariable(refName)
  }
  const variableTrigger = canInsertVariables ? (
    <Popover
      open={variableOpen}
      onOpenChange={handleVariableOpenChange}
      trigger="click"
      placement="bottomRight"
      arrow={false}
      destroyOnHidden
      content={<VariablePicker groups={variableGroups ?? []} onPick={insertVariable} />}
    >
      <Button
        type="text"
        size="small"
        className="schema-field__variable-btn"
        icon={<CodeOutlined aria-hidden />}
        disabled={disabled}
        data-testid={testId ? `${testId}-insert-variable` : undefined}
        aria-label={`插入变量到 ${label}`}
      >
        插入变量
      </Button>
    </Popover>
  ) : null

  const labelNode = isGroup ? null : (
    <div className="schema-field__label-row">
      <label className="schema-field__label" htmlFor={controlId} id={labelId}>
        <span className="schema-field__label-text">{label}</span>
        {required && (
          <>
            <span className="schema-field__required" aria-hidden>
              *
            </span>
            <span className="sr-only">（必填）</span>
          </>
        )}
        {label !== name && (
          <span className="schema-field__key" title={path}>
            {name}
          </span>
        )}
      </label>
      {helpTip}
      {variableTrigger}
    </div>
  )

  const errorNode = matchedIssues.length > 0 && (
    <p className="field-error" id={errorId} role="alert">
      {matchedIssues.map((issue, idx) => (
        <span key={idx}>{issue.message}</span>
      ))}
    </p>
  )

  if (isGroup) {
    const nestedRequired = new Set(getRequiredFields(prop))
    const nestedValue = isPlainObject(value) ? value : {}
    const nestedVisible = nestedProps.filter(([, childProp]) => !isHiddenSchemaField(childProp))
    const nestedHiddenIssues = nestedProps
      .filter(([, childProp]) => isHiddenSchemaField(childProp))
      .flatMap(([childKey, childProp]) =>
        (issues ?? [])
          .filter((issue) => fieldMatchesKey(issue.field, childKey))
          .map((issue) => ({ key: childKey, label: schemaFieldLabel(childKey, childProp), message: issue.message })),
      )
    return (
      <fieldset className="schema-group" aria-describedby={describedBy}>
        <legend className="schema-group__legend">
          <span className="schema-field__label-text">{label}</span>
          {required && (
            <>
              <span className="schema-field__required" aria-hidden>
                *
              </span>
              <span className="sr-only">（必填）</span>
            </>
          )}
          {label !== name && <span className="schema-field__key">{name}</span>}
          {helpTip}
        </legend>
        {helpText && (
          <span id={helpId ?? undefined} className="sr-only">
            {helpText}
          </span>
        )}
        {errorNode}
        {nestedHiddenIssues.length > 0 && <HiddenIssues issues={nestedHiddenIssues} />}
        <div className="schema-group__body">
          {nestedVisible.map(([childKey, childProp]) => (
            <SchemaField
              key={childKey}
              name={childKey}
              prop={childProp}
              required={nestedRequired.has(childKey)}
              value={nestedValue[childKey]}
              allValues={allValues}
              issues={issues}
              path={`${path}.${childKey}`}
              idPrefix={idPrefix}
              disabled={disabled}
              testIdPrefix={testIdPrefix}
              runtimeEnvs={runtimeEnvs}
              runtimeLoading={runtimeLoading}
              runtimeError={runtimeError}
              onRetryRuntime={onRetryRuntime}
              variableGroups={variableGroups}
              depth={depth + 1}
              onChange={(next) => {
                const copy: Record<string, unknown> = { ...nestedValue }
                if (next === undefined) delete copy[childKey]
                else copy[childKey] = next
                onChange(copy)
              }}
            />
          ))}
        </div>
      </fieldset>
    )
  }

  let control: ReactNode
  if (kind === 'array') {
    control = (
      <ArrayField
        prop={prop}
        value={value}
        onChange={onChange}
        variableGroups={variableGroups}
        idPrefix={`${controlId}-item`}
        disabled={disabled}
        testId={testId}
        ariaLabel={label}
        ariaDescribedBy={describedBy}
        ariaInvalid={matchedIssues.length > 0}
      />
    )
  } else if (kind === 'object') {
    const objectValue = isPlainObject(value) ? value : {}
    control = (
      <JsonField
        ref={jsonControlRef}
        id={controlId}
        value={objectValue}
        onChange={onChange}
        rows={5}
        disabled={disabled}
        testId={testId}
        ariaLabel={label}
        ariaInvalid={matchedIssues.length > 0}
        requireObject
      />
    )
  } else if (kind === 'unknown') {
    // 复杂/未知 schema：以 JSON 文本编辑，合法 JSON 才回传
    control = (
      <JsonField
        ref={jsonControlRef}
        id={controlId}
        value={value ?? null}
        onChange={onChange}
        rows={4}
        disabled={disabled}
        testId={testId}
        ariaLabel={label}
        ariaInvalid={matchedIssues.length > 0}
      />
    )
  } else if (kind === 'enum') {
    const options = enumOptions(prop)
    control = (
      <Select
        id={controlId}
        className="schema-control"
        value={value === undefined || value === null ? undefined : (value as string | number)}
        options={options}
        onChange={(next) => onChange(next === undefined || next === null ? undefined : next)}
        allowClear={!required}
        disabled={disabled}
        placeholder="请选择"
        showSearch
        optionFilterProp="label"
        data-testid={testId}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={matchedIssues.length > 0 || undefined}
      />
    )
  } else if (isRemoteField) {
    control = (
      <RemoteSelectField
        optionsUrl={remoteSelectOptionsUrl(prop)}
        emptyText={remoteSelectEmptyText(prop)}
        emptyLink={remoteSelectEmptyLink(prop)}
        emptyLinkLabel={remoteSelectEmptyLinkLabel(prop)}
        controlId={controlId}
        testId={testId}
        label={label}
        describedBy={describedBy}
        hasError={matchedIssues.length > 0}
        required={required}
        disabled={disabled}
        value={value}
        onChange={onChange}
      />
    )
  } else if (isRuntimeField) {
    // 运行环境选择器：按当前语言（config.language）切换 Python / Node.js 选项列表
    const language = allValues?.language
    const rawCurrent = typeof value === 'string' ? value : ''
    const options = runtimeOptionsForLanguage(runtimeEnvs, language, rawCurrent)
    const command = runtimeCommandFor(runtimeEnvs, language, rawCurrent)
    const missingValue =
      Boolean(runtimeEnvs) && rawCurrent !== '' && !isRuntimeValueAvailable(runtimeEnvs, language, rawCurrent)
    const hasRuntimeError = runtimeError !== null && runtimeError !== undefined
    control = (
      <div className="schema-runtime">
        <div className="schema-runtime__row">
          <Select
            id={controlId}
            className="schema-control schema-runtime__select"
            value={rawCurrent}
            options={options}
            loading={runtimeLoading}
            onChange={(next) => onChange(typeof next === 'string' ? next : '')}
            disabled={disabled}
            placeholder="请选择运行环境"
            showSearch
            optionFilterProp="label"
            data-testid={testId}
            aria-label={label}
            aria-describedby={describedBy}
            aria-invalid={matchedIssues.length > 0 || undefined}
            status={matchedIssues.length > 0 ? 'error' : undefined}
            notFoundContent="没有可选的运行环境"
          />
          <InfoTip
            label="运行环境"
            help={`${command ? `当前运行命令：${command}。` : ''}留空使用默认环境；切换语言后会重置。`}
            className="schema-field__help-tip"
          />
        </div>
        {runtimeLoading && <p className="schema-field__help">正在加载运行环境…</p>}
        {hasRuntimeError && (
          <div className="schema-runtime__error" role="alert">
            <span>运行环境列表加载失败，暂时只能使用默认环境。</span>
            <Button size="small" onClick={() => onRetryRuntime?.()}>
              重试
            </Button>
            <details className="tech-details">
              <summary>技术信息</summary>
              <pre>{errorMessage(runtimeError)}</pre>
            </details>
          </div>
        )}
        {missingValue && (
          <p className="field-error" role="alert">
            当前运行环境不在这个语言的可选列表中，请重新选择。
          </p>
        )}
      </div>
    )
  } else if (kind === 'boolean') {
    control = (
      <span className="schema-switch-wrap">
        <Switch
          id={controlId}
          checked={value === true}
          onChange={(checked) => onChange(checked)}
          disabled={disabled}
          data-testid={testId}
          aria-label={label}
          aria-describedby={describedBy}
        />
        <span className="schema-switch-wrap__text">{value === true ? '是' : '否'}</span>
      </span>
    )
  } else if (kind === 'number' || kind === 'integer') {
    control = (
      <InputNumber
        id={controlId}
        className="schema-control schema-control--number"
        value={typeof value === 'number' && Number.isFinite(value) ? value : null}
        onChange={(next) => onChange(next === null || next === undefined ? undefined : Number(next))}
        disabled={disabled}
        precision={kind === 'integer' ? 0 : undefined}
        step={kind === 'integer' ? 1 : undefined}
        placeholder={placeholder ?? '请输入数字'}
        data-testid={testId}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={matchedIssues.length > 0 || undefined}
        min={typeof prop.minimum === 'number' ? prop.minimum : undefined}
        max={typeof prop.maximum === 'number' ? prop.maximum : undefined}
      />
    )
  } else if (kind === 'string' && isTextareaField(prop)) {
    control = (
      <Input.TextArea
        ref={textAreaControlRef}
        id={controlId}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
        onSelect={rememberControlSelection}
        onBlur={rememberControlSelection}
        autoSize={{ minRows: 3, maxRows: 10 }}
        disabled={disabled}
        placeholder={placeholder}
        maxLength={typeof prop.maxLength === 'number' ? prop.maxLength : undefined}
        showCount={typeof prop.maxLength === 'number'}
        data-testid={testId}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={matchedIssues.length > 0 || undefined}
      />
    )
  } else if (kind === 'string' && isPasswordField(prop)) {
    control = (
      <Input.Password
        id={controlId}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
        disabled={disabled}
        placeholder={placeholder}
        autoComplete="new-password"
        data-testid={testId}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={matchedIssues.length > 0 || undefined}
      />
    )
  } else {
    control = (
      <Input
        ref={inputControlRef}
        id={controlId}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
        onSelect={rememberControlSelection}
        onBlur={rememberControlSelection}
        disabled={disabled}
        placeholder={placeholder}
        data-testid={testId}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={matchedIssues.length > 0 || undefined}
      />
    )
  }

  return (
    <div className={`schema-field${matchedIssues.length > 0 ? ' schema-field--error' : ''}`}>
      {labelNode}
      <div className="schema-field__control">{control}</div>
      {helpText && (
        <span id={helpId ?? undefined} className="sr-only">
          {helpText}
        </span>
      )}
      {errorNode}
    </div>
  )
}

interface ArrayFieldProps {
  prop: JsonSchema
  value: unknown
  onChange: (next: unknown) => void
  variableGroups?: VariableGroup[]
  idPrefix: string
  disabled?: boolean
  testId?: string
  ariaLabel: string
  ariaDescribedBy?: string
  ariaInvalid: boolean
}

function defaultItemValue(items: JsonSchema, kind: SchemaFieldKind): unknown {
  if (Object.prototype.hasOwnProperty.call(items, 'default')) return cloneJson(items.default)
  if (kind === 'number' || kind === 'integer') return 0
  if (kind === 'boolean') return false
  if (kind === 'enum' && Array.isArray(items.enum) && items.enum.length > 0) return items.enum[0]
  return ''
}

function ArrayField({
  prop,
  value,
  onChange,
  variableGroups,
  idPrefix,
  disabled,
  testId,
  ariaLabel,
  ariaDescribedBy,
  ariaInvalid,
}: ArrayFieldProps) {
  const items = getSchemaObject(prop.items)
  const itemsKind = getFieldKind(items)
  const list = Array.isArray(value) ? value : []
  const nestedProps = itemsKind === 'object' ? getSchemaProperties(items) : []
  const hasComplexItems =
    (itemsKind === 'object' && nestedProps.length === 0) ||
    itemsKind === 'array' ||
    itemsKind === 'unknown'
  const objectItems = itemsKind === 'object' && nestedProps.length > 0

  if (hasComplexItems) {
    return (
      <JsonField
        value={list}
        onChange={onChange}
        rows={4}
        disabled={disabled}
        testId={testId}
        ariaLabel={ariaLabel}
        ariaInvalid={ariaInvalid}
        requireArray
      />
    )
  }

  const updateAt = (index: number, next: unknown): void => {
    const copy = list.slice()
    copy[index] = next
    onChange(copy)
  }
  const removeAt = (index: number): void => {
    const copy = list.slice()
    copy.splice(index, 1)
    onChange(copy)
  }
  const addItem = (): void => {
    if (objectItems) onChange([...list, buildDefaultConfig(items)])
    else onChange([...list, defaultItemValue(items, itemsKind)])
  }

  return (
    <div
      className="array-field"
      role="group"
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      data-testid={testId}
    >
      {list.length === 0 && <div className="array-field__empty">暂无项</div>}
      {list.map((item, index) => {
        const itemId = `${idPrefix}-${index}`
        if (objectItems) {
          return (
            <div className="array-field__row array-field__row--object" key={index}>
              <div className="array-field__index" aria-hidden>
                {index + 1}
              </div>
              <div className="array-field__object">
                <SchemaForm
                  schema={items}
                  value={isPlainObject(item) ? item : {}}
                  onChange={(next) => updateAt(index, next)}
                  idPrefix={itemId}
                  disabled={disabled}
                  testIdPrefix={testId}
                  variableGroups={variableGroups}
                />
              </div>
              <Button
                type="text"
                danger
                size="small"
                icon={<DeleteOutlined />}
                onClick={() => removeAt(index)}
                disabled={disabled}
                aria-label={`删除第 ${index + 1} 项`}
                title={`删除第 ${index + 1} 项`}
              />
            </div>
          )
        }
        let itemControl: ReactNode
        if (itemsKind === 'enum') {
          const options = enumOptions(items)
          itemControl = (
            <Select
              className="schema-control"
              value={item === undefined || item === null ? undefined : (item as string | number)}
              options={options}
              onChange={(next) => updateAt(index, next as unknown)}
              disabled={disabled}
              placeholder="请选择"
              aria-label={`${ariaLabel} 第 ${index + 1} 项`}
              data-testid={testId ? `${testId}-${index}` : undefined}
            />
          )
        } else if (itemsKind === 'number' || itemsKind === 'integer') {
          itemControl = (
            <InputNumber
              className="schema-control schema-control--number"
              value={typeof item === 'number' ? item : null}
              onChange={(next) =>
                updateAt(index, next === null || next === undefined ? 0 : Number(next))
              }
              precision={itemsKind === 'integer' ? 0 : undefined}
              disabled={disabled}
              aria-label={`${ariaLabel} 第 ${index + 1} 项`}
              data-testid={testId ? `${testId}-${index}` : undefined}
            />
          )
        } else if (itemsKind === 'boolean') {
          itemControl = (
            <Switch
              checked={item === true}
              onChange={(checked) => updateAt(index, checked)}
              disabled={disabled}
              aria-label={`${ariaLabel} 第 ${index + 1} 项`}
              data-testid={testId ? `${testId}-${index}` : undefined}
            />
          )
        } else {
          itemControl = (
            <Input
              value={typeof item === 'string' ? item : ''}
              onChange={(e) => updateAt(index, e.target.value)}
              disabled={disabled}
              placeholder={typeof items.placeholder === 'string' ? items.placeholder : undefined}
              aria-label={`${ariaLabel} 第 ${index + 1} 项`}
              data-testid={testId ? `${testId}-${index}` : undefined}
            />
          )
        }
        return (
          <div className="array-field__row" key={index}>
            <div className="array-field__item">{itemControl}</div>
            <Button
              type="text"
              danger
              size="small"
              icon={<DeleteOutlined />}
              onClick={() => removeAt(index)}
              disabled={disabled}
              aria-label={`删除第 ${index + 1} 项`}
              title={`删除第 ${index + 1} 项`}
            />
          </div>
        )
      })}
      <Button
        type="dashed"
        size="small"
        icon={<PlusOutlined />}
        onClick={addItem}
        disabled={disabled}
        data-testid={testId ? `${testId}-add` : undefined}
      >
        添加一项
      </Button>
    </div>
  )
}
