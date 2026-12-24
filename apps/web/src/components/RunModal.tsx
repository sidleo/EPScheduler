import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Modal } from 'antd'
import { ExclamationCircleOutlined } from '@ant-design/icons'
import { api, errorMessage } from '../api/client'
import type { JobDetail, JobVariableDef, RunDetail, RunMode } from '../api/types'
import { formatJson, isPlainObject } from '../utils/format'
import {
  findSecretRefOverrides,
  prepareRunParamsForDisplay,
  secretRefVariableKeys,
  secretVariableKeys,
  submitParamsWithSecretMask,
} from '../utils/jobVariables'
import { JsonField } from './JsonField'
import { CodeBlock } from './CodeBlock'
import { LoadingBlock } from './StateBlocks'

function isIdleFocus(): boolean {
  const a = document.activeElement
  if (!a || a === document.body || a === document.documentElement) return true
  const el = a as HTMLElement
  return (
    el.classList.contains('ant-modal-close') ||
    el.classList.contains('ant-drawer-close') ||
    el.getAttribute('aria-label') === 'Close'
  )
}

export interface RunModalProps {
  open: boolean
  jobCode: string
  jobName: string
  mode: RunMode
  /** 编辑器传入：优先使用当前草稿的 defaultParams */
  initialParams?: Record<string, unknown>
  /** 编辑器传入：优先使用当前草稿的 variableDefs（决定敏感变量掩码）；否则用服务端返回的作业定义 */
  initialVariableDefs?: JobVariableDef[]
  /** 编辑器传入：测试运行前自动保存草稿；返回 false 表示中止启动 */
  beforeRun?: () => Promise<boolean>
  /** 关闭后焦点返回的触发元素 data-testid（如 job-run-xxx / editor-run-real） */
  returnFocusTestId?: string
  onClose: () => void
  onStarted: (run: RunDetail) => void
}

/**
 * 运行参数弹窗（测试/真实共用）。真实模式需经过独立确认节点：
 * 确认节点默认焦点在「返回修改」，不会因直接按 Enter 触发真实运行。
 */
