import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Input, Modal } from 'antd'
import { EditOutlined, FolderOpenOutlined, UploadOutlined } from '@ant-design/icons'
import { Link } from 'react-router-dom'
import { api, errorMessage, isApiError } from '../../api/client'
import type { CodeAssetFile, JobResourceFile, JobResourceMigrateResponse } from '../../api/types'
import { InfoTip } from '../../components/InfoTip'
import { EmptyState, LoadingBlock } from '../../components/StateBlocks'
import {
  CODE_ASSET_MAX_LABEL,
  CODE_LANGUAGE_EXTENSIONS,
  CODE_LANGUAGE_LABEL,
  MAX_CODE_ASSET_BYTES,
  codeAssetFileName,
  codeAssetOptionTestId,
  decodeUploadedCodeAssetBuffer,
  describeCodeAssetUploadError,
  formatAssetByteCounter,
  normalizeCodeAssetFileList,
  normalizeCodeLanguage,
  validateCodeAssetUpload,
} from '../../utils/codeAsset'
import { formatDateTime } from '../../utils/format'
import {
  describeJobResourceError,
  displayResourcePath,
  isJobResourceRef,
  isLegacyPersonalRef,
  jobResourceLogicalPath,
  toJobResourceRef,
} from '../../utils/jobResources'

export interface NodeAssetSectionProps {
  nodeTypeCode: 'general.code' | 'general.script'
  nodeKey: string
  language: unknown
  configPath: string
  readOnly: boolean
  /** 隐藏的路径字段（module_path / path）上的校验错误（仍要在文件区可见） */
  pathIssues: readonly string[]
  onPathChange: (path: string) => void
  /** 当前作业编码；传入后 code/script 的编辑器默认使用 job:// 作业资源，无前缀旧路径仍为个人共享 */
  jobCode?: string
  /** 传入当前选择的作用域，供 Inspector 打开编辑器时保持默认作用域 */
  onOpenEditor: (scope: 'job' | 'personal') => void
}

interface PendingOverwrite {
  targetPath: string
  fileName: string
  content: string
  existingSha: string
  existingBytes: number
}

/**
 * general.code / general.script 的「代码文件 / 脚本文件」区（task-100）：
 * - 隐藏 SchemaForm 的原始 module_path/path 输入，统一由本区承载当前文件（只读也渲染）；
 * - 上传本地文件（≤512 KiB、UTF-8、无 NUL、扩展名匹配语言）→ jobs/<basename> 或 scripts/<basename>；
 *   同名文件已存在时必须经过明确破坏性确认（默认焦点取消、Esc 取消、按钮「覆盖文件」）后带现有 sha 覆盖；
 * - 选择已有文件（GET /api/assets/code/files）弹窗：搜索/加载/失败重试/空态，仅列出当前语言兼容扩展名；
 * - 在线编辑按钮沿用 AssetEditorModal（testid node-open-asset-editor 保留）。
 */
