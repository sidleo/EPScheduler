import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Input, Modal, Segmented, Steps, Tooltip } from 'antd'
import {
  CheckCircleFilled,
  CloseCircleFilled,
  ExclamationCircleOutlined,
  FileTextOutlined,
  GithubOutlined,
  InfoCircleOutlined,
  SafetyCertificateOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import { api, isApiError } from '../../api/client'
import type { PluginCandidate, PluginInfo, PluginResolveResponse } from '../../api/types'
import { LoadingBlock } from '../../components/StateBlocks'
import { PluginStatusTag, ToneTag } from '../../components/StatusTag'
import { describePluginError, evaluateCompatibility, type PluginErrorInfo } from '../../utils/pluginErrors'
import { SUPPORTED_PLUGIN_API_VERSION } from '../../utils/semver'
import { formatBytes } from '../../utils/format'
import { describePermission } from '../../utils/permissions'
import {
  PLUGIN_UPLOAD_ACCEPT,
  validatePluginUploadFile,
} from '../../utils/upload'

type SourceMode = 'github' | 'local'

function safeId(name: string): string {
  return name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

const STEP_ITEMS = [
  { title: '来源' },
  { title: '选择插件' },
  { title: '确认安装' },
  { title: '完成' },
]

const GITHUB_URL_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?$/

/** 面向用户的错误说明：主区域只放人话原因与建议，原始服务端信息折叠进技术信息。 */
function UserErrorDetail({ info, rawMessage }: { info: PluginErrorInfo; rawMessage?: string }) {
  const raw = rawMessage && rawMessage !== info.description ? rawMessage : undefined
  return (
    <div className="error-detail">
      <p>{info.description}</p>
      <p>建议：{info.suggestion}</p>
      {raw && (
        <details className="tech-details">
          <summary>技术信息（供管理员排查）</summary>
          <pre>{raw}</pre>
        </details>
      )}
    </div>
  )
}

export interface InstallWizardProps {
  open: boolean
  onClose: () => void
  onInstalled: (plugin: PluginInfo) => void
}

export function InstallWizard({ open, onClose, onInstalled }: InstallWizardProps) {
  const { modal } = App.useApp()
  const [step, setStep] = useState(0)
  const [sourceMode, setSourceMode] = useState<SourceMode>('github')
  const [url, setUrl] = useState('')
  const [ref, setRef] = useState('')
  const [urlError, setUrlError] = useState<string | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [resolving, setResolving] = useState(false)
  const [resolveError, setResolveError] = useState<unknown>(null)
  const [resolved, setResolved] = useState<PluginResolveResponse | null>(null)
  const [uploadId, setUploadId] = useState<string | null>(null)
  const [selectedName, setSelectedName] = useState<string | null>(null)
  const [engineVersion, setEngineVersion] = useState<string | null>(null)
  const [engineLoading, setEngineLoading] = useState(false)
  const [engineError, setEngineError] = useState<unknown>(null)
  const [installing, setInstalling] = useState(false)
  const [installError, setInstallError] = useState<unknown>(null)
  const [installed, setInstalled] = useState<PluginInfo | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const loadEngine = useCallback(async () => {
    setEngineLoading(true)
    setEngineError(null)
    try {
      const health = await api.health()
      setEngineVersion(health.version)
    } catch (err) {
      setEngineVersion(null)
      setEngineError(err)
    } finally {
      setEngineLoading(false)
    }
  }, [])

  // 清空本次向导产生的暂存内容（uploadId 对应的服务端暂存由过期机制回收，界面不再引用）
  const resetDraft = useCallback(() => {
    setStep(0)
    setSourceMode('github')
    setUrl('')
    setRef('')
    setUrlError(null)
    setFile(null)
    setFileError(null)
    setResolving(false)
    setResolveError(null)
    setResolved(null)
    setUploadId(null)
    setSelectedName(null)
    setInstalling(false)
    setInstallError(null)
    setInstalled(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }, [])

  useEffect(() => {
    if (!open) return
    resetDraft()
    setEngineVersion(null)
    void loadEngine()
  }, [open, resetDraft, loadEngine])

  // 关闭后清空已读取的本地安装包引用（uploadId）与表单，避免下次打开残留
  useEffect(() => {
    if (open) return undefined
    const timer = window.setTimeout(() => resetDraft(), 200)
    return () => window.clearTimeout(timer)
  }, [open, resetDraft])

  // 让可滚动的弹窗内容区可通过键盘聚焦滚动（axe: scrollable-region-focusable）
  useEffect(() => {
    if (!open) return undefined
    const timer = window.setTimeout(() => {
      document
        .querySelectorAll<HTMLElement>('.install-wizard .ant-modal-body')
        .forEach((el) => el.setAttribute('tabindex', '0'))
    }, 60)
    return () => window.clearTimeout(timer)
  }, [open, step])

  // 节点切换后把焦点留在弹窗内：来源步聚焦 GitHub 地址输入框或「选择安装包」按钮，后续节点聚焦节点标题
  useEffect(() => {
    if (!open) return undefined
    const focusTarget = (): void => {
      let target: HTMLElement | null = null
      if (step === 0) {
        target =
          sourceMode === 'local'
            ? document.getElementById('wizard-file-select')
            : document.getElementById('wizard-url')
      } else {
        target = document.getElementById('wizard-step-title')
      }
      if (target && document.activeElement !== target) target.focus()
    }
    focusTarget()
    const timers = [30, 100, 240].map((ms) => window.setTimeout(focusTarget, ms))
    return () => timers.forEach((timer) => window.clearTimeout(timer))
  }, [open, step, sourceMode])

  const candidates = resolved?.plugins ?? []
  const selected: PluginCandidate | null = selectedName
    ? candidates.find((c) => c.name === selectedName) ?? null
    : null
  const compat = selected ? evaluateCompatibility(selected, engineVersion) : null

  const validateUrl = (value: string): string | null => {
    const trimmed = value.trim()
    if (!trimmed) return '请输入插件所在的 GitHub 仓库地址'
    if (!GITHUB_URL_PATTERN.test(trimmed)) {
      return '请输入有效的 GitHub 仓库地址，例如 https://github.com/owner/repo'
    }
    return null
  }

  const switchSource = (mode: SourceMode): void => {
    if (mode === sourceMode) return
    setSourceMode(mode)
    setUrlError(null)
    setFileError(null)
    setResolveError(null)
    setResolved(null)
    setUploadId(null)
    setSelectedName(null)
  }

  const handleFileChange = (next: File | null): void => {
    setResolveError(null)
    setUploadId(null)
    setResolved(null)
    setSelectedName(null)
    if (!next) {
      setFile(null)
      setFileError(null)
      return
    }
    setFile(next)
    setFileError(validatePluginUploadFile(next))
  }

  const handleResolve = async (): Promise<void> => {
    if (resolving) return
    if (sourceMode === 'github') {
      const invalid = validateUrl(url)
      setUrlError(invalid)
      if (invalid) return
      setResolving(true)
      setResolveError(null)
      try {
        const res = await api.resolvePlugin({ url: url.trim(), ref: ref.trim() || undefined })
        setResolved(res)
        setUploadId(null)
        setSelectedName(null)
        setStep(1)
      } catch (err) {
        setResolveError(err)
      } finally {
        setResolving(false)
      }
      return
    }
    if (!file) {
      setFileError('请先选择离线安装包')
      return
    }
    const invalidFile = validatePluginUploadFile(file)
    if (invalidFile) {
      setFileError(invalidFile)
      return
    }
    setResolving(true)
    setResolveError(null)
    try {
      const res = await api.resolvePluginUpload(file)
      setResolved({ release: res.release, plugins: res.plugins })
      setUploadId(res.uploadId)
      setSelectedName(null)
      setStep(1)
    } catch (err) {
      setUploadId(null)
      setResolveError(err)
    } finally {
      setResolving(false)
    }
  }

  const uploadExpired = isApiError(installError) && installError.code === 'plugin.upload_expired'

  const handleInstall = async (): Promise<void> => {
    if (!selected || !resolved || installing) return
    if (!compat?.compatible) return
    if (sourceMode === 'local' && !uploadId) {
      setInstallError(new Error('安装包已失效，请重新选择并读取安装包'))
      setStep(3)
      return
    }
    setInstalling(true)
    setInstallError(null)
    setInstalled(null)
    setStep(3)
    try {
      const expected = { commit: resolved.release.commit, sha256: selected.sha256 }
      const info =
        sourceMode === 'local'
          ? await api.installPluginUpload({
              uploadId: uploadId as string,
              package: selected.name,
              confirm: true,
              expected,
            })
          : await api.installPlugin({
              url: url.trim(),
              ref: ref.trim() || undefined,
              package: selected.name,
              confirm: true,
              expected,
            })
      setInstalled(info)
      setUploadId(null)
      onInstalled(info)
    } catch (err) {
      setInstallError(err)
    } finally {
      setInstalling(false)
    }
  }

  const handleCancel = (): void => {
    if (installing) return
    if (step === 3 && installed) {
      setUploadId(null)
      onClose()
      return
    }
    const dirty = step > 0 || url.trim() !== '' || ref.trim() !== '' || file !== null
    if (!dirty) {
      setUploadId(null)
      onClose()
      return
    }
    modal.confirm({
      title: '要关闭安装窗口吗？',
      icon: <ExclamationCircleOutlined />,
      content: '已填写的内容和查询到的插件信息不会保存，也不会安装任何插件。',
      okText: '关闭窗口',
      cancelText: '继续安装',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: () => {
        setUploadId(null)
        resetDraft()
        onClose()
      },
    })
  }

  const resolveInfo = resolveError !== null ? describePluginError(resolveError) : null
  const installInfo = installError !== null ? describePluginError(installError) : null
  const resolveRaw = resolveError instanceof Error ? resolveError.message : undefined
  const installRaw = installError instanceof Error ? installError.message : undefined

  const step1SourceText =
    sourceMode === 'local'
      ? `本地安装包：${file?.name ?? resolved?.release.url ?? ''}${file ? `（${formatBytes(file.size)}）` : ''}`
      : `来源版本：${resolved?.release.tag ?? ''}`

  let footer: React.ReactNode
  if (step === 0) {
    const resolveDisabled =
      resolving || (sourceMode === 'local' && (!file || !!fileError))
    footer = (
      <div className="modal-footer">
        <Button onClick={handleCancel} disabled={resolving}>
          取消
        </Button>
        <Button
          type="primary"
          loading={resolving}
          disabled={resolveDisabled}
          onClick={() => void handleResolve()}
          data-testid="wizard-resolve"
        >
          {sourceMode === 'github'
            ? resolving
              ? '正在查找…'
              : '查找可用插件'
            : resolving
              ? '正在读取…'
              : '读取安装包'}
        </Button>
      </div>
    )
  } else if (step === 1) {
    footer = (
      <div className="modal-footer">
        <Button onClick={() => setStep(0)} disabled={installing}>
          上一步
        </Button>
        <Button
          type="primary"
          disabled={!selected}
          onClick={() => setStep(2)}
          data-testid="wizard-next"
        >
          下一步：确认安装
        </Button>
      </div>
    )
  } else if (step === 2) {
    footer = (
      <div className="modal-footer modal-footer--wrap">
        <Button onClick={() => setStep(1)} disabled={installing} data-testid="wizard-back">
          上一步
        </Button>
        <Tooltip title={compat && !compat.compatible ? '当前平台与插件不兼容，无法安装' : undefined}>
          <span className="btn-wrap">
            <Button
              type="primary"
              loading={installing}
              disabled={!compat?.compatible || installing || engineLoading}
              onClick={() => void handleInstall()}
              data-testid="wizard-confirm-install"
              title={selected ? `${selected.name}@${selected.version}` : undefined}
            >
              {installing
                ? '正在安装…'
                : selected
                  ? `确认安装「${selected.displayName}」v${selected.version}`
                  : '确认安装'}
            </Button>
          </span>
        </Tooltip>
      </div>
    )
  } else if (installed) {
    footer = (
      <div className="modal-footer">
        <Button type="primary" onClick={onClose} data-testid="wizard-finish">
          完成
        </Button>
      </div>
    )
  } else if (uploadExpired) {
    footer = (
      <div className="modal-footer">
        <Button
          onClick={() => {
            setUploadId(null)
            setResolved(null)
            setSelectedName(null)
            setInstallError(null)
            setStep(0)
          }}
          data-testid="wizard-result-back"
        >
          重新选择安装包
        </Button>
        <Button type="primary" onClick={handleCancel}>
          关闭
        </Button>
      </div>
    )
  } else {
    footer = (
      <div className="modal-footer">
        <Button onClick={() => setStep(2)} disabled={installing} autoFocus data-testid="wizard-result-back">
          返回上一步
        </Button>
        <Button
          type="primary"
          loading={installing}
          onClick={() => void handleInstall()}
          data-testid="wizard-retry"
        >
          {installing ? '正在重试…' : '重试安装'}
        </Button>
      </div>
    )
  }

  return (
    <Modal
      open={open}
      title="安装插件"
      onCancel={handleCancel}
      footer={footer}
      width={800}
      mask={{ closable: false }}
      className="install-wizard"
      styles={{ body: { overflowY: 'auto', overflowX: 'hidden' } }}
    >
      <Steps current={step} items={STEP_ITEMS} size="small" className="install-wizard__steps" />

      {step === 0 && (
        <div className="wizard-step" data-testid="wizard-step-source">
          <div className="wizard-step__intro">
            <h2 className="wizard-step__title" id="wizard-step-title" tabIndex={-1}>
              选择插件来源
            </h2>
            <p className="wizard-step__desc">
              从 GitHub 查找，或使用离线安装包。确认前不会下载或安装。
            </p>
          </div>

          <div className="form-field">
            <span className="form-field__label" id="wizard-source-mode-label">
              从哪里安装
            </span>
            <Segmented<SourceMode>
              block
              value={sourceMode}
              onChange={(mode) => switchSource(mode)}
              disabled={resolving}
              aria-labelledby="wizard-source-mode-label"
              options={[
                {
                  value: 'github',
                  label: (
                    <span data-testid="wizard-source-github">
                      <GithubOutlined aria-hidden /> GitHub 仓库
                    </span>
                  ),
                },
                {
                  value: 'local',
                  label: (
                    <span data-testid="wizard-source-local">
                      <FileTextOutlined aria-hidden /> 本地文件
                    </span>
                  ),
                },
              ]}
            />
          </div>

          {resolveInfo && (
            <div data-testid="wizard-resolve-error">
              <Alert
                type="error"
                showIcon
                title={resolveInfo.title}
                description={<UserErrorDetail info={resolveInfo} rawMessage={resolveRaw} />}
              />
            </div>
          )}

          {sourceMode === 'github' ? (
            <>
              <div className="form-field">
                <label className="form-field__label" htmlFor="wizard-url">
                  插件仓库地址（GitHub 链接） <span className="required-mark" aria-hidden>*</span>
                  <span className="sr-only">（必填）</span>
                </label>
                <Input
                  id="wizard-url"
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value)
                    if (urlError) setUrlError(validateUrl(e.target.value))
                    if (resolveError) setResolveError(null)
                  }}
                  onPressEnter={() => void handleResolve()}
                  prefix={<GithubOutlined aria-hidden />}
                  placeholder="https://github.com/owner/repo"
                  disabled={resolving}
                  spellCheck={false}
                  autoComplete="off"
                  aria-invalid={urlError ? true : undefined}
                  aria-describedby={urlError ? 'wizard-url-error' : 'wizard-url-help'}
                  data-testid="wizard-url"
                />
                {urlError && (
                  <p className="field-error" id="wizard-url-error" role="alert">
                    {urlError}
                  </p>
                )}
                <p className="form-field__help" id="wizard-url-help">
                  目前只支持 GitHub 仓库主页地址，例如 <code>https://github.com/owner/repo</code>。
                </p>
              </div>
              <div className="form-field">
                <label className="form-field__label" htmlFor="wizard-ref">
                  插件版本（可选）
                </label>
                <Input
                  id="wizard-ref"
                  value={ref}
                  onChange={(e) => setRef(e.target.value)}
                  onPressEnter={() => void handleResolve()}
                  placeholder="例如 v1.2.0；不填则使用最新发布版"
                  disabled={resolving}
                  spellCheck={false}
                  autoComplete="off"
                  data-testid="wizard-ref"
                />
                <p className="form-field__help">可选：填写版本标签或分支名；不填则使用仓库最新发布的版本。</p>
              </div>
            </>
          ) : (
            <>
              <div className="form-field">
                <span className="form-field__label">
                  离线安装包 <span className="required-mark" aria-hidden>*</span>
                </span>
                <div
                  className={`file-picker${fileError ? ' file-picker--error' : ''}${file ? ' file-picker--selected' : ''}`}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault()
                    if (resolving) return
                    const dropped = e.dataTransfer.files?.[0] ?? null
                    handleFileChange(dropped)
                  }}
                >
                  <input
                    ref={fileInputRef}
                    id="wizard-file-input"
                    type="file"
                    accept={PLUGIN_UPLOAD_ACCEPT}
                    className="sr-only"
                    tabIndex={-1}
                    aria-label="选择离线安装包文件"
                    disabled={resolving}
                    data-testid="wizard-file-input"
                    onChange={(e) => handleFileChange(e.target.files?.[0] ?? null)}
                  />
                  <Button
                    id="wizard-file-select"
                    icon={<UploadOutlined />}
                    onClick={() => fileInputRef.current?.click()}
                    disabled={resolving}
                    data-testid="wizard-file-select"
                  >
                    {file ? '更换安装包' : '选择安装包'}
                  </Button>
                  {file ? (
                    <div className="file-picker__info">
                      <div className="file-picker__name" title={file.name}>
                        {file.name}
                      </div>
                      <div className="file-picker__meta">
                        大小：{formatBytes(file.size)}
                        <button
                          type="button"
                          className="file-picker__clear"
                          onClick={() => {
                            handleFileChange(null)
                            if (fileInputRef.current) fileInputRef.current.value = ''
                          }}
                          disabled={resolving}
                          data-testid="wizard-file-clear"
                        >
                          移除
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="file-picker__hint">还没有选择文件，也可以把安装包拖到这里</div>
                  )}
                </div>
                {fileError && (
                  <p className="field-error" role="alert" data-testid="wizard-file-error">
                    {fileError}
                  </p>
                )}
                <p className="form-field__help">
                  由管理员在可联网的电脑上打包后带过来；支持 .zip、.tgz、.tar.gz，不超过 64 MB。
                </p>
              </div>
            </>
          )}

          <Alert
            type="info"
            showIcon
            icon={<SafetyCertificateOutlined />}
            title="安装前你可以逐项核对"
            description="下一步选择要安装的插件；确认页会显示来源、版本、兼容性、校验值、权限与新增节点，确认后才安装。"
          />
        </div>
      )}

      {step === 1 && resolved && (
        <div className="wizard-step" data-testid="wizard-step-select">
          <div className="wizard-step__intro">
            <h2 className="wizard-step__title" id="wizard-step-title" tabIndex={-1}>
              选择要安装的插件
            </h2>
            <p className="wizard-step__desc">
              {step1SourceText}。共找到 {candidates.length} 个可安装的插件，一次只能安装你选择的一个。
            </p>
          </div>
          {candidates.length === 0 ? (
            <Alert
              type="warning"
              showIcon
              title="这个来源没有可安装的插件"
              description="请返回上一步检查仓库地址或版本，或者更换一个安装包。"
            />
          ) : (
            <fieldset className="candidate-list">
              <legend className="sr-only">选择要安装的插件（单选）</legend>
              {candidates.map((candidate) => {
                const c = evaluateCompatibility(candidate, engineVersion)
                const checked = selectedName === candidate.name
                const inputId = `wizard-pkg-${safeId(candidate.name)}`
                return (
                  <label
                    key={candidate.name}
                    htmlFor={inputId}
                    className={`candidate-card${checked ? ' is-selected' : ''}`}
                    data-testid={`wizard-package-${safeId(candidate.name)}`}
                  >
                    <input
                      id={inputId}
                      type="radio"
                      name="plugin-candidate"
                      value={candidate.name}
                      checked={checked}
                      onChange={() => setSelectedName(candidate.name)}
                      className="candidate-card__radio"
                      data-testid={`wizard-package-input-${safeId(candidate.name)}`}
                    />
                    <div className="candidate-card__body">
                      <div className="candidate-card__head">
                        <span className="candidate-card__title">{candidate.displayName}</span>
                        <span className="mono candidate-card__version">v{candidate.version}</span>
                        {engineLoading ? (
                          <ToneTag tone="neutral">正在检查兼容性…</ToneTag>
                        ) : c.compatible ? (
                          <ToneTag tone="success" icon={<CheckCircleFilled aria-hidden />}>
                            与当前平台兼容
                          </ToneTag>
                        ) : (
                          <ToneTag tone="danger" icon={<CloseCircleFilled aria-hidden />}>
                            与当前平台不兼容
                          </ToneTag>
                        )}
                      </div>
                      <p className="candidate-card__desc">{candidate.description || '暂无描述'}</p>
                      <dl className="candidate-card__meta">
                        <div>
                          <dt>权限说明</dt>
                          <dd>
                            {candidate.permissions.length > 0 ? (
                              <span className="chip-list chip-list--inline">
                                {candidate.permissions.map((p) => (
                                  <code key={p} className="code-chip">
                                    {describePermission(p)}
                                  </code>
                                ))}
                              </span>
                            ) : (
                              <span className="muted">未声明需要特别说明的能力</span>
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt>新增的节点</dt>
                          <dd>
                            {candidate.nodes.length > 0 ? (
                              <ul className="mini-list">
                                {candidate.nodes.map((n) => (
                                  <li key={n.code}>
                                    <span>{n.displayName}</span>
                                    <span className="mono muted">{n.code}</span>
                                  </li>
                                ))}
                              </ul>
                            ) : (
                              <span className="muted">不新增任何节点</span>
                            )}
                          </dd>
                        </div>
                      </dl>
                      <details className="json-details candidate-card__details" onClick={(e) => e.stopPropagation()}>
                        <summary>查看文件与校验值（高级）</summary>
                        <dl className="summary-list summary-list--compact">
                          <div className="summary-list__row">
                            <dt>适用的平台版本</dt>
                            <dd className="mono">{candidate.engines?.epscheduler || '未说明'}</dd>
                          </div>
                          <div className="summary-list__row">
                            <dt>接口兼容版本</dt>
                            <dd className="mono">{candidate.apiVersion}</dd>
                          </div>
                          <div className="summary-list__row">
                            <dt>插件文件</dt>
                            <dd className="mono wrap-anywhere">{candidate.tarball}</dd>
                          </div>
                          <div className="summary-list__row">
                            <dt>文件校验值（SHA-256）</dt>
                            <dd className="mono wrap-anywhere">{candidate.sha256}</dd>
                          </div>
                          <div className="summary-list__row">
                            <dt>完整包名</dt>
                            <dd className="mono wrap-anywhere">
                              {candidate.name}@{candidate.version}
                            </dd>
                          </div>
                        </dl>
                      </details>
                      {!engineLoading && !c.compatible && c.reasons.length > 0 && (
                        <p className="candidate-card__incompat" role="note">
                          <ExclamationCircleOutlined aria-hidden /> {c.reasons.join('；')}
                        </p>
                      )}
                    </div>
                  </label>
                )
              })}
            </fieldset>
          )}
          {selected && candidates.length > 0 && (
            <p className="wizard-step__selected" aria-live="polite">
              已选择：{selected.displayName}（v{selected.version}）
            </p>
          )}
        </div>
      )}

      {step === 2 && resolved && selected && (
        <div className="wizard-step" data-testid="wizard-step-confirm">
          <div className="wizard-step__intro">
            <h2 className="wizard-step__title" id="wizard-step-title" tabIndex={-1}>
              确认插件来源与权限
            </h2>
            <p className="wizard-step__desc">
              核对后点「确认安装」才会下载并启用插件。
            </p>
          </div>
          <Alert
            type="warning"
            showIcon
            title="请只安装来自可信来源的插件"
            description="安装并启用后，插件可以访问平台能访问的文件、网络和账号凭据，请确认来源可靠。"
          />
          <section className="trust-section" aria-label="来源">
            <h3 className="trust-section__title">1. 来源</h3>
            <dl className="summary-list summary-list--compact">
              {sourceMode === 'local' ? (
                <>
                  <div className="summary-list__row">
                    <dt>本地安装包</dt>
                    <dd className="wrap-anywhere">{file?.name ?? resolved.release.url}</dd>
                  </div>
                  {file && (
                    <div className="summary-list__row">
                      <dt>文件大小</dt>
                      <dd>{formatBytes(file.size)}</dd>
                    </div>
                  )}
                  <div className="summary-list__row">
                    <dt>版本标识</dt>
                    <dd className="mono">{resolved.release.tag}</dd>
                  </div>
                </>
              ) : (
                <>
                  <div className="summary-list__row">
                    <dt>仓库地址</dt>
                    <dd className="mono wrap-anywhere">{url.trim()}</dd>
                  </div>
                  <div className="summary-list__row">
                    <dt>版本</dt>
                    <dd className="wrap-anywhere">
                      <span className="mono">{resolved.release.tag}</span>
                      {ref.trim() ? `（你指定的是 ${ref.trim()}）` : ''}
                    </dd>
                  </div>
                </>
              )}
            </dl>
          </section>
          <section className="trust-section" aria-label="插件信息">
            <h3 className="trust-section__title">2. 要安装的插件</h3>
            <dl className="summary-list summary-list--compact">
              <div className="summary-list__row">
                <dt>插件名称</dt>
                <dd>
                  {selected.displayName}（v{selected.version}）
                </dd>
              </div>
              <div className="summary-list__row">
                <dt>插件说明</dt>
                <dd>{selected.description || '暂无描述'}</dd>
              </div>
            </dl>
          </section>
          <section className="trust-section" aria-label="是否兼容">
            <h3 className="trust-section__title">3. 是否与当前平台兼容</h3>
            {engineLoading ? (
              <LoadingBlock label="正在确认当前平台版本…" rows={2} />
            ) : (
              <>
                {engineError !== null && (
                  <Alert
                    type="error"
                    showIcon
                    title="暂时无法确认当前平台版本"
                    description={
                      <span>
                        无法确认兼容性时不能安装。请稍后重试；如果一直失败，请联系管理员。
                        <Button type="link" size="small" onClick={() => void loadEngine()}>
                          重试
                        </Button>
                      </span>
                    }
                  />
                )}
                <dl className="summary-list summary-list--compact" data-testid="wizard-compat">
                  <div className="summary-list__row">
                    <dt>兼容结论</dt>
                    <dd>
                      {!engineVersion ? (
                        <ToneTag tone="warning" icon={<ExclamationCircleOutlined aria-hidden />}>
                          还无法确认
                        </ToneTag>
                      ) : compat?.compatible ? (
                        <ToneTag tone="success" icon={<CheckCircleFilled aria-hidden />}>
                          与当前平台兼容
                        </ToneTag>
                      ) : (
                        <ToneTag tone="danger" icon={<CloseCircleFilled aria-hidden />}>
                          与当前平台不兼容
                        </ToneTag>
                      )}
                      {compat?.compatible && (
                        <span className="hint-text trust-inline-hint">
                          当前平台版本为 {engineVersion}，在插件支持的范围内。
                        </span>
                      )}
                    </dd>
                  </div>
                  {compat && !compat.compatible && compat.reasons.length > 0 && (
                    <div className="summary-list__row">
                      <dt>原因</dt>
                      <dd>
                        <Alert
                          type="error"
                          showIcon
                          title="与当前平台不兼容，不能安装"
                          description={compat.reasons.join('；')}
                        />
                      </dd>
                    </div>
                  )}
                </dl>
                <details className="tech-details">
                  <summary>版本要求（供管理员核对）</summary>
                  <dl className="summary-list summary-list--compact">
                    <div className="summary-list__row">
                      <dt>适用的平台版本</dt>
                      <dd className="mono">{selected.engines?.epscheduler || '未说明'}</dd>
                    </div>
                    <div className="summary-list__row">
                      <dt>当前平台版本</dt>
                      <dd className="mono">{engineVersion ?? '未获取到'}</dd>
                    </div>
                    <div className="summary-list__row">
                      <dt>接口兼容版本</dt>
                      <dd>
                        <span className="mono">{selected.apiVersion}</span>（当前平台支持{' '}
                        <span className="mono">{SUPPORTED_PLUGIN_API_VERSION}</span>）
                      </dd>
                    </div>
                  </dl>
                </details>
              </>
            )}
          </section>
          <section className="trust-section" aria-label="文件校验值">
            <h3 className="trust-section__title">4. 文件校验值</h3>
            <dl className="summary-list summary-list--compact">
              <div className="summary-list__row">
                <dt>插件文件</dt>
                <dd className="mono wrap-anywhere">{selected.tarball}</dd>
              </div>
              <div className="summary-list__row">
                <dt>文件校验值（SHA-256）</dt>
                <dd className="mono wrap-anywhere hash-value" data-testid="wizard-sha256">
                  {selected.sha256}
                </dd>
              </div>
            </dl>
            <p className="trust-section__note">
              这串字符用来确认插件文件没有被改动。安装时会再次核对，如果和这里显示的不一致，安装会自动取消。
            </p>
          </section>
          <section className="trust-section" aria-label="权限与风险">
            <h3 className="trust-section__title">5. 权限与风险</h3>
            {selected.permissions.length > 0 ? (
              <div className="chip-list">
                {selected.permissions.map((p) => (
                  <code key={p} className="code-chip">
                    {describePermission(p)}
                  </code>
                ))}
              </div>
            ) : (
              <p className="hint-text">这个插件没有声明需要特别说明的权限。</p>
            )}
            <Alert
              className="trust-disclosure"
              type="warning"
              showIcon
              icon={<InfoCircleOutlined />}
              title="权限只是说明，不能限制插件能做什么"
              description="上面列出的权限由插件作者提供，仅供参考，平台不会按这个列表限制它的行为。启用后，插件可以访问平台能访问的文件、网络和账号凭据（从技术上来说，插件以平台服务权限运行，并不是沙箱隔离）。请只安装你信任的插件。"
            />
          </section>
          <section className="trust-section" aria-label="将新增的节点">
            <h3 className="trust-section__title">6. 将新增的节点</h3>
            {selected.nodes.length > 0 ? (
              <ul className="node-register-list">
                {selected.nodes.map((n) => (
                  <li key={n.code}>
                    <span className="node-register-list__name">{n.displayName}</span>
                    <span className="mono muted">{n.code}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="hint-text">这个插件不新增任何节点。</p>
            )}
          </section>
          <details className="tech-details wizard-tech-details" data-testid="wizard-tech-details">
            <summary>技术细节（供管理员核对）</summary>
            <dl className="summary-list summary-list--compact">
              <div className="summary-list__row">
                <dt>完整包名</dt>
                <dd className="mono wrap-anywhere">
                  {selected.name}@{selected.version}
                </dd>
              </div>
              <div className="summary-list__row">
                <dt>提交编号</dt>
                <dd className="mono wrap-anywhere">{resolved.release.commit}</dd>
              </div>
              {sourceMode === 'local' ? (
                <div className="summary-list__row">
                  <dt>安装包暂存编号</dt>
                  <dd className="mono wrap-anywhere">{uploadId ?? '—'}</dd>
                </div>
              ) : (
                resolved.release.url && (
                  <div className="summary-list__row">
                    <dt>发布页链接</dt>
                    <dd className="mono wrap-anywhere">{resolved.release.url}</dd>
                  </div>
                )
              )}
            </dl>
          </details>
        </div>
      )}

      {step === 3 && (
        <div className="wizard-step" data-testid="wizard-result">
          <h2 className="wizard-step__title" id="wizard-step-title" tabIndex={-1}>
            安装结果
          </h2>
          {installing && (
            <div className="wizard-progress" role="status" aria-live="polite">
              <LoadingBlock
                label={`正在安装「${selected?.displayName ?? '插件'}」v${selected?.version ?? ''}…`}
                rows={4}
                variant="spin"
              />
              <p className="wizard-step__desc">正在下载并启用插件，请稍候。</p>
            </div>
          )}
          {!installing && installed && (
            <>
              <Alert
                type="success"
                showIcon
                icon={<CheckCircleFilled />}
                title="安装完成，已启用"
                description={`${installed.displayName} v${installed.version} 已安装并启用。`}
              />
              <dl className="summary-list">
                <div className="summary-list__row">
                  <dt>插件</dt>
                  <dd>{installed.displayName}</dd>
                </div>
                <div className="summary-list__row">
                  <dt>版本</dt>
                  <dd className="mono">v{installed.version}</dd>
                </div>
                <div className="summary-list__row">
                  <dt>状态</dt>
                  <dd>
                    <PluginStatusTag status={installed.status} />
                  </dd>
                </div>
                <div className="summary-list__row">
                  <dt>来源</dt>
                  <dd className="wrap-anywhere">
                    {installed.source?.url?.startsWith('http') ? 'GitHub 仓库' : '本地安装包'}
                  </dd>
                </div>
                <div className="summary-list__row">
                  <dt>新增的节点</dt>
                  <dd>
                    {installed.nodes.length > 0 ? (
                      <ul className="mini-list">
                        {installed.nodes.map((n) => (
                          <li key={n.code}>
                            <span>{n.displayName}</span>
                            <span className="mono muted">{n.code}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      '不新增任何节点'
                    )}
                  </dd>
                </div>
              </dl>
              <p className="hint-text">新插件提供的节点已经可以使用，可在作业编辑器的节点目录中找到。</p>
              <details className="tech-details">
                <summary>技术信息（供管理员核对）</summary>
                <dl className="summary-list summary-list--compact">
                  <div className="summary-list__row">
                    <dt>完整包名</dt>
                    <dd className="mono wrap-anywhere">
                      {installed.name}@{installed.version}
                    </dd>
                  </div>
                  <div className="summary-list__row">
                    <dt>提交编号</dt>
                    <dd className="mono wrap-anywhere">{installed.source?.commit ?? '—'}</dd>
                  </div>
                  <div className="summary-list__row">
                    <dt>文件校验值</dt>
                    <dd className="mono wrap-anywhere">{installed.source?.sha256 ?? '—'}</dd>
                  </div>
                  <div className="summary-list__row">
                    <dt>安装来源</dt>
                    <dd className="mono wrap-anywhere">{installed.source?.url ?? '—'}</dd>
                  </div>
                </dl>
              </details>
            </>
          )}
          {!installing && installInfo && (
            <>
              <Alert
                type="error"
                showIcon
                title={installInfo.title}
                description={
                  <div className="error-detail">
                    <p>{installInfo.description}</p>
                    <p>建议：{installInfo.suggestion}</p>
                    <p>
                      没有完成的环节：<strong>{installInfo.stage}</strong>
                    </p>
                    {installRaw && installRaw !== installInfo.description && (
                      <details className="tech-details">
                        <summary>技术信息（供管理员排查）</summary>
                        <pre>{installRaw}</pre>
                      </details>
                    )}
                  </div>
                }
              />
              <p className="hint-text">
                已保留你选择的「{selected?.displayName}」v{selected?.version}。
                {uploadExpired || installInfo.stage === '读取来源'
                  ? '请重新选择并读取安装包后再试。'
                  : '可以重试安装，或返回上一步重新选择。'}
              </p>
            </>
          )}
        </div>
      )}
    </Modal>
  )
}
