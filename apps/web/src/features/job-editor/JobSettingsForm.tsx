import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AutoComplete, Button, Checkbox, DatePicker, Input, InputNumber, Select, Segmented, Switch } from 'antd'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import dayjs from 'dayjs'
import type { HookEvent, HookSpec, JobDraft, JobVariableType, NodeTypeInfo, ScheduleKind, ScheduleSpec } from '../../api/types'
import { InfoTip } from '../../components/InfoTip'
import { JsonField } from '../../components/JsonField'
import { SchemaForm } from '../../components/SchemaForm'
import { formatInterval, schedulesSummary } from '../../utils/format'
import {
  changeHookType,
  defaultHookTypeCode,
  hookNodeTypes,
  hookTypeOptions,
} from '../../utils/nodeScopes'
import {
  CRON_PRESETS,
  formatCronRunTime,
  isValidTimezone,
  previewCronRuns,
  validateCronExpression,
} from '../../utils/cron'
import {
  buildVariableRows,
  defaultValueForType,
  newVariableRow,
  serializeJobVariables,
  validateVariableRows,
  VARIABLE_TYPE_OPTIONS,
  type JobVariableRow,
} from '../../utils/jobVariables'

export interface JobSettingsFormProps {
  draft: JobDraft
  nodeTypes: NodeTypeInfo[]
  readOnly: boolean
  onChange: (updater: (draft: JobDraft) => JobDraft) => void
  onInvalidChange: (invalid: boolean) => void
}

const DEFAULT_TIMEZONE = 'Asia/Shanghai'

const SCHEDULE_OPTIONS: Array<{ label: string; value: ScheduleKind }> = [
  { label: '手动运行', value: 'manual' },
  { label: 'Cron 定时', value: 'cron' },
  { label: '固定间隔', value: 'interval' },
  { label: '指定日期', value: 'date' },
]

const TIMEZONE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'Asia/Shanghai', label: '北京时间（Asia/Shanghai）' },
  { value: 'UTC', label: '世界标准时间（UTC）' },
  { value: 'Asia/Tokyo', label: '东京时间（Asia/Tokyo）' },
  { value: 'Asia/Singapore', label: '新加坡时间（Asia/Singapore）' },
  { value: 'Europe/London', label: '伦敦时间（Europe/London）' },
  { value: 'America/New_York', label: '纽约时间（America/New_York）' },
]

function switchScheduleKind(current: ScheduleSpec, next: ScheduleKind): ScheduleSpec {
  if (current.kind === next) return current
  const timezone = current.timezone || DEFAULT_TIMEZONE
  switch (next) {
    case 'manual':
      return { kind: 'manual', timezone }
    case 'cron':
      return { kind: 'cron', cron: '0 8 * * *', timezone, misfireGraceSeconds: 300, coalesce: true }
    case 'interval':
      return { kind: 'interval', intervalSeconds: 3600, timezone, misfireGraceSeconds: 300, coalesce: true }
    case 'date':
      return { kind: 'date', runDate: dayjs().format('YYYY-MM-DD'), timezone }
  }
}