export function NodeAssetSection({
  nodeTypeCode,
  nodeKey,
  language,
  configPath,
  readOnly,
  pathIssues,
  onPathChange,
  jobCode,
  onOpenEditor,
}: NodeAssetSectionProps) {
  const { message } = App.useApp()
  const lang = normalizeCodeLanguage(language)
  const langLabel = CODE_LANGUAGE_LABEL[lang]
  const allowedExtensions = CODE_LANGUAGE_EXTENSIONS[lang]
  const isScript = nodeTypeCode === 'general.script'
  const kindTitle = isScript ? '脚本文件' : '代码文件'

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pendingOverwrite, setPendingOverwrite] = useState<PendingOverwrite | null>(null)
  const [overwriteBusy, setOverwriteBusy] = useState(false)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerFiles, setPickerFiles] = useState<CodeAssetFile[] | null>(null)
  const [pickerLoading, setPickerLoading] = useState(false)
  const [pickerError, setPickerError] = useState<unknown>(null)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'job' | 'personal'>(jobCode ? 'job' : 'personal')
  const [pickerScope, setPickerScope] = useState<'job' | 'personal'>(jobCode ? 'job' : 'personal')
  const [migrateOpen, setMigrateOpen] = useState(false)
  const [migratePreview, setMigratePreview] = useState<JobResourceMigrateResponse | null>(null)
  const [migrateLoading, setMigrateLoading] = useState(false)
  const [migrateError, setMigrateError] = useState<unknown>(null)
  const [migrating, setMigrating] = useState(false)
  const legacyPersonal = isLegacyPersonalRef(configPath)

  useEffect(() => {
    setUploadError(null)
    setNotice(null)
  }, [nodeKey, nodeTypeCode])

  useEffect(() => {
    setScope(jobCode ? 'job' : 'personal')
  }, [jobCode, nodeKey, nodeTypeCode])

  const loadFileList = useCallback(async (targetScope: 'job' | 'personal'): Promise<void> => {
    setPickerLoading(true)
    setPickerError(null)
    try {
      if (targetScope === 'job' && jobCode) {
        const res = await api.listJobResources(jobCode)
        const files: CodeAssetFile[] = (res?.items ?? []).map((item: JobResourceFile) => ({
          path: item.path,
          bytes: item.bytes,
          modifiedAt: item.modifiedAt,
        }))
        setPickerFiles(normalizeCodeAssetFileList(files))
      } else {
        const res = await api.listCodeAssets()
        setPickerFiles(normalizeCodeAssetFileList(res?.items))
      }
    } catch (err) {
      setPickerError(err)
    } finally {
      setPickerLoading(false)
    }
  }, [jobCode])

  const openPicker = (): void => {
    if (readOnly) return
    const initialScope: 'job' | 'personal' = jobCode ? scope : 'personal'
    setQuery('')
    setPickerFiles(null)
    setPickerError(null)
    setPickerScope(initialScope)
    setPickerOpen(true)
    void loadFileList(initialScope)
  }

  const switchPickerScope = (next: 'job' | 'personal'): void => {
    if (next === pickerScope) return
    setPickerScope(next)
    setPickerFiles(null)
    setPickerError(null)
    setQuery('')
    void loadFileList(next)
  }

  const openMigrate = async (): Promise<void> => {
    if (!jobCode || !legacyPersonal || readOnly) return
    setMigrateOpen(true)
    setMigrateLoading(true)
    setMigrateError(null)
    setMigratePreview(null)
    try {
      const res = await api.migrateJobResources(jobCode, {
        items: [{ fromPath: configPath }],
        rewriteConfig: true,
        dryRun: true,
      })
      setMigratePreview(res)
    } catch (err) {
      setMigrateError(err)
    } finally {
      setMigrateLoading(false)
    }
  }

  const confirmMigrate = async (): Promise<void> => {
    if (!jobCode || !legacyPersonal || migrating) return
    setMigrating(true)
    setMigrateError(null)
    try {
      const res = await api.migrateJobResources(jobCode, {
        items: [{ fromPath: configPath }],
        rewriteConfig: true,
        dryRun: false,
      })
      const applied = res.items?.find((item) => item.fromPath === configPath)
      if (applied && applied.ok === false) {
        setMigratePreview(res)
        setMigrateError(new Error(applied.reason || applied.message || '迁入失败'))
        return
      }
      const target = toJobResourceRef(String(applied?.toPath || migratePreview?.items?.find((item) => item.fromPath === configPath)?.toPath || configPath))
      setMigrateOpen(false)
      setMigratePreview(null)
      setScope('job')
      finishSuccess(`已迁入当前作业「${codeAssetFileName(jobResourceLogicalPath(target))}」`, target)
    } catch (err) {
      setMigrateError(err)
    } finally {
      setMigrating(false)
    }
  }

  const restoreFocusTo = (testId: string): void => {
    window.setTimeout(() => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.focus(), 80)
  }

  const closePicker = (): void => {
    setPickerOpen(false)
    restoreFocusTo('node-asset-pick')
  }

  // 弹窗打开后把焦点放到搜索框 / 覆盖确认默认焦点「取消」（用 effect 而非 afterOpenChange，避免在弹窗生命周期内同步触发 focus/flushSync）
  useEffect(() => {
    if (!pickerOpen) return undefined
    const timer = window.setTimeout(() => {
      document
        .querySelector<HTMLElement>(
          '[data-testid="code-asset-picker-search"] input, input[data-testid="code-asset-picker-search"]',
        )
        ?.focus()
    }, 120)
    return () => window.clearTimeout(timer)
  }, [pickerOpen])

  useEffect(() => {
    if (!pendingOverwrite) return undefined
    const timer = window.setTimeout(() => {
      document.querySelector<HTMLElement>('[data-testid="code-asset-overwrite-cancel"]')?.focus()
    }, 120)
    return () => window.clearTimeout(timer)
  }, [pendingOverwrite])

  const compatibleFiles = useMemo(() => {
    if (!pickerFiles) return []
    return pickerFiles.filter((file) => {
      const lower = file.path.toLowerCase()
      return allowedExtensions.some((ext) => lower.endsWith(ext))
    })
  }, [pickerFiles, allowedExtensions])

  const visibleFiles = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return compatibleFiles
    return compatibleFiles.filter(
      (file) => file.path.toLowerCase().includes(q) || codeAssetFileName(file.path).toLowerCase().includes(q),
    )
  }, [compatibleFiles, query])

  const finishSuccess = (text: string, path: string): void => {
    if (configPath !== path) onPathChange(path)
    setUploadError(null)
    setNotice(text)
    message.success(text)
  }

  const handleUploadChange = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setNotice(null)
    setUploadError(null)
    const baseCheck = validateCodeAssetUpload({ nodeTypeCode, fileName: file.name, language: lang })
    if (!baseCheck.ok) {
      setUploadError(baseCheck.message)
      return
    }
    if (file.size > MAX_CODE_ASSET_BYTES) {
      setUploadError(`文件超过 ${CODE_ASSET_MAX_LABEL}，无法上传（当前 ${formatAssetByteCounter(file.size)}）。`)
      return
    }
    setUploading(true)
    try {
      const buffer = await file.arrayBuffer()
      const decoded = decodeUploadedCodeAssetBuffer(buffer)
      if (!decoded.ok) {
        setUploadError(decoded.message)
        return
      }
      const fullCheck = validateCodeAssetUpload({
        nodeTypeCode,
        fileName: file.name,
        language: lang,
        content: decoded.content,
      })
      if (!fullCheck.ok) {
        setUploadError(fullCheck.message)
        return
      }
      const jobScoped = scope === 'job' && Boolean(jobCode)
      const targetPath = jobScoped ? toJobResourceRef(fullCheck.path) : fullCheck.path
      // 先探测目标是否已存在：存在则必须显式确认覆盖（默认取消/Esc），不存在直接新建
      let existing: { sha256: string; bytes: number } | null = null
      try {
        if (jobScoped && jobCode) {
          const res = await api.getJobResource(jobCode, fullCheck.path)
          existing = { sha256: res.sha256, bytes: res.bytes }
        } else {
          const res = await api.getCodeAsset(fullCheck.path)
          existing = { sha256: res.sha256, bytes: res.bytes }
        }
      } catch (err) {
        if (isApiError(err) && (err.code === 'asset_not_found' || err.code === 'job_resource_not_found' || err.status === 404)) {
          existing = null
        } else {
          throw err
        }
      }
      if (existing) {
        setPendingOverwrite({
          targetPath,
          fileName: fullCheck.fileName,
          content: decoded.content,
          existingSha: existing.sha256,
          existingBytes: existing.bytes,
        })
        return
      }
      if (jobScoped && jobCode) {
        await api.saveJobResource(jobCode, { path: fullCheck.path, content: decoded.content, expectedSha256: null })
      } else {
        await api.saveCodeAsset({ path: fullCheck.path, content: decoded.content, expectedSha256: null })
      }
      finishSuccess(`已上传并选用「${fullCheck.fileName}」`, targetPath)
    } catch (err) {
      const jobScoped = scope === 'job' && Boolean(jobCode)
      setUploadError(jobScoped ? describeJobResourceError(err, 'save').description : describeCodeAssetUploadError(err))
    } finally {
      setUploading(false)
    }
  }

  const cancelOverwrite = (): void => {
    if (overwriteBusy) return
    setPendingOverwrite(null)
    restoreFocusTo('node-asset-upload')
  }

  const confirmOverwrite = async (): Promise<void> => {
    if (!pendingOverwrite || overwriteBusy) return
    setOverwriteBusy(true)
    try {
      const pending = pendingOverwrite
      if (isJobResourceRef(pending.targetPath) && jobCode) {
        await api.saveJobResource(jobCode, {
          path: jobResourceLogicalPath(pending.targetPath),
          content: pending.content,
          expectedSha256: pending.existingSha,
        })
      } else {
        await api.saveCodeAsset({
          path: pending.targetPath,
          content: pending.content,
          expectedSha256: pending.existingSha,
        })
      }
      setPendingOverwrite(null)
      finishSuccess(`已上传并选用「${pending.fileName}」`, pending.targetPath)
      restoreFocusTo('node-asset-upload')
    } catch (err) {
      const jobScoped = pendingOverwrite ? isJobResourceRef(pendingOverwrite.targetPath) : false
      setPendingOverwrite(null)
      setUploadError(jobScoped ? describeJobResourceError(err, 'save').description : describeCodeAssetUploadError(err))
    } finally {
      setOverwriteBusy(false)
    }
  }

  const handlePick = (file: CodeAssetFile): void => {
    const targetPath = pickerScope === 'job' ? toJobResourceRef(file.path) : file.path
    finishSuccess(`已选择「${codeAssetFileName(file.path)}」`, targetPath)
    if (pickerScope === 'job') setScope('job')
    setPickerOpen(false)
  }

  return (
    <section className="node-asset-section" data-testid="node-asset-section" aria-labelledby={`node-asset-title-${nodeKey}`}>
      <div className="node-config__section-head">
        <h3 className="node-config__section-title" id={`node-asset-title-${nodeKey}`}>
          {kindTitle}
        </h3>
        <InfoTip
          label={kindTitle}
          testId="node-asset-help"
          help="默认保存到当前作业的作业资源（job://）；可切换到「我的共享」使用个人文件。无前缀的旧配置仍是个人共享文件；测试运行用你的文件，正式运行（含定时、外部触发）用作业发布人的文件。"
        />
      </div>
      {!isScript && (
        <p className="node-asset-hint">上传的代码文件需要指定入口函数；只运行整个文件请改用「脚本」节点。</p>
      )}
      {!readOnly && (
        <div className="node-asset-scope" role="group" aria-label="文件作用域">
          <span className="node-asset-scope__label">文件位置</span>
          {jobCode ? (
            <>
              <Button
                size="small"
                type={scope === 'job' ? 'primary' : 'default'}
                onClick={() => setScope('job')}
                data-testid="node-asset-scope-job"
              >
                当前作业
              </Button>
              <Button
                size="small"
                type={scope === 'personal' ? 'primary' : 'default'}
                onClick={() => setScope('personal')}
                data-testid="node-asset-scope-personal"
              >
                我的共享
              </Button>
            </>
          ) : (
            <span className="node-asset-scope__hint">保存作业后默认使用当前作业资源；当前使用我的共享。</span>
          )}
        </div>
      )}

      <div className="node-asset-card">
        <div className="node-asset-file">
          {configPath ? (
            <div
              className="node-asset-file__current"
              data-testid="node-asset-current-path"
              title="保存在服务器；作业运行时自动读取。"
            >
              <span className="node-asset-file__filename mono" data-testid="node-asset-current-filename">
                {codeAssetFileName(jobResourceLogicalPath(configPath))}
                {legacyPersonal && (
                  <span className="node-asset-legacy-badge" data-testid="node-asset-legacy-badge">
                    个人共享文件
                  </span>
                )}
              </span>
              <span className="node-asset-file__path mono muted" data-testid="node-asset-current-full-path">
                {displayResourcePath(configPath)}
              </span>
            </div>
          ) : (
            <div className="node-asset-file__empty" data-testid="node-asset-current-path">
              <span className="node-asset-file__empty-title">
                {readOnly
                  ? isScript
                    ? '尚未选择脚本文件'
                    : '尚未选择代码文件'
                  : isScript
                    ? '还没有脚本文件'
                    : '还没有代码文件'}
              </span>
              {!readOnly && <span className="node-asset-file__hint">上传文件、从已有文件中选择，或在线新建。</span>}
            </div>
          )}
        </div>

        {!readOnly && (
          <div className="node-asset-actions">
            <input
              ref={fileInputRef}
              type="file"
              className="sr-only node-asset-upload-input"
              data-testid="node-asset-upload-input"
              accept={allowedExtensions.join(',')}
              aria-label={`上传${kindTitle}`}
              onChange={(event) => void handleUploadChange(event)}
            />
            <Button
              type="primary"
              icon={<UploadOutlined />}
              loading={uploading}
              onClick={() => fileInputRef.current?.click()}
              data-testid="node-asset-upload"
            >
              上传文件
            </Button>
            <Button
              icon={<FolderOpenOutlined />}
              onClick={openPicker}
              disabled={uploading}
              data-testid="node-asset-pick"
            >
              选择已有文件
            </Button>
            <Button icon={<EditOutlined />} onClick={() => onOpenEditor(scope)} disabled={uploading} data-testid="node-open-asset-editor">
              在线编辑
            </Button>
            {jobCode && legacyPersonal && (
              <Button
                size="small"
                onClick={() => void openMigrate()}
                disabled={uploading}
                data-testid="node-asset-migrate"
              >
                迁入当前作业
              </Button>
            )}
            <Link to="/files" className="node-asset-manage-link" data-testid="node-asset-manage-files">
              {jobCode && scope === 'job' ? '管理作业文件' : '管理我的文件'}
            </Link>
          </div>
        )}
      </div>

      {pathIssues.length > 0 && (
        <div className="node-asset-path-error" data-testid="node-asset-path-error" role="alert">
          {pathIssues.map((text, index) => (
            <p key={index} className="field-error">
              {text}
            </p>
          ))}
        </div>
      )}
      {uploadError && (
        <div role="alert" data-testid="node-asset-error" className="node-asset-error">
          <Alert type="error" showIcon title="无法上传文件" description={uploadError} />
        </div>
      )}
      {notice && (
        <div className="node-asset-success" data-testid="node-asset-success" role="status">
          {notice}
        </div>
      )}

      <Modal
        open={pickerOpen}
        title={isScript ? '选择已有脚本文件' : '选择已有代码文件'}
        onCancel={closePicker}
        footer={null}
        width={560}
        rootClassName="code-asset-picker-modal"
        destroyOnHidden
      >
        <div className="code-asset-picker" data-testid="code-asset-picker">
          {!isScript && (
            <p className="code-asset-picker__hint">代码文件需要一个入口函数名（稍后填写，如 main）。</p>
          )}
          {jobCode && (
            <div className="code-asset-picker__scope" role="group" aria-label="选择文件作用域">
              <span className="node-asset-scope__label">文件位置</span>
              <Button
                size="small"
                type={pickerScope === 'job' ? 'primary' : 'default'}
                onClick={() => switchPickerScope('job')}
                data-testid="code-asset-picker-scope-job"
              >
                当前作业
              </Button>
              <Button
                size="small"
                type={pickerScope === 'personal' ? 'primary' : 'default'}
                onClick={() => switchPickerScope('personal')}
                data-testid="code-asset-picker-scope-personal"
              >
                我的共享
              </Button>
            </div>
          )}
          <p className="code-asset-picker__hint">
            {pickerScope === 'job' && jobCode ? '只列出当前作业的资源文件。' : '只列出你自己的共享文件。'}
          </p>
          <Input
            allowClear
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索文件名"
            aria-label="搜索文件名"
            data-testid="code-asset-picker-search"
          />
          <p className="code-asset-picker__compat">
            {pickerScope === 'job' && jobCode ? '仅显示当前作业资源' : '仅显示你自己的文件'} · 仅 {allowedExtensions.join('、')} 文件（当前语言：{langLabel}）
          </p>
          {pickerLoading ? (
            <div data-testid="code-asset-picker-loading" role="status">
              <LoadingBlock label="正在加载文件列表…" rows={4} />
            </div>
          ) : pickerError !== null && pickerError !== undefined ? (
            <div data-testid="code-asset-picker-error" role="alert">
              <Alert
                type="error"
                showIcon
                title="加载文件列表失败"
                description={
                  <div>
                    <p>请稍后重试。</p>
                    <details className="tech-details">
                      <summary>技术信息（供管理员排查）</summary>
                      <pre>{errorMessage(pickerError)}</pre>
                    </details>
                  </div>
                }
                action={
                  <Button size="small" onClick={() => void loadFileList(pickerScope)} data-testid="code-asset-picker-retry">
                    重试
                  </Button>
                }
              />
            </div>
          ) : pickerFiles === null ? null : compatibleFiles.length === 0 ? (
            <div data-testid="code-asset-picker-empty">
              <EmptyState
                compact
                title={pickerFiles.length === 0 ? (isScript ? '你还没有脚本文件' : '你还没有代码文件') : '没有符合当前语言的文件'}
                description={
                  pickerFiles.length === 0
                    ? '先上传一个，或到「文件管理」中新建。'
                    : `请上传 ${allowedExtensions.join('、')} 文件，或切换节点语言后再试。`
                }
              />
            </div>
          ) : visibleFiles.length === 0 ? (
            <div data-testid="code-asset-picker-no-results">
              <EmptyState compact title="没有找到匹配的文件" description="换个关键词试试。" />
            </div>
          ) : (
            <div className="code-asset-picker__list" role="list" data-testid="code-asset-picker-list">
              {visibleFiles.map((file) => (
                <div key={file.path} role="listitem" className="code-asset-option-item">
                <button
                  type="button"
                  className="code-asset-option"
                  data-testid={codeAssetOptionTestId(file.path)}
                  data-path={file.path}
                  onClick={() => handlePick(file)}
                >
                  <span className="code-asset-option__name mono">{codeAssetFileName(file.path)}</span>
                  <span className="code-asset-option__meta">
                    {formatAssetByteCounter(file.bytes)} · {formatDateTime(file.modifiedAt)}
                    {file.path === configPath && <span className="code-asset-option__current">当前</span>}
                  </span>
                  <span className="code-asset-option__path mono muted">{file.path}</span>
                </button>
                </div>
              ))}
            </div>
          )}
          <div className="code-asset-picker__footer">
            <Link
              to="/files"
              className="code-asset-picker__manage"
              data-testid="node-asset-picker-manage-files"
              onClick={closePicker}
            >
              {pickerScope === 'job' && jobCode ? '管理作业文件' : '管理我的文件'}
            </Link>
          </div>
        </div>
      </Modal>

      <Modal
        open={pendingOverwrite !== null}
        title={pendingOverwrite ? `覆盖已有文件「${pendingOverwrite.fileName}」？` : '覆盖已有文件？'}
        onCancel={cancelOverwrite}
        footer={
          <div className="modal-footer">
            <Button
              onClick={cancelOverwrite}
              disabled={overwriteBusy}
              data-testid="code-asset-overwrite-cancel"
            >
              取消
            </Button>
            <Button
              type="primary"
              danger
              loading={overwriteBusy}
              onClick={() => void confirmOverwrite()}
              data-testid="code-asset-overwrite-ok"
            >
              覆盖文件
            </Button>
          </div>
        }
        width={520}
        rootClassName="code-asset-overwrite-modal"
        keyboard
        mask={{ closable: false }}
        destroyOnHidden
      >
        {pendingOverwrite && (
          <div data-testid="code-asset-overwrite-confirm" className="code-asset-overwrite-confirm">
            <p>
              服务器上已有同名文件「{pendingOverwrite.fileName}」。上传会覆盖它的全部内容；你其他使用这个文件的作业再次运行时也会读到新内容，且覆盖后无法恢复。
            </p>
            {configPath === pendingOverwrite.targetPath && <p>当前节点正在使用这个文件。</p>}
            {pendingOverwrite.existingBytes > 0 && (
              <p className="muted">现有文件大小：{formatAssetByteCounter(pendingOverwrite.existingBytes)}</p>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={migrateOpen}
        title="迁入当前作业？"
        onCancel={() => {
          if (!migrating) {
            setMigrateOpen(false)
            setMigratePreview(null)
          }
        }}
        footer={
          <div className="modal-footer">
            <Button
              onClick={() => {
                if (migrating) return
                setMigrateOpen(false)
                setMigratePreview(null)
              }}
              disabled={migrating}
              data-testid="node-asset-migrate-cancel"
            >
              取消
            </Button>
            <Button
              type="primary"
              loading={migrating}
              disabled={migrateLoading || Boolean(migratePreview?.items?.every((item) => item.ok === false))}
              onClick={() => void confirmMigrate()}
              data-testid="node-asset-migrate-confirm"
            >
              确认迁入并改写引用
            </Button>
          </div>
        }
        width={560}
        rootClassName="node-asset-migrate-modal"
        destroyOnHidden
      >
        <div data-testid="node-asset-migrate-preview" className="files-confirm">
          <p>
            将个人共享文件 <span className="mono">{configPath}</span> 复制到当前作业资源，并把当前节点的文件引用改写为作业资源路径。原个人共享文件不会删除，其他未选中的引用不会自动改写。
          </p>
          {migrateLoading ? (
            <LoadingBlock label="正在预览迁移…" rows={3} />
          ) : migrateError !== null && migrateError !== undefined ? (
            <Alert
              type="error"
              showIcon
              title="无法迁入当前作业"
              description={errorMessage(migrateError)}
              data-testid="node-asset-migrate-error"
            />
          ) : migratePreview ? (
            <div className="node-asset-migrate-result">
              <p>
                受影响路径：<span className="mono" data-testid="node-asset-migrate-from">{configPath}</span>
                <span aria-hidden> → </span>
                <span className="mono" data-testid="node-asset-migrate-to">
                  {toJobResourceRef(migratePreview.items?.find((item) => item.fromPath === configPath)?.toPath || configPath)}
                </span>
              </p>
              <p className="muted">
                预览结果：{(migratePreview.items ?? []).map((item) => `${item.fromPath}: ${item.action || item.status || item.reason || (item.ok === false ? '不可迁移' : '可迁移')}`).join('；') || '无变更'}
              </p>
              <p className="muted">rewriteConfig 仅改写当前选中的草稿节点引用为 job:// 路径。</p>
            </div>
          ) : null}
        </div>
      </Modal>
    </section>
  )
}
