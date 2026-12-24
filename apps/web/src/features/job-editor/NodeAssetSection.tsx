import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Input, Modal } from 'antd'
import { EditOutlined, FolderOpenOutlined, UploadOutlined } from '@ant-design/icons'
import { Link } from 'react-router-dom'
import { api, errorMessage, isApiError } from '../../api/client'
import type { CodeAsset, CodeAssetFile } from '../../api/types'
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

export interface NodeAssetSectionProps {
  nodeTypeCode: 'general.code' | 'general.script'
  nodeKey: string
  language: unknown
  configPath: string
  readOnly: boolean
  /** 隐藏的路径字段（module_path / path）上的校验错误（仍要在文件区可见） */
  pathIssues: readonly string[]
  onPathChange: (path: string) => void
  onOpenEditor: () => void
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

  useEffect(() => {
    setUploadError(null)
    setNotice(null)
  }, [nodeKey, nodeTypeCode])

  const loadFileList = useCallback(async (): Promise<void> => {
    setPickerLoading(true)
    setPickerError(null)
    try {
      const res = await api.listCodeAssets()
      setPickerFiles(normalizeCodeAssetFileList(res?.items))
    } catch (err) {
      setPickerError(err)
    } finally {
      setPickerLoading(false)
    }
  }, [])

  const openPicker = (): void => {
    if (readOnly) return
    setQuery('')
    setPickerFiles(null)
    setPickerError(null)
    setPickerOpen(true)
    void loadFileList()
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
      // 先探测目标是否已存在：存在则必须显式确认覆盖（默认取消/Esc），不存在直接新建
      let existing: CodeAsset | null = null
      try {
        existing = await api.getCodeAsset(fullCheck.path)
      } catch (err) {
        if (isApiError(err) && (err.code === 'asset_not_found' || err.status === 404)) {
          existing = null
        } else {
          throw err
        }
      }
      if (existing) {
        setPendingOverwrite({
          targetPath: fullCheck.path,
          fileName: fullCheck.fileName,
          content: decoded.content,
          existingSha: existing.sha256,
          existingBytes: existing.bytes,
        })
        return
      }
      await api.saveCodeAsset({ path: fullCheck.path, content: decoded.content, expectedSha256: null })
      finishSuccess(`已上传并选用「${fullCheck.fileName}」`, fullCheck.path)
    } catch (err) {
      setUploadError(describeCodeAssetUploadError(err))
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
      await api.saveCodeAsset({
        path: pending.targetPath,
        content: pending.content,
        expectedSha256: pending.existingSha,
      })
      setPendingOverwrite(null)
      finishSuccess(`已上传并选用「${pending.fileName}」`, pending.targetPath)
      restoreFocusTo('node-asset-upload')
    } catch (err) {
      setPendingOverwrite(null)
      setUploadError(describeCodeAssetUploadError(err))
    } finally {
      setOverwriteBusy(false)
    }
  }

  const handlePick = (file: CodeAssetFile): void => {
    finishSuccess(`已选择「${codeAssetFileName(file.path)}」`, file.path)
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
          help="文件保存在你的个人文件区，只有你能看到和使用。测试运行用你的文件；正式运行（含定时、外部触发）用作业发布人的文件。"
        />
      </div>
      {!isScript && (
        <p className="node-asset-hint">上传的代码文件需要指定入口函数；只运行整个文件请改用「脚本」节点。</p>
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
                {codeAssetFileName(configPath)}
              </span>
              <span className="node-asset-file__path mono muted" data-testid="node-asset-current-full-path">
                {configPath}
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
            <Button icon={<EditOutlined />} onClick={onOpenEditor} disabled={uploading} data-testid="node-open-asset-editor">
              在线编辑
            </Button>
            <Link to="/files" className="node-asset-manage-link" data-testid="node-asset-manage-files">
              管理我的文件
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
          <p className="code-asset-picker__hint">只列出你自己的文件。</p>
          <Input
            allowClear
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索文件名"
            aria-label="搜索文件名"
            data-testid="code-asset-picker-search"
          />
          <p className="code-asset-picker__compat">
            仅显示你自己的文件 · 仅 {allowedExtensions.join('、')} 文件（当前语言：{langLabel}）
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
                  <Button size="small" onClick={() => void loadFileList()} data-testid="code-asset-picker-retry">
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
              管理我的文件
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
    </section>
  )
}
