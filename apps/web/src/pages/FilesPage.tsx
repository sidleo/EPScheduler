import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Input, Modal } from 'antd'
import {
  DeleteOutlined,
  EditOutlined,
  FolderOutlined,
  ReloadOutlined,
  SearchOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import { api, errorMessage, isApiError } from '../api/client'
import type { CodeAsset, CodeAssetFile } from '../api/types'
import { InfoTip } from '../components/InfoTip'
import { PageHeader } from '../components/PageHeader'
import { EmptyState, LoadingBlock } from '../components/StateBlocks'
import { AssetEditorModal } from '../features/job-editor/AssetEditorModal'
import {
  CODE_ASSET_EXTENSIONS,
  CODE_ASSET_MAX_LABEL,
  MAX_CODE_ASSET_BYTES,
  codeAssetFileName,
  codeAssetLanguageLabel,
  codeAssetSlug,
  codeLanguageFromPath,
  decodeUploadedCodeAssetBuffer,
  describeCodeAssetDeleteError,
  describeCodeAssetUploadError,
  formatAssetByteCounter,
  normalizeCodeAssetFileList,
  validateCodeAssetFileUpload,
} from '../utils/codeAsset'
import { formatDateTime } from '../utils/format'
import {
  buildFileBreadcrumbs,
  buildFileTree,
  formatDirectoryPath,
  listDirectoryFromTree,
  normalizeDirectoryPath,
  searchDirectoryListing,
} from '../utils/fileTree'

interface PendingOverwrite {
  path: string
  fileName: string
  content: string
  existingSha: string
  existingBytes: number
}

/**
 * 文件管理（/files，assets 内置插件，所有已登录角色）：
 * - 只列出/操作当前登录用户自己的文件（个人文件区；按用户名隔离）；
 * - 上传到个人区 files/<basename>：≤512 KiB、UTF-8、无 NUL、扩展名/文件名校验；同名存在须显式覆盖确认；
 * - 在线编辑沿用 AssetEditorModal 的固定路径模式（路径只读完整显示、语言按扩展名推断、冲突/未保存保护保留）；
 * - 删除须显式确认（默认取消/Esc，说明不可恢复与使用该文件的作业下次运行可能失败）。
 */
export function FilesPage() {
  const { message } = App.useApp()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const loadSeqRef = useRef(0)
  const [files, setFiles] = useState<CodeAssetFile[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [currentDir, setCurrentDir] = useState('')
  const [query, setQuery] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [failedDelete, setFailedDelete] = useState<CodeAssetFile | null>(null)
  const [pendingOverwrite, setPendingOverwrite] = useState<PendingOverwrite | null>(null)
  const [overwriteBusy, setOverwriteBusy] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<CodeAssetFile | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [editingFile, setEditingFile] = useState<CodeAssetFile | null>(null)

  const restoreFocusTo = (testId: string): void => {
    window.setTimeout(() => {
      const target = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
      if (target) target.focus()
      else document.querySelector<HTMLElement>('[data-testid="files-upload"]')?.focus()
    }, 80)
  }

  const loadFiles = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const res = await api.listCodeAssets()
      if (seq !== loadSeqRef.current) return
      setFiles(normalizeCodeAssetFileList(res?.items))
    } catch (err) {
      if (seq !== loadSeqRef.current) return
      setError(err)
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadFiles()
  }, [loadFiles])

  useEffect(() => {
    if (!pendingOverwrite) return undefined
    const timer = window.setTimeout(() => {
      document.querySelector<HTMLElement>('[data-testid="files-overwrite-cancel"]')?.focus()
    }, 120)
    return () => window.clearTimeout(timer)
  }, [pendingOverwrite])

  useEffect(() => {
    if (!pendingDelete) return undefined
    const timer = window.setTimeout(() => {
      document.querySelector<HTMLElement>('[data-testid="files-delete-cancel"]')?.focus()
    }, 120)
    return () => window.clearTimeout(timer)
  }, [pendingDelete])

  const fileTree = useMemo(() => buildFileTree(files ?? []), [files])
  const directoryListing = useMemo(
    () => listDirectoryFromTree(fileTree, currentDir),
    [fileTree, currentDir],
  )
  const filteredListing = useMemo(
    () => searchDirectoryListing(directoryListing, query),
    [directoryListing, query],
  )
  const breadcrumbs = useMemo(() => buildFileBreadcrumbs(currentDir), [currentDir])

  const enterDirectory = (dirPath: string): void => {
    const next = normalizeDirectoryPath(dirPath)
    if (next === currentDir) return
    setCurrentDir(next)
    setQuery('')
  }

  const showUploadedFilesDirectory = (): void => {
    // 上传（含覆盖确认成功）始终保存到 files/<basename>；成功后进入 files 目录并清空搜索，便于直接看到新文件
    setCurrentDir('files')
    setQuery('')
  }

  const handleUploadChange = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setUploadError(null)
    setActionError(null)
    setFailedDelete(null)
    const baseCheck = validateCodeAssetFileUpload({ fileName: file.name })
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
      const fullCheck = validateCodeAssetFileUpload({ fileName: file.name, content: decoded.content })
      if (!fullCheck.ok) {
        setUploadError(fullCheck.message)
        return
      }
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
          path: fullCheck.path,
          fileName: fullCheck.fileName,
          content: decoded.content,
          existingSha: existing.sha256,
          existingBytes: existing.bytes,
        })
        return
      }
      await api.saveCodeAsset({ path: fullCheck.path, content: decoded.content, expectedSha256: null })
      message.success(`已上传「${fullCheck.fileName}」`)
      setUploadError(null)
      showUploadedFilesDirectory()
      await loadFiles()
    } catch (err) {
      setUploadError(describeCodeAssetUploadError(err))
    } finally {
      setUploading(false)
    }
  }

  const cancelOverwrite = (): void => {
    if (overwriteBusy) return
    setPendingOverwrite(null)
    restoreFocusTo('files-upload')
  }

  const confirmOverwrite = async (): Promise<void> => {
    if (!pendingOverwrite || overwriteBusy) return
    setOverwriteBusy(true)
    try {
      const pending = pendingOverwrite
      await api.saveCodeAsset({
        path: pending.path,
        content: pending.content,
        expectedSha256: pending.existingSha,
      })
      setPendingOverwrite(null)
      message.success(`已上传「${pending.fileName}」`)
      showUploadedFilesDirectory()
      await loadFiles()
      restoreFocusTo('files-upload')
    } catch (err) {
      setPendingOverwrite(null)
      setUploadError(describeCodeAssetUploadError(err))
      restoreFocusTo('files-upload')
    } finally {
      setOverwriteBusy(false)
    }
  }

  const openDelete = (file: CodeAssetFile): void => {
    setActionError(null)
    setFailedDelete(null)
    setPendingDelete(file)
  }

  const cancelDelete = (): void => {
    if (deleteBusy) return
    const target = pendingDelete
    setPendingDelete(null)
    if (target) restoreFocusTo(`files-delete-${codeAssetSlug(target.path)}`)
  }

  const confirmDelete = async (): Promise<void> => {
    if (!pendingDelete || deleteBusy) return
    const target = pendingDelete
    setDeleteBusy(true)
    try {
      await api.deleteCodeAsset(target.path)
      setPendingDelete(null)
      message.success(`已删除「${codeAssetFileName(target.path)}」`)
      await loadFiles()
      restoreFocusTo('files-upload')
    } catch (err) {
      setPendingDelete(null)
      setActionError(describeCodeAssetDeleteError(err))
      setFailedDelete(target)
      restoreFocusTo(`files-delete-${codeAssetSlug(target.path)}`)
    } finally {
      setDeleteBusy(false)
    }
  }

  const editLanguage = editingFile ? codeLanguageFromPath(editingFile.path) ?? 'python' : 'python'

  return (
    <div className="page files-page" data-testid="files-page">
      <PageHeader
        title="文件管理"
        description={
          <span className="files-header__desc">
            管理你自己的代码和脚本文件；这些文件只有你能看到和使用。
            <InfoTip
              label="运行使用谁的文件"
              testId="files-runtime-help"
              help="测试运行使用当前操作人的文件；正式运行（含定时、外部触发）使用作业发布人的文件。"
            />
          </span>
        }
        extra={
          <div className="files-header__actions">
            <Button
              icon={<ReloadOutlined />}
              onClick={() => void loadFiles()}
              loading={loading && files !== null}
              data-testid="files-refresh"
            >
              刷新
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              className="sr-only"
              data-testid="files-upload-input"
              accept={CODE_ASSET_EXTENSIONS.join(',')}
              aria-label="上传文件"
              onChange={(event) => void handleUploadChange(event)}
            />
            <Button
              type="primary"
              icon={<UploadOutlined />}
              loading={uploading}
              onClick={() => fileInputRef.current?.click()}
              data-testid="files-upload"
            >
              上传文件
            </Button>
          </div>
        }
      />

      <div className="files-toolbar">
        <Input
          className="files-toolbar__search"
          allowClear
          prefix={<SearchOutlined />}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索当前目录"
          aria-label="搜索当前目录"
          data-testid="files-search"
        />
        <span className="files-toolbar__summary" data-testid="files-summary">
          {`当前目录：${directoryListing.directories.length} 个文件夹，${directoryListing.files.length} 个文件 · 仅你自己可见`}
        </span>
      </div>
      <div className="files-upload-hint" data-testid="files-upload-hint">
        上传的文件保存在 files/ 目录。
      </div>
      <nav className="files-breadcrumb" data-testid="files-breadcrumb" aria-label="文件目录">
        <ol className="files-breadcrumb__list">
          {breadcrumbs.map((item) => (
            <li key={item.testId} className="files-breadcrumb__item">
              <button
                type="button"
                className="files-breadcrumb__link"
                data-testid={item.testId}
                aria-current={item.isCurrent ? 'page' : undefined}
                onClick={() => enterDirectory(item.path)}
              >
                {item.isRoot ? (
                  <>
                    <FolderOutlined aria-hidden />
                    根目录
                  </>
                ) : (
                  item.name
                )}
              </button>
            </li>
          ))}
        </ol>
      </nav>

      {uploadError && (
        <div role="alert" data-testid="files-upload-error" className="files-alert">
          <Alert type="error" showIcon title="无法上传文件" description={uploadError} />
        </div>
      )}
      {actionError && (
        <div role="alert" data-testid="files-action-error" className="files-alert">
          <Alert
            type="error"
            showIcon
            title="无法删除文件"
            description={actionError}
            action={
              failedDelete ? (
                <Button
                  size="small"
                  onClick={() => {
                    setActionError(null)
                    setPendingDelete(failedDelete)
                  }}
                  data-testid="files-action-retry"
                >
                  重试
                </Button>
              ) : undefined
            }
          />
        </div>
      )}

      {error !== null && error !== undefined ? (
        <div className="card" data-testid="files-error" role="alert">
          <Alert
            type="error"
            showIcon
            title="加载文件失败"
            description={
              <div>
                <p>请稍后重试；如果一直失败，请联系管理员。</p>
                <details className="tech-details">
                  <summary>技术信息（供管理员排查）</summary>
                  <pre>{errorMessage(error)}</pre>
                </details>
              </div>
            }
            action={
              <Button size="small" onClick={() => void loadFiles()} data-testid="files-retry">
                重试
              </Button>
            }
          />
        </div>
      ) : files === null && loading ? (
        <div className="card" data-testid="files-loading" role="status">
          <LoadingBlock label="正在加载文件…" rows={4} />
        </div>
      ) : currentDir === '' && files !== null && files.length === 0 ? (
        <div className="card" data-testid="files-empty">
          <EmptyState
            icon={<FolderOutlined />}
            title="还没有文件"
            description="上传代码或脚本文件；这些文件只有你能看到和使用。"
            action={
              <Button
                type="primary"
                icon={<UploadOutlined />}
                loading={uploading}
                onClick={() => fileInputRef.current?.click()}
                data-testid="files-empty-upload"
              >
                上传文件
              </Button>
            }
          />
        </div>
      ) : query.trim() !== '' &&
        filteredListing.directories.length === 0 &&
        filteredListing.files.length === 0 ? (
        <div className="card" data-testid="files-no-results">
          <EmptyState title="没有找到匹配的文件或目录" description="换个关键词试试。" />
        </div>
      ) : currentDir !== '' &&
        directoryListing.directories.length === 0 &&
        directoryListing.files.length === 0 ? (
        <div className="card" data-testid="files-dir-empty">
          <EmptyState
            icon={<FolderOutlined />}
            title="这个目录还是空的"
            description="当前目录没有文件或子目录；上传的文件保存在 files/ 目录。"
            action={
              <Button
                type="primary"
                icon={<UploadOutlined />}
                loading={uploading}
                onClick={() => fileInputRef.current?.click()}
                data-testid="files-dir-empty-upload"
              >
                上传文件
              </Button>
            }
          />
        </div>
      ) : (
        <div className="card files-list-card">
          <div className="files-list__head" aria-hidden="true">
            <span>文件名 / 路径</span>
            <span>语言</span>
            <span>大小</span>
            <span>修改时间</span>
            <span>操作</span>
          </div>
          <ul className="files-list" aria-label="我的文件" data-testid="files-table">
            {filteredListing.directories.map((dir) => {
              const slug = codeAssetSlug(dir.path)
              return (
                <li
                  key={`dir:${dir.path}`}
                  className="files-row files-row--folder"
                  data-testid={`files-folder-row-${slug}`}
                  data-dir={dir.path}
                >
                  <div className="files-row__main">
                    <div className="files-row__title">
                      <FolderOutlined className="files-folder__icon" aria-hidden />
                      <button
                        type="button"
                        className="files-folder__name"
                        data-testid={`files-folder-${slug}`}
                        aria-label={`进入目录 ${dir.path}`}
                        onClick={() => enterDirectory(dir.path)}
                      >
                        {dir.name}
                      </button>
                    </div>
                    <span className="files-row__path mono muted">{formatDirectoryPath(dir.path)}</span>
                  </div>
                  <div className="files-row__meta">
                    <span className="files-row__language">文件夹</span>
                    <span className="files-row__size">{`${dir.fileCount} 个文件`}</span>
                    <span className="files-row__time">
                      {dir.latestModifiedAt ? formatDateTime(dir.latestModifiedAt) : '—'}
                    </span>
                  </div>
                  <div className="files-row__actions">
                    <Button
                      type="text"
                      onClick={() => enterDirectory(dir.path)}
                      data-testid={`files-open-${slug}`}
                    >
                      进入
                    </Button>
                  </div>
                </li>
              )
            })}
            {filteredListing.files.map((file) => {
              const slug = codeAssetSlug(file.path)
              const filename = codeAssetFileName(file.path)
              return (
                <li
                  key={file.path}
                  className="files-row"
                  data-testid={`files-row-${slug}`}
                  data-path={file.path}
                >
                  <div className="files-row__main">
                    <span className="files-row__name mono">{filename}</span>
                    <span className="files-row__path mono muted">{file.path}</span>
                  </div>
                  <div className="files-row__meta">
                    <span className="files-row__language">{codeAssetLanguageLabel(file.path)}</span>
                    <span className="files-row__size">{formatAssetByteCounter(file.bytes)}</span>
                    <span className="files-row__time">{formatDateTime(file.modifiedAt)}</span>
                  </div>
                  <div className="files-row__actions">
                    <Button
                      type="text"
                      icon={<EditOutlined />}
                      aria-label={`在线编辑 ${filename}`}
                      onClick={() => setEditingFile(file)}
                      data-testid={`files-edit-${slug}`}
                    >
                      在线编辑
                    </Button>
                    <Button
                      type="text"
                      danger
                      icon={<DeleteOutlined />}
                      aria-label={`删除文件 ${filename}`}
                      onClick={() => openDelete(file)}
                      data-testid={`files-delete-${slug}`}
                    >
                      删除
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      <Modal
        open={pendingOverwrite !== null}
        title={pendingOverwrite ? `覆盖已有文件「${pendingOverwrite.fileName}」？` : '覆盖已有文件？'}
        onCancel={cancelOverwrite}
        footer={
          <div className="modal-footer">
            <Button
              onClick={cancelOverwrite}
              disabled={overwriteBusy}
              data-testid="files-overwrite-cancel"
            >
              取消
            </Button>
            <Button
              type="primary"
              danger
              loading={overwriteBusy}
              onClick={() => void confirmOverwrite()}
              data-testid="files-overwrite-ok"
            >
              覆盖文件
            </Button>
          </div>
        }
        width={520}
        rootClassName="files-overwrite-modal"
        keyboard
        mask={{ closable: false }}
        destroyOnHidden
      >
        {pendingOverwrite && (
          <div data-testid="files-overwrite-confirm" className="files-confirm">
            <p>
              「{pendingOverwrite.fileName}」已存在。上传会覆盖它的全部内容；你其他使用这个文件的作业再次运行时也会读到新内容，且覆盖后无法恢复。
            </p>
            {pendingOverwrite.existingBytes > 0 && (
              <p className="muted">现有文件大小：{formatAssetByteCounter(pendingOverwrite.existingBytes)}</p>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={pendingDelete !== null}
        title={pendingDelete ? `删除文件「${codeAssetFileName(pendingDelete.path)}」？` : '删除文件？'}
        onCancel={cancelDelete}
        footer={
          <div className="modal-footer">
            <Button onClick={cancelDelete} disabled={deleteBusy} data-testid="files-delete-cancel">
              取消
            </Button>
            <Button
              type="primary"
              danger
              loading={deleteBusy}
              onClick={() => void confirmDelete()}
              data-testid="files-delete-ok"
            >
              删除文件
            </Button>
          </div>
        }
        width={520}
        rootClassName="files-delete-modal"
        keyboard
        mask={{ closable: false }}
        destroyOnHidden
      >
        {pendingDelete && (
          <div data-testid="files-delete-confirm" className="files-confirm">
            <p>
              删除后无法恢复。使用这个文件的作业（包括已发布的）下次运行时可能会失败；历史运行记录不受影响。
            </p>
          </div>
        )}
      </Modal>

      <AssetEditorModal
        open={editingFile !== null}
        nodeTypeCode="general.code"
        nodeKey={editingFile ? codeAssetFileName(editingFile.path) : 'file'}
        language={editLanguage}
        initialPath={editingFile?.path ?? ''}
        pathLocked
        onClose={() => setEditingFile(null)}
        onSaved={() => {
          setEditingFile(null)
          void loadFiles()
        }}
      />
    </div>
  )
}