export function RunModal({
  open,
  jobCode,
  jobName,
  mode,
  initialParams,
  initialVariableDefs,
  beforeRun,
  returnFocusTestId,
  onClose,
  onStarted,
}: RunModalProps) {
  const { message } = App.useApp()
  const [job, setJob] = useState<JobDetail | null>(null)
  const [loadingJob, setLoadingJob] = useState(false)
  const [jobError, setJobError] = useState<unknown>(null)
  const [paramsValue, setParamsValue] = useState<Record<string, unknown>>({})
  const [paramsInvalid, setParamsInvalid] = useState(false)
  const [step, setStep] = useState<'params' | 'confirm'>('params')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<unknown>(null)
  const requestSeq = useRef(0)
  const returnFocusRef = useRef<string | undefined>(returnFocusTestId)
  returnFocusRef.current = returnFocusTestId
  const initialParamsRef = useRef(initialParams)
  initialParamsRef.current = initialParams
  const initialVariableDefsRef = useRef(initialVariableDefs)
  initialVariableDefsRef.current = initialVariableDefs

  const loadJob = useCallback(async () => {
    const seq = requestSeq.current + 1
    requestSeq.current = seq
    setLoadingJob(true)
    setJobError(null)
    setJob(null)
    try {
      const detail = await api.getJob(jobCode)
      if (requestSeq.current !== seq) return
      setJob(detail)
      const params = initialParamsRef.current ?? detail.draft.defaultParams ?? {}
      const defs = initialVariableDefsRef.current ?? detail.draft.variableDefs ?? []
      setParamsValue(prepareRunParamsForDisplay(isPlainObject(params) ? params : {}, defs))
    } catch (err) {
      if (requestSeq.current !== seq) return
      setJobError(err)
    } finally {
      if (requestSeq.current === seq) setLoadingJob(false)
    }
  }, [jobCode])

  const variableDefs = initialVariableDefs ?? job?.draft.variableDefs ?? []
  const secretRefKeys = useMemo(() => secretRefVariableKeys(variableDefs), [variableDefs])
  const hasLegacySecretVariable = useMemo(() => {
    const secretKeys = secretVariableKeys(variableDefs)
    return secretKeys.some((key) => !secretRefKeys.includes(key))
  }, [variableDefs, secretRefKeys])
  const secretRefOverrides = useMemo(
    () => findSecretRefOverrides(paramsValue, variableDefs),
    [paramsValue, variableDefs],
  )

  useEffect(() => {
    if (!open) return
    setStep('params')
    setSubmitError(null)
    setSubmitting(false)
    setParamsInvalid(false)
    void loadJob()
  }, [open, loadJob])

  // 焦点管理：
  // - 参数步：焦点落在运行参数输入框（避免停在关闭按钮）；
  // - 确认步：在按钮真正挂载后（含弹窗动画/焦点陷阱结束）多次校正焦点到「返回修改」，
  //   确保未主动移动焦点前按 Enter 不会触发危险的真实运行；
  // - 关闭后：焦点回到触发按钮（通过 data-testid 找回，避免下拉菜单项卸载后焦点落回 BODY）。
  useEffect(() => {
    if (!open) return undefined
    const focusById = (id: string, allowDangerTestId?: string): void => {
      const el = document.getElementById(id)
      if (!el || document.activeElement === el) return
      // 只在焦点处于空闲、弹窗关闭按钮，或（确认步）仍停在危险按钮上时校正；
      // 用户已经主动 Tab/点击到其他控件时绝不抢焦点。
      if (allowDangerTestId && document.activeElement?.getAttribute('data-testid') === allowDangerTestId) {
        el.focus()
        return
      }
      if (isIdleFocus()) el.focus()
    }
    if (step === 'confirm') {
      focusById('run-modal-back', 'run-confirm-real')
      const raf = window.requestAnimationFrame(() => focusById('run-modal-back', 'run-confirm-real'))
      const timers = [30, 80, 160, 320, 520].map((ms) =>
        window.setTimeout(() => focusById('run-modal-back', 'run-confirm-real'), ms),
      )
      return () => {
        window.cancelAnimationFrame(raf)
        timers.forEach((timer) => window.clearTimeout(timer))
      }
    }
    if (step === 'params' && job) {
      focusById('run-params')
      const raf = window.requestAnimationFrame(() => focusById('run-params'))
      const timers = [40, 120, 260].map((ms) =>
        window.setTimeout(() => focusById('run-params'), ms),
      )
      return () => {
        window.cancelAnimationFrame(raf)
        timers.forEach((timer) => window.clearTimeout(timer))
      }
    }
    return undefined
  }, [open, step, job])

  const restoreFocus = (): void => {
    const testId = returnFocusRef.current
    if (!testId) return
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
      if (el) el.focus()
    }, 80)
  }
  const restoreFocusRef = useRef(restoreFocus)
  restoreFocusRef.current = restoreFocus
  // 组件随 open=false 直接卸载时 afterOpenChange(false) 不会触发，这里在卸载清理时同样把焦点还给触发按钮
  useEffect(() => {
    return () => {
      restoreFocusRef.current()
    }
  }, [])

  const eligibilityReason: string | null = (() => {
    if (mode !== 'real') return null
    if (!job) return null
    if (job.revisionNo === null || !job.revision) {
      return '还没有发布过：正式运行只能使用已发布的修订，请先点「发布」。'
    }
    if (job.revisionDirty) {
      return '有修改未发布：请先保存并发布。'
    }
    return null
  })()

  const blocked =
    loadingJob ||
    !!jobError ||
    paramsInvalid ||
    secretRefOverrides.length > 0 ||
    !!eligibilityReason ||
    !job

  const submitRun = async (): Promise<void> => {
    if (submitting) return
    if (secretRefOverrides.length > 0) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      if (beforeRun) {
        const ok = await beforeRun()
        if (!ok) {
          setSubmitting(false)
          return
        }
      }
      const submittedParams = submitParamsWithSecretMask(paramsValue, variableDefs)
      const run = await api.startRun(jobCode, { mode, params: submittedParams })
      message.success(mode === 'test' ? `已启动试运行 #${run.runSeq}` : `已启动正式运行 #${run.runSeq}`)
      onStarted(run)
    } catch (err) {
      setSubmitError(err)
      setStep(mode === 'real' ? 'confirm' : 'params')
    } finally {
      setSubmitting(false)
    }
  }

  const handlePrimary = (): void => {
    if (blocked) return
    if (mode === 'real' && step === 'params') {
      setStep('confirm')
      return
    }
    void submitRun()
  }

  const handleCancel = (): void => {
    if (submitting) return
    onClose()
  }

  const title =
    mode === 'test' ? (
      <span className="modal-title">
        <span>试运行</span>
        <span className="modal-title__subject">{jobName}</span>
      </span>
    ) : (
      <span className="modal-title">
        <ExclamationCircleOutlined className="modal-title__danger" aria-hidden />
        <span>正式运行</span>
        <span className="modal-title__subject">{jobName}</span>
      </span>
    )

  const footer =
    step === 'confirm' ? (
      <div className="modal-footer" key="run-footer-confirm">
        <Button
          key="run-back"
          autoFocus
          onClick={() => setStep('params')}
          disabled={submitting}
          id="run-modal-back"
        >
          返回修改
        </Button>
        <Button
          key="run-confirm-real"
          danger
          type="primary"
          loading={submitting}
          onClick={() => void submitRun()}
          data-testid="run-confirm-real"
        >
          {submitting ? '正在启动…' : '确认正式运行'}
        </Button>
      </div>
    ) : (
      <div className="modal-footer" key="run-footer-params">
        <Button key="run-cancel" onClick={handleCancel} disabled={submitting}>
          取消
        </Button>
        <Button
          key="run-primary"
          type="primary"
          danger={mode === 'real'}
          loading={submitting && mode === 'test'}
          disabled={blocked}
          onClick={handlePrimary}
          data-testid={mode === 'real' ? 'run-next' : 'run-submit'}
        >
          {mode === 'test' ? (submitting ? '正在启动…' : '开始试运行') : '下一步：确认正式运行'}
        </Button>
      </div>
    )

  return (
    <Modal
      open={open}
      title={title}
      onCancel={handleCancel}
      footer={footer}
      width={580}
      mask={{ closable: false }}
      destroyOnHidden
      afterOpenChange={(visible) => {
        if (!visible) restoreFocus()
      }}
    >
      {step === 'params' && (
        <div className="run-modal">
          {mode === 'test' ? (
            <Alert
              type="info"
              showIcon
              title="试运行"
              description="用当前草稿试跑，不会真正写入外部系统。"
            />
          ) : (
            <Alert
              type="warning"
              showIcon
              title="正式运行"
              description="使用最新已发布的修订，会真正写入文件、发送通知或执行命令。"
            />
          )}
          {loadingJob && <LoadingBlock label="正在读取默认运行参数…" rows={3} />}
          {jobError !== null && (
            <Alert
              type="error"
              showIcon
              title="无法读取作业信息"
              description={
                <div>
                  <p>请稍后重试；如果一直失败，请联系管理员。</p>
                  <Button size="small" onClick={() => void loadJob()}>
                    重试
                  </Button>
                  <details className="tech-details">
                    <summary>技术信息（供管理员排查）</summary>
                    <pre>{errorMessage(jobError)}</pre>
                  </details>
                </div>
              }
            />
          )}
          {job && (
            <>
              {eligibilityReason && (
                <Alert type="error" showIcon title="当前不能正式运行" description={eligibilityReason} />
              )}
              <div className="form-field">
                <label className="form-field__label" htmlFor="run-params">
                  本次运行参数（高级）
                </label>
                <JsonField
                  id="run-params"
                  value={paramsValue}
                  onChange={(next) => setParamsValue(isPlainObject(next) ? next : {})}
                  onInvalidChange={setParamsInvalid}
                  requireObject
                  rows={8}
                  testId="run-params"
                  ariaLabel="本次运行参数（高级）"
                  placeholder='例如 {"bizDate": "2026-12-21"}'
                />
                <p className="form-field__help">
                  默认来自作业设置，可临时修改；<code>{'{}'}</code> 表示不额外传参。
                </p>
                {secretRefKeys.length > 0 && (
                  <p className="form-field__help" data-testid="run-secret-ref-hint">
                    密钥引用变量（{secretRefKeys.join('、')}）由服务端密钥注入，不回显，也不能在本次运行参数中覆盖或填写同名 key。
                  </p>
                )}
                {secretRefOverrides.length > 0 && (
                  <Alert
                    type="error"
                    showIcon
                    title="不能覆盖密钥引用变量"
                    description={`请从本次运行参数中移除这些 key：${secretRefOverrides.join('、')}。它们的值由服务端密钥引用注入。`}
                    data-testid="run-secret-ref-error"
                  />
                )}
                {hasLegacySecretVariable && (
                  <p className="form-field__help" data-testid="run-secret-mask-hint">
                    仍兼容旧敏感变量的掩码显示 <code>***</code>：保持不变时本次不会提交该变量；建议在作业设置中改为密钥引用（secretRef）。
                  </p>
                )}
              </div>
              {beforeRun && mode === 'test' && (
                <p className="form-field__help">会先保存当前草稿。</p>
              )}
              {submitError !== null && (
                <Alert
                  type="error"
                  showIcon
                  title="没能启动运行"
                  description={errorMessage(submitError)}
                  data-testid="run-error"
                />
              )}
            </>
          )}
        </div>
      )}
      {step === 'confirm' && job && (
        <div className="run-modal run-modal--confirm">
          <Alert
            type="warning"
            showIcon
            title="请再次确认正式运行"
            description="会真正写入文件、发送通知或执行命令；开始后不可撤销。"
          />
          <dl className="summary-list">
            <div className="summary-list__row">
              <dt>作业</dt>
              <dd>
                {job.name} <span className="mono muted">({job.code})</span>
              </dd>
            </div>
            <div className="summary-list__row">
              <dt>使用的修订</dt>
              <dd>
                第 {job.revision?.revNo ?? job.revisionNo} 版
                {job.revision?.message ? ` · ${job.revision.message}` : ''}
              </dd>
            </div>
            <div className="summary-list__row">
              <dt>运行方式</dt>
              <dd>手动 · 正式运行</dd>
            </div>
          </dl>
          <div className="form-field">
            <div className="form-field__label">本次运行参数</div>
            <CodeBlock text={formatJson(paramsValue)} language="参数" maxHeight={180} ariaLabel="本次运行参数" />
          </div>
          {submitError !== null && (
            <Alert
              type="error"
              showIcon
              title="没能启动运行"
              description={errorMessage(submitError)}
              data-testid="run-error"
            />
          )}
        </div>
      )}
    </Modal>
  )
}