export function JobSettingsForm({
  draft,
  nodeTypes,
  readOnly,
  onChange,
  onInvalidChange,
}: JobSettingsFormProps) {
  const invalidKeysRef = useRef<Set<string>>(new Set())
  const onInvalidRef = useRef(onInvalidChange)
  onInvalidRef.current = onInvalidChange
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const reportInvalid = useCallback((key: string, invalid: boolean) => {
    if (invalid) invalidKeysRef.current.add(key)
    else invalidKeysRef.current.delete(key)
    onInvalidRef.current(invalidKeysRef.current.size > 0)
  }, [])

  const patch = (partial: Partial<JobDraft>): void => {
    onChangeRef.current((d) => ({ ...d, ...partial }))
  }

  const schedules = draft.schedules.length > 0 ? draft.schedules : [draft.schedule]
  const concurrency = draft.concurrency
  const timezone = (schedules[0]?.timezone ?? DEFAULT_TIMEZONE).trim()
  const timezoneMissing = !timezone
  const timezoneInvalid = !timezoneMissing && !isValidTimezone(timezone)
  const scheduleRowErrors = schedules.map((schedule) => {
    const rowTz = schedule.timezone.trim()
    const cronValidation =
      schedule.kind === 'cron' ? validateCronExpression(schedule.cron, rowTz) : null
    return { cronError: cronValidation && !cronValidation.valid ? cronValidation.error : null }
  })
  const anyCronInvalid = scheduleRowErrors.some((row) => row.cronError !== null)
  const timezoneOptions = TIMEZONE_OPTIONS.some((o) => o.value === schedules[0]?.timezone)
    ? TIMEZONE_OPTIONS
    : [
        ...TIMEZONE_OPTIONS,
        ...(schedules[0]?.timezone ? [{ value: schedules[0].timezone, label: schedules[0].timezone }] : []),
      ]

  const updateSchedules = (next: ScheduleSpec[]): void => {
    const normalized = next.length > 0 ? next : [{ kind: 'manual' as const, timezone: DEFAULT_TIMEZONE }]
    patch({ schedules: normalized, schedule: normalized[0]! })
  }
  const updateScheduleAt = (index: number, next: ScheduleSpec): void => {
    updateSchedules(schedules.map((schedule, i) => (i === index ? next : schedule)))
  }
  const removeScheduleAt = (index: number): void => {
    updateSchedules(schedules.filter((_, i) => i !== index))
  }
  const addSchedule = (): void => {
    const rowTz = schedules[0]?.timezone || DEFAULT_TIMEZONE
    if (schedules.length === 1 && schedules[0]?.kind === 'manual') {
      updateSchedules([
        { kind: 'cron', cron: '0 8 * * *', timezone: rowTz, misfireGraceSeconds: 300, coalesce: true },
      ])
      return
    }
    updateSchedules([
      ...schedules,
      { kind: 'cron', cron: '0 8 * * *', timezone: rowTz, misfireGraceSeconds: 300, coalesce: true },
    ])
  }
  const updateTimezone = (value: string): void => {
    updateSchedules(schedules.map((schedule) => ({ ...schedule, timezone: value })))
  }

  // Cron 表达式/时区不合法时阻止保存、检查、发布与运行（与 JSON 参数/动作的非法校验共用同一通道）
  useEffect(() => {
    reportInvalid('schedule-cron', anyCronInvalid)
    reportInvalid('schedule-timezone', timezoneMissing || timezoneInvalid)
  }, [anyCronInvalid, timezoneMissing, timezoneInvalid, reportInvalid])

  const hooks = draft.graph.hooks
  const selectableHookTypes = hookNodeTypes(nodeTypes)
  const selectableHookOptions = hookTypeOptions(nodeTypes)
  const updateHooks = (next: HookSpec[]): void => {
    onChange((d) => ({ ...d, graph: { ...d.graph, hooks: next } }))
  }
  const addHook = (): void => {
    const firstType = defaultHookTypeCode(nodeTypes)
    if (!firstType) return
    updateHooks([...hooks, { event: 'on_failure', typeCode: firstType, config: {}, title: '' }])
  }
  const removeHook = (index: number): void => {
    const next = hooks.slice()
    next.splice(index, 1)
    updateHooks(next)
  }
  const updateHook = (index: number, partial: Partial<HookSpec>): void => {
    const next = hooks.map((hook, i) => (i === index ? { ...hook, ...partial } : hook))
    updateHooks(next)
  }
  const updateHookType = (index: number, typeCode: string): void => {
    updateHooks(hooks.map((hook, i) => (i === index ? changeHookType(hook, typeCode) : hook)))
  }

  /* ------------------------------ 作业变量 ------------------------------ */
  const [variableRows, setVariableRows] = useState<JobVariableRow[]>(() => buildVariableRows(draft))
  const lastCommittedVariablesRef = useRef(
    JSON.stringify({
      defaultParams: draft.defaultParams ?? {},
      variableDefs: draft.variableDefs ?? [],
    }),
  )
  const variableErrors = useMemo(
    () => validateVariableRows(variableRows, { reservedKeys: draft.graph.nodes.map((n) => n.nodeKey) }),
    [variableRows, draft.graph.nodes],
  )
  const variablesInvalid = Object.keys(variableErrors).length > 0

  useEffect(() => {
    reportInvalid('jobVariables', variablesInvalid)
    return () => reportInvalid('jobVariables', false)
  }, [variablesInvalid, reportInvalid])

  // 外部草稿变化（保存返回/回滚修订/切换作业）时同步变量行；自身提交的回写不重置本地行。
  useEffect(() => {
    const incoming = JSON.stringify({
      defaultParams: draft.defaultParams ?? {},
      variableDefs: draft.variableDefs ?? [],
    })
    if (incoming === lastCommittedVariablesRef.current) return
    lastCommittedVariablesRef.current = incoming
    setVariableRows(buildVariableRows(draft))
  }, [draft.defaultParams, draft.variableDefs])

  const commitVariableRows = (next: JobVariableRow[]): void => {
    setVariableRows(next)
    const serialized = serializeJobVariables(next)
    const commit = {
      defaultParams: serialized.defaultParams,
      variableDefs: serialized.variableDefs,
    }
    lastCommittedVariablesRef.current = JSON.stringify(commit)
    patch(commit)
  }
  const updateVariableRow = (index: number, partial: Partial<JobVariableRow>): void => {
    const next = variableRows.map((row, i) => {
      if (i !== index) return row
      const merged = { ...row, ...partial, declared: true }
      // 密钥引用/敏感变量任何编辑都强制清除默认值，确保序列化时不写回明文
      if (merged.secret || merged.secretRef !== '') {
        return { ...merged, hasDefault: false, value: undefined }
      }
      return merged
    })
    commitVariableRows(next)
  }
  const handleSecretRefChange = (index: number, value: string): void => {
    const hasRef = value !== ''
    // 设置 secretRef 即敏感变量：强制 type=string、不设默认值并清除默认值；
    // 清空 secretRef 则恢复为普通变量（不保留旧默认值，由用户重新选择是否设置默认值）。
    updateVariableRow(
      index,
      hasRef
        ? { secretRef: value, secret: true, type: 'string', hasDefault: false, value: undefined }
        : { secretRef: '', secret: false, hasDefault: false, value: undefined },
    )
  }
  const clearLegacySecretFlag = (index: number): void => {
    // 旧 secret=true 且无 secretRef 的行：允许显式改为普通变量（保留其旧默认值供查看/编辑）
    updateVariableRow(index, { secret: false, secretRef: '' })
  }
  const addVariableRow = (): void => {
    setVariableRows([...variableRows, newVariableRow()])
  }
  const removeVariableRow = (index: number): void => {
    // 索引会前移，清掉 JSON 校验状态后由仍挂载的 JsonField 重新上报
    invalidKeysRef.current = new Set(
      [...invalidKeysRef.current].filter((key) => !key.startsWith('variable-json-')),
    )
    onInvalidRef.current(invalidKeysRef.current.size > 0)
    commitVariableRows(variableRows.filter((_, i) => i !== index))
  }

  return (
    <div className="settings-form">
      {readOnly && (
        <div className="inline-note" role="note">
          当前角色仅可查看，不能修改。
        </div>
      )}

      <section className="settings-section" aria-label="基本信息">
        <h2 className="settings-section__title">基本信息</h2>
        <div className="form-field">
          <label className="form-field__label" htmlFor="settings-name">
            作业名称 <span className="required-mark" aria-hidden>*</span>
            <span className="sr-only">（必填）</span>
          </label>
          <Input
            id="settings-name"
            value={draft.name}
            onChange={(e) => patch({ name: e.target.value })}
            disabled={readOnly}
            status={draft.name.trim() ? undefined : 'error'}
            maxLength={120}
            data-testid="settings-name"
          />
          {!draft.name.trim() && <p className="field-error">请填写作业名称。</p>}
        </div>
        <div className="form-field">
          <label className="form-field__label" htmlFor="settings-description">
            描述
          </label>
          <Input.TextArea
            id="settings-description"
            value={draft.description}
            onChange={(e) => patch({ description: e.target.value })}
            autoSize={{ minRows: 2, maxRows: 5 }}
            disabled={readOnly}
            maxLength={500}
            showCount
            data-testid="settings-description"
          />
        </div>
        <div className="form-grid">
          <div className="form-field">
            <label className="form-field__label" htmlFor="settings-group">
              分组
            </label>
            <Input
              id="settings-group"
              value={draft.group}
              onChange={(e) => patch({ group: e.target.value })}
              disabled={readOnly}
              maxLength={60}
              data-testid="settings-group"
            />
          </div>
          <div className="form-field">
            <label className="form-field__label" htmlFor="settings-owner">
              负责人
            </label>
            <Input
              id="settings-owner"
              value={draft.owner}
              onChange={(e) => patch({ owner: e.target.value })}
              disabled={readOnly}
              maxLength={60}
              data-testid="settings-owner"
            />
          </div>
        </div>
        <div className="form-field">
          <label className="form-field__label" htmlFor="settings-tags">
            标签
          </label>
          <Select
            id="settings-tags"
            mode="tags"
            value={draft.tags}
            onChange={(value: string[]) => patch({ tags: value })}
            disabled={readOnly}
            tokenSeparators={[',', '，']}
            placeholder="输入后按回车添加标签"
            className="full-width"
            open={readOnly ? false : undefined}
            data-testid="settings-tags"
            aria-label="标签"
          />
        </div>
      </section>

      <section className="settings-section" aria-label="运行时间">
        <div className="settings-section__head">
          <h2 className="settings-section__title">运行时间</h2>
          <InfoTip
            label="运行安排"
            testId="settings-schedule-help"
            help={`当前运行安排：${schedulesSummary(schedules)}。多个排期共用作业参数，同一触发时刻只运行一次。启用作业后按此安排自动运行；停用只暂停自动运行，仍可手动运行或由外部触发。`}
          />
          {!readOnly && (
            <Button
              size="small"
              icon={<PlusOutlined />}
              onClick={addSchedule}
              data-testid="settings-schedule-add"
            >
              添加排期
            </Button>
          )}
        </div>
        {schedules.length === 1 && schedules[0]?.kind === 'manual' ? (
          <div className="form-field" data-testid="settings-schedule-kind">
            <span className="form-field__label" id="settings-schedule-kind-label">
              运行方式
            </span>
            <Segmented<ScheduleKind>
              options={SCHEDULE_OPTIONS}
              value="manual"
              onChange={(value) => updateScheduleAt(0, switchScheduleKind(schedules[0]!, value))}
              disabled={readOnly}
              aria-labelledby="settings-schedule-kind-label"
              block
            />
            <p className="hint-text">当前仅手动运行或外部触发；如需定时自动运行，可切换运行方式或点击「添加排期」。</p>
          </div>
        ) : (
          <div className="hook-list">
            {schedules.map((schedule, index) => {
              const rowTz = schedule.timezone.trim()
              const rowTzMissing = !rowTz
              const rowTzInvalid = !rowTzMissing && !isValidTimezone(rowTz)
              const rowCronError = scheduleRowErrors[index]?.cronError ?? null
              const rowCronInvalid = rowCronError !== null
              const isPresetCron =
                schedule.kind === 'cron' &&
                CRON_PRESETS.some((preset) => preset.value === schedule.cron.trim())
              const rowCronPreview =
                schedule.kind === 'cron' && !rowCronInvalid && !rowTzMissing && !rowTzInvalid
                  ? previewCronRuns(schedule.cron, rowTz, 3)
                  : []
              const idSuffix = index === 0 ? '' : `-${index}`
              const kindOptions =
                schedules.length > 1
                  ? SCHEDULE_OPTIONS.filter((option) => option.value !== 'manual')
                  : SCHEDULE_OPTIONS
              return (
                <div className="hook-card" key={index} data-testid={`settings-schedule-${index}`}>
                  <div className="hook-card__head">
                    <h3 className="hook-card__title">排期 {index + 1}</h3>
                    {!readOnly && schedules.length > 1 && (
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() => removeScheduleAt(index)}
                        aria-label={`移除排期 ${index + 1}`}
                        data-testid={`settings-schedule-remove-${index}`}
                      >
                        移除
                      </Button>
                    )}
                  </div>
                  <div className="form-field" data-testid={`settings-schedule-kind-${index}`}>
                    <span className="form-field__label" id={`settings-schedule-kind-label-${index}`}>
                      运行方式
                    </span>
                    <Segmented<ScheduleKind>
                      options={kindOptions}
                      value={schedule.kind === 'manual' ? 'cron' : schedule.kind}
                      onChange={(value) => updateScheduleAt(index, switchScheduleKind(schedule, value))}
                      disabled={readOnly}
                      aria-labelledby={`settings-schedule-kind-label-${index}`}
                      block
                    />
                  </div>
                  {schedule.kind === 'cron' && (
                    <>
                      <div className="form-field">
                        <label className="form-field__label" htmlFor={`settings-cron-preset${idSuffix}`}>
                          快捷填写
                        </label>
                        <Select
                          id={`settings-cron-preset${idSuffix}`}
                          className="full-width"
                          value={isPresetCron ? schedule.cron.trim() : undefined}
                          placeholder="选择常用时间"
                          onChange={(value: string) => {
                            if (typeof value === 'string' && value) updateScheduleAt(index, { ...schedule, cron: value })
                          }}
                          disabled={readOnly}
                          options={CRON_PRESETS}
                          data-testid={`settings-cron-preset${idSuffix}`}
                        />
                      </div>
                      <div className="form-field">
                        <div className="form-field__label-row">
                          <label className="form-field__label" htmlFor={`settings-cron${idSuffix}`}>
                            Cron 表达式 <span className="required-mark" aria-hidden>*</span>
                          </label>
                          <InfoTip
                            label="Cron 表达式"
                            testId={`settings-cron-help${idSuffix}`}
                            help="常用 5 段：分 时 日 月 周，例如 0 8 * * * 表示每天 08:00；也支持 6 段（含秒）。按所选时区计算。"
                          />
                        </div>
                        <Input
                          id={`settings-cron${idSuffix}`}
                          value={schedule.cron}
                          onChange={(e) => updateScheduleAt(index, { ...schedule, cron: e.target.value })}
                          disabled={readOnly}
                          placeholder="例如 0 8 * * *"
                          spellCheck={false}
                          className="mono-input"
                          status={rowCronInvalid ? 'error' : undefined}
                          aria-invalid={rowCronInvalid || undefined}
                          aria-describedby={rowCronInvalid ? `settings-cron-error${idSuffix}` : undefined}
                          data-testid={`settings-cron${idSuffix}`}
                        />
                        {rowCronError && (
                          <p
                            className="field-error"
                            id={`settings-cron-error${idSuffix}`}
                            role="alert"
                            data-testid={`settings-cron-error${idSuffix}`}
                          >
                            {rowCronError}
                          </p>
                        )}
                        {rowCronPreview.length > 0 && (
                          <div className="cron-preview" data-testid={`settings-cron-preview${idSuffix}`}>
                            <span className="cron-preview__label">
                              接下来 {rowCronPreview.length} 次运行（{schedule.timezone}）：
                            </span>
                            <ul className="cron-preview__list">
                              {rowCronPreview.map((date) => (
                                <li key={date.toISOString()}>{formatCronRunTime(date, schedule.timezone)}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                  {schedule.kind === 'interval' && (
                    <div className="form-field">
                      <div className="form-field__label-row">
                        <label className="form-field__label" htmlFor={`settings-interval${idSuffix}`}>
                          运行间隔 <span className="required-mark" aria-hidden>*</span>
                        </label>
                        <InfoTip
                          label="运行间隔"
                          testId={`settings-interval-help${idSuffix}`}
                          help={`约每 ${formatInterval(schedule.intervalSeconds)} 运行一次；间隔需大于 0 秒。`}
                        />
                      </div>
                      <InputNumber
                        id={`settings-interval${idSuffix}`}
                        className="full-width"
                        min={1}
                        step={60}
                        value={schedule.intervalSeconds}
                        onChange={(value) =>
                          updateScheduleAt(index, {
                            ...schedule,
                            intervalSeconds: typeof value === 'number' ? value : 0,
                          })
                        }
                        disabled={readOnly}
                        suffix="秒"
                        status={schedule.intervalSeconds <= 0 ? 'error' : undefined}
                        data-testid={`settings-interval${idSuffix}`}
                      />
                      {schedule.intervalSeconds <= 0 && (
                        <p className="field-error" role="alert">
                          间隔需大于 0 秒。
                        </p>
                      )}
                    </div>
                  )}
                  {schedule.kind === 'date' && (
                    <div className="form-field">
                      <div className="form-field__label-row">
                        <label className="form-field__label" htmlFor={`settings-run-date${idSuffix}`}>
                          运行日期 <span className="required-mark" aria-hidden>*</span>
                        </label>
                        <InfoTip
                          label="运行日期"
                          testId={`settings-run-date-help${idSuffix}`}
                          help="当天 09:00（按所选时区）运行一次。"
                        />
                      </div>
                      <DatePicker
                        id={`settings-run-date${idSuffix}`}
                        className="full-width"
                        value={dayjs(schedule.runDate).isValid() ? dayjs(schedule.runDate) : null}
                        onChange={(date) =>
                          updateScheduleAt(index, { ...schedule, runDate: date ? date.format('YYYY-MM-DD') : '' })
                        }
                        disabled={readOnly}
                        format="YYYY-MM-DD"
                        placeholder="请选择运行日期"
                        allowClear={false}
                        data-testid={`settings-run-date${idSuffix}`}
                      />
                    </div>
                  )}
                  {(schedule.kind === 'cron' || schedule.kind === 'interval') && (
                    <div className="form-grid">
                      <div className="form-field">
                        <div className="form-field__label-row">
                          <label className="form-field__label" htmlFor={`settings-misfire${idSuffix}`}>
                            补跑时限
                          </label>
                          <InfoTip
                            label="补跑时限"
                            testId={`settings-misfire-help${idSuffix}`}
                            help="服务不可用期间错过的运行，恢复后多久内会补跑。"
                          />
                        </div>
                        <InputNumber
                          id={`settings-misfire${idSuffix}`}
                          className="full-width"
                          min={0}
                          step={60}
                          value={schedule.misfireGraceSeconds}
                          onChange={(value) =>
                            updateScheduleAt(index, {
                              ...schedule,
                              misfireGraceSeconds: typeof value === 'number' ? value : 0,
                            })
                          }
                          disabled={readOnly}
                          suffix="秒"
                          data-testid={`settings-misfire${idSuffix}`}
                        />
                      </div>
                      <div className="form-field">
                        <span className="form-field__label">错过多次</span>
                        <label className="switch-field" htmlFor={`settings-coalesce${idSuffix}`}>
                          <Switch
                            id={`settings-coalesce${idSuffix}`}
                            checked={schedule.coalesce}
                            onChange={(checked) => updateScheduleAt(index, { ...schedule, coalesce: checked })}
                            disabled={readOnly}
                            data-testid={`settings-coalesce${idSuffix}`}
                          />
                          <span>服务恢复后，多次错过只补跑一次</span>
                        </label>
                        <InfoTip
                          label="错过多次只补跑一次"
                          testId={`settings-coalesce-help${idSuffix}`}
                          help="开启后，服务恢复时如果已经错过多次运行，只补跑一次；关闭则按同时运行规则逐次补上。"
                        />
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        <div className="form-grid">
          <div className="form-field">
            <div className="form-field__label-row">
              <label className="form-field__label" htmlFor="settings-timezone">
                时区 <span className="required-mark" aria-hidden>*</span>
              </label>
              <InfoTip label="时区" help="通常选北京时间即可；也可以输入其他时区名称，如 America/New_York。多组排期共用同一时区。" />
            </div>
            <AutoComplete
              id="settings-timezone"
              className="full-width"
              value={schedules[0]?.timezone ?? ''}
              onChange={(value: string) => updateTimezone(value)}
              disabled={readOnly}
              options={timezoneOptions}
              placeholder="请选择时区"
              filterOption={(input, option) =>
                String(option?.label ?? '').toLowerCase().includes(input.toLowerCase()) ||
                String(option?.value ?? '').toLowerCase().includes(input.toLowerCase())
              }
              data-testid="settings-timezone"
              aria-label="时区"
              status={timezoneMissing || timezoneInvalid ? 'error' : undefined}
            />
            {(timezoneMissing || timezoneInvalid) && (
              <p className="field-error" role="alert" data-testid="settings-timezone-error">
                {timezoneMissing ? '请选择时区。' : '时区格式不正确，请填写如 Asia/Shanghai 的时区名称。'}
              </p>
            )}
          </div>
        </div>
        <p className="hint-text" data-testid="settings-schedule-shared-note">
          多组排期共用本作业的参数与运行配置；多个排期在同一时刻触发时只运行一次。
        </p>
      </section>

      <section className="settings-section" aria-label="并发与超时">
        <h2 className="settings-section__title">并发与超时</h2>
        <div className="form-field">
          <div className="form-field__label-row">
            <label className="form-field__label" htmlFor="settings-concurrency-policy">
              同一作业重叠运行
            </label>
            <InfoTip
              label="同一作业重叠运行"
              help="同一作业多次到点时按这里处理；不同作业之间互不影响。"
            />
          </div>
          <Select
            id="settings-concurrency-policy"
            value={concurrency.policy}
            onChange={(value) => patch({ concurrency: { ...concurrency, policy: value } })}
            disabled={readOnly}
            className="full-width"
            options={[
              { value: 'allow', label: '允许同时运行' },
              { value: 'skip', label: '跳过本次' },
              { value: 'queue', label: '排队等待' },
            ]}
            data-testid="settings-concurrency-policy"
          />
        </div>
        <div className="form-grid">
          <div className="form-field">
            <div className="form-field__label-row">
              <label className="form-field__label" htmlFor="settings-queue-limit">
                最多排队数量
              </label>
              <InfoTip
                label="最多排队数量"
                help={
                  concurrency.policy === 'queue'
                    ? '排队的运行超过这个数量时，新的一次会被跳过。'
                    : '仅选择「排队等待」时生效。'
                }
              />
            </div>
            <InputNumber
              id="settings-queue-limit"
              className="full-width"
              min={1}
              value={concurrency.queueLimit}
              onChange={(value) =>
                patch({
                  concurrency: { ...concurrency, queueLimit: typeof value === 'number' ? value : 0 },
                })
              }
              disabled={readOnly || concurrency.policy !== 'queue'}
              suffix="个"
              data-testid="settings-queue-limit"
            />
          </div>
          <div className="form-field">
            <div className="form-field__label-row">
              <label className="form-field__label" htmlFor="settings-max-parallel">
                最多同时执行的节点数
              </label>
              <InfoTip label="最多同时执行的节点数" help="一次运行中最多有几个节点同时执行，至少为 1。" />
            </div>
            <InputNumber
              id="settings-max-parallel"
              className="full-width"
              min={1}
              value={concurrency.maxParallelNodes}
              onChange={(value) =>
                patch({
                  concurrency: {
                    ...concurrency,
                    maxParallelNodes: typeof value === 'number' ? value : 0,
                  },
                })
              }
              disabled={readOnly}
              suffix="个"
              data-testid="settings-max-parallel"
            />
          </div>
          <div className="form-field">
            <div className="form-field__label-row">
              <label className="form-field__label" htmlFor="settings-retry-num">
                失败默认重试次数
              </label>
              <InfoTip label="失败默认重试次数" help="失败后自动重试的次数，0 表示不重试（检查时会给出提醒）。" />
            </div>
            <InputNumber
              id="settings-retry-num"
              className="full-width"
              min={0}
              precision={0}
              value={draft.retryNum}
              onChange={(value) => patch({ retryNum: typeof value === 'number' ? value : 0 })}
              disabled={readOnly}
              suffix="次"
              data-testid="settings-retry-num"
            />
          </div>
          <div className="form-field">
            <div className="form-field__label-row">
              <label className="form-field__label" htmlFor="settings-node-timeout">
                节点默认超时时间
              </label>
              <InfoTip label="节点默认超时时间" help="超过后该节点失败；可在单个节点里覆盖。" />
            </div>
            <InputNumber
              id="settings-node-timeout"
              className="full-width"
              min={1}
              value={draft.nodeTimeoutSeconds}
              onChange={(value) =>
                patch({ nodeTimeoutSeconds: typeof value === 'number' ? value : 0 })
              }
              disabled={readOnly}
              suffix="秒"
              data-testid="settings-node-timeout"
            />
          </div>
          <div className="form-field">
            <div className="form-field__label-row">
              <label className="form-field__label" htmlFor="settings-run-timeout">
                整次运行超时时间
              </label>
              <InfoTip label="整次运行超时时间" help="超过后停止本次运行。" />
            </div>
            <InputNumber
              id="settings-run-timeout"
              className="full-width"
              min={1}
              value={draft.runTimeoutSeconds}
              onChange={(value) =>
                patch({ runTimeoutSeconds: typeof value === 'number' ? value : 0 })
              }
              disabled={readOnly}
              suffix="秒"
              data-testid="settings-run-timeout"
            />
          </div>
        </div>
      </section>

      <section className="settings-section" aria-label="作业变量" data-testid="settings-variables-section">
        <div className="settings-section__head">
          <h2 className="settings-section__title">作业变量</h2>
          <InfoTip
            label="作业变量"
            testId="settings-variables-help"
            help="声明作业变量（名称、类型、必填、密钥引用、说明）并设置默认值；在节点配置中用 ${params.变量名} 引用。敏感值请使用密钥引用（secretRef）：值由服务端 secrets（环境变量/内存）注入，草稿、修订与 API 不落明文，也不能设默认值。"
          />
        </div>
        <p className="settings-section__desc">
          旧的运行参数会自动显示为变量并按值推断类型；可用 ${'${params.变量名}'} 或 ${'${变量名}'} 引用。
          敏感值请使用密钥引用（secretRef）：值来自服务端 secrets（env/内存），草稿、修订与 API 不落明文；普通变量默认值不要存放真实密钥。
        </p>
        {variableRows.length === 0 ? (
          <p className="hint-text variables-empty" data-testid="settings-variables-empty">
            尚未声明变量。旧的运行参数会自动显示在这里。
          </p>
        ) : (
          <div className="variable-list" data-testid="settings-variables">
            {variableRows.map((row, index) => {
              const error = variableErrors[index]
              const keyErrorId = `settings-variable-key-error-${index}`
              const valueErrorId = `settings-variable-value-error-${index}`
              const secretRefErrorId = `settings-variable-secret-ref-error-${index}`
              const hasSecretRef = row.secretRef !== ''
              const isSecret = row.secret || hasSecretRef
              return (
                <div className="variable-row" key={index} data-testid={`settings-variable-row-${index}`}>
                  <div className="variable-row__head">
                    <div className="variable-row__title">
                      <span>变量 {index + 1}</span>
                      {!row.declared && <span className="variable-picker__tag">旧参数</span>}
                    </div>
                    {!readOnly && (
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() => removeVariableRow(index)}
                        aria-label={`删除变量 ${row.key || index + 1}`}
                        data-testid={`settings-variable-remove-${index}`}
                      >
                        删除
                      </Button>
                    )}
                  </div>
                  <div className="variable-row__grid">
                    <div className="variable-row__field">
                      <label className="variable-row__field-label" htmlFor={`settings-variable-key-${index}`}>
                        变量名
                      </label>
                      <Input
                        id={`settings-variable-key-${index}`}
                        value={row.key}
                        onChange={(e) => updateVariableRow(index, { key: e.target.value })}
                        disabled={readOnly}
                        placeholder="例如 api_key"
                        spellCheck={false}
                        className="mono-input"
                        status={error?.key ? 'error' : undefined}
                        aria-invalid={error?.key ? true : undefined}
                        aria-describedby={error?.key ? keyErrorId : undefined}
                        data-testid={`settings-variable-key-${index}`}
                      />
                    </div>
                    <div className="variable-row__field">
                      <label className="variable-row__field-label" htmlFor={`settings-variable-type-${index}`}>
                        类型
                      </label>
                      <Select<JobVariableType>
                        id={`settings-variable-type-${index}`}
                        className="full-width"
                        value={row.type}
                        onChange={(type) =>
                          updateVariableRow(index, {
                            type,
                            value: row.hasDefault ? defaultValueForType(type) : undefined,
                          })
                        }
                        disabled={readOnly}
                        options={VARIABLE_TYPE_OPTIONS}
                        data-testid={`settings-variable-type-${index}`}
                      />
                    </div>
                    <div className="variable-row__field variable-row__field--wide">
                      <label className="variable-row__field-label" htmlFor={`settings-variable-secret-ref-${index}`}>
                        密钥引用（secretRef）
                      </label>
                      <Input
                        id={`settings-variable-secret-ref-${index}`}
                        value={row.secretRef}
                        onChange={(e) => handleSecretRefChange(index, e.target.value)}
                        disabled={readOnly}
                        placeholder="例如 account_token 或 secret://account_token"
                        spellCheck={false}
                        className="mono-input"
                        status={error?.secretRef ? 'error' : undefined}
                        aria-invalid={error?.secretRef ? true : undefined}
                        aria-describedby={error?.secretRef ? secretRefErrorId : undefined}
                        data-testid={`settings-variable-secret-ref-${index}`}
                      />
                      <span className="hint-text">
                        设置后即敏感变量，值由服务端 secrets（环境变量/内存）注入，不写入草稿/修订/API，也不能设默认值；仅支持字符串类型。
                      </span>
                      {error?.secretRef && (
                        <p className="field-error" id={secretRefErrorId} role="alert" data-testid={`settings-variable-secret-ref-error-${index}`}>
                          {error.secretRef}
                        </p>
                      )}
                    </div>
                    {!isSecret ? (
                      <div className="variable-row__field variable-row__field--wide">
                        <label className="variable-row__field-label" htmlFor={`settings-variable-default-${index}`}>
                          默认值
                        </label>
                        <div className="variable-row__default">
                          {row.hasDefault ? (
                            row.type === 'string' ? (
                              <Input
                                id={`settings-variable-default-${index}`}
                                value={typeof row.value === 'string' ? row.value : ''}
                                onChange={(e) => updateVariableRow(index, { value: e.target.value })}
                                disabled={readOnly}
                                placeholder="默认字符串"
                                data-testid={`settings-variable-default-${index}`}
                              />
                            ) : row.type === 'number' ? (
                              <InputNumber<number>
                                id={`settings-variable-default-${index}`}
                                className="full-width"
                                value={typeof row.value === 'number' ? row.value : null}
                                onChange={(value) =>
                                  updateVariableRow(index, { value: typeof value === 'number' ? value : null })
                                }
                                disabled={readOnly}
                                placeholder="默认数字"
                                data-testid={`settings-variable-default-${index}`}
                              />
                            ) : row.type === 'boolean' ? (
                              <Switch
                                id={`settings-variable-default-${index}`}
                                checked={row.value === true}
                                onChange={(checked) => updateVariableRow(index, { value: checked })}
                                disabled={readOnly}
                                data-testid={`settings-variable-default-${index}`}
                              />
                            ) : (
                              <JsonField
                                id={`settings-variable-default-${index}`}
                                value={row.value}
                                onChange={(value) => updateVariableRow(index, { value })}
                                onInvalidChange={(invalid) => reportInvalid(`variable-json-${index}`, invalid)}
                                rows={3}
                                disabled={readOnly}
                                testId={`settings-variable-default-${index}`}
                                ariaLabel={`变量 ${row.key || index + 1} 的默认值（JSON）`}
                                placeholder='例如 {"region": "全部"} 或 ["a", "b"]'
                                ariaInvalid={error?.value ? true : undefined}
                                ariaDescribedBy={error?.value ? valueErrorId : undefined}
                              />
                            )
                          ) : (
                            <span className="hint-text" data-testid={`settings-variable-no-default-hint-${index}`}>
                              不设默认值，运行时传入；必填时未传会校验失败。
                            </span>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="variable-row__field variable-row__field--wide">
                        <span className="variable-row__field-label">默认值</span>
                        <span className="hint-text" data-testid={`settings-variable-secret-hint-${index}`}>
                          {hasSecretRef
                            ? '密钥引用变量由服务端密钥注入，不设默认值，也不在运行弹窗中回显或允许覆盖。'
                            : '敏感变量必须填写密钥引用（secretRef）；填写后不设默认值，值由服务端密钥注入。'}
                        </span>
                        {row.hasDefault && !readOnly && (
                          <Button
                            size="small"
                            type="link"
                            onClick={() => updateVariableRow(index, { hasDefault: false, value: undefined })}
                            data-testid={`settings-variable-clear-secret-default-${index}`}
                          >
                            移除遗留的默认值
                          </Button>
                        )}
                      </div>
                    )}
                    <div className="variable-row__field variable-row__field--wide">
                      <label className="variable-row__field-label" htmlFor={`settings-variable-description-${index}`}>
                        说明
                      </label>
                      <Input
                        id={`settings-variable-description-${index}`}
                        value={row.description}
                        onChange={(e) => updateVariableRow(index, { description: e.target.value })}
                        disabled={readOnly}
                        placeholder="可选：这个变量的用途或取值说明"
                        maxLength={200}
                        data-testid={`settings-variable-description-${index}`}
                      />
                    </div>
                  </div>
                  {error?.key && (
                    <p className="field-error" id={keyErrorId} role="alert" data-testid={`settings-variable-key-error-${index}`}>
                      {error.key}
                    </p>
                  )}
                  {error?.value && (
                    <p className="field-error" id={valueErrorId} role="alert" data-testid={`settings-variable-value-error-${index}`}>
                      {error.value}
                    </p>
                  )}
                  <div className="variable-row__toggles">
                    {!isSecret && (
                      <Checkbox
                        checked={!row.hasDefault}
                        onChange={(e) =>
                          updateVariableRow(
                            index,
                            e.target.checked
                              ? { hasDefault: false, value: undefined }
                              : { hasDefault: true, value: defaultValueForType(row.type) },
                          )
                        }
                        disabled={readOnly}
                        data-testid={`settings-variable-no-default-${index}`}
                      >
                        不设默认值
                      </Checkbox>
                    )}
                    <Checkbox
                      checked={row.required}
                      onChange={(e) => updateVariableRow(index, { required: e.target.checked })}
                      disabled={readOnly}
                      data-testid={`settings-variable-required-${index}`}
                    >
                      必填
                    </Checkbox>
                    {row.secret && !hasSecretRef && !readOnly && (
                      <Button
                        size="small"
                        type="link"
                        onClick={() => clearLegacySecretFlag(index)}
                        data-testid={`settings-variable-clear-secret-${index}`}
                      >
                        改为普通变量
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {!readOnly && (
          <div className="variable-actions">
            <Button
              size="small"
              icon={<PlusOutlined />}
              onClick={addVariableRow}
              data-testid="settings-add-variable"
            >
              添加变量
            </Button>
          </div>
        )}
      </section>

      <section className="settings-section" aria-label="完成后动作">
        <div className="settings-section__head">
          <h2 className="settings-section__title">完成后动作</h2>
          <InfoTip
            label="完成后动作"
            help="运行成功或失败后自动执行的动作，例如发送通知。按所选动作节点的表单填写配置。"
          />
          {!readOnly && (
            <Button
              size="small"
              icon={<PlusOutlined />}
              onClick={addHook}
              disabled={selectableHookTypes.length === 0}
              data-testid="settings-add-hook"
            >
              添加动作
            </Button>
          )}
        </div>
        {hooks.length === 0 ? (
          <p className="hint-text">暂无完成后动作。</p>
        ) : (
          <div className="hook-list">
            {hooks.map((hook, index) => (
              <div className="hook-card" key={index}>
                <div className="hook-card__head">
                  <h3 className="hook-card__title">动作 {index + 1}</h3>
                  {!readOnly && (
                    <Button
                      size="small"
                      type="text"
                      danger
                      icon={<DeleteOutlined />}
                      onClick={() => removeHook(index)}
                      aria-label={`移除动作 ${index + 1}`}
                      data-testid={`settings-remove-hook-${index}`}
                    >
                      移除
                    </Button>
                  )}
                </div>
                <div className="form-grid">
                  <div className="form-field">
                    <label className="form-field__label" htmlFor={`hook-title-${index}`}>
                      名称（可选）
                    </label>
                    <Input
                      id={`hook-title-${index}`}
                      value={hook.title ?? ''}
                      onChange={(e) => updateHook(index, { title: e.target.value })}
                      disabled={readOnly}
                      placeholder="例如 失败时通知负责人"
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-field__label" htmlFor={`hook-event-${index}`}>
                      什么时候执行
                    </label>
                    <Select<HookEvent>
                      id={`hook-event-${index}`}
                      className="full-width"
                      value={hook.event}
                      onChange={(value) => updateHook(index, { event: value })}
                      disabled={readOnly}
                      options={[
                        { value: 'on_success', label: '运行成功时' },
                        { value: 'on_failure', label: '运行失败时' },
                      ]}
                    />
                  </div>
                </div>
                <div className="form-field">
                  <label className="form-field__label" htmlFor={`hook-type-${index}`}>
                    动作节点
                  </label>
                  <Select
                    id={`hook-type-${index}`}
                    className="full-width"
                    value={hook.typeCode || undefined}
                    onChange={(value: string) => updateHookType(index, value)}
                    disabled={readOnly}
                    options={selectableHookOptions}
                    placeholder="请选择要执行的节点"
                    showSearch
                    optionFilterProp="label"
                    data-testid={`settings-hook-type-${index}`}
                  />
                </div>
                <div className="form-field">
                  <div className="form-field__label-row">
                    <span className="form-field__label">动作配置</span>
                    <InfoTip label="动作配置" help="按所选动作节点的表单填写配置；切换动作节点会清空原有配置。" />
                  </div>
                  <div data-testid={`settings-hook-config-${index}`}>
                    <SchemaForm
                      schema={nodeTypes.find((type) => type.code === hook.typeCode)?.configSchema ?? {}}
                      value={hook.config ?? {}}
                      onChange={(next) => updateHook(index, { config: next })}
                      idPrefix={`hook-config-${index}`}
                      disabled={readOnly}
                      testIdPrefix={`settings-hook-config-${index}`}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
