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
import type { CodeAsset, CodeAssetFile, JobResourceFile, JobSummary } from '../api/types'
import { useAuth } from '../auth/AuthContext'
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
import { describeJobResourceError, toJobResourceRef, validateJobResourcePath } from '../utils/jobResources'
import {
  buildFileBreadcrumbs,
  buildFileTree,
  formatDirectoryPath,
  listDirectoryFromTree,
  normalizeDirectoryPath,
  searchDirectoryListing,
} from '../utils/fileTree'

type FilesScope = 'personal' | 'jobs'

interface PendingOverwrite {
  /** 个人共享 API 的路径，或作业资源逻辑路径 */
  path: string
  fileName: string
  content: string
  existingSha: string
  existingBytes: number
  scope: 'personal' | 'job'
  jobCode: string | null
  targetDir: string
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
  const auth = useAuth()
  const canEditJobResources = auth.user?.role === 'admin' || auth.user?.role === 'editor'
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const loadSeqRef = useRef(0)
  const [files, setFiles] = useState<CodeAssetFile[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [scope, setScope] = useState<FilesScope | null>(null)
  const [selectedJobCode, setSelectedJobCode] = useState<string | null>(null)
  const [currentDir, setCurrentDir] = useState('')
  const [query, setQuery] = useState('')
  const [jobs, setJobs] = useState<JobSummary[] | null>(null)
  const [jobsLoading, setJobsLoading] = useState(false)
  const [jobsError, setJobsError] = useState<unknown>(null)
  const [jobResourceCounts, setJobResourceCounts] = useState<Record<string, number | null>>({})
  const [jobResources, setJobResources] = useState<JobResourceFile[] | null>(null)
  const [jobResourcesLoading, setJobResourcesLoading] = useState(false)
  const [jobResourcesError, setJobResourcesError] = useState<unknown>(null)
  const jobLoadSeqRef = useRef(0)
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

  const loadJobs = useCallback(async (): Promise<void> => {
    setJobsLoading(true)
    setJobsError(null)
    try {
      const collected: JobSummary[] = []
      const size = 100
      let page = 1
      for (let guard = 0; guard < 100; guard += 1) {
        const res = await api.listJobs({ page, size })
        collected.push(...res.items)
        if (res.items.length === 0 || collected.length >= res.total || res.items.length < size) break
        page += 1
      }
      setJobs(collected)
      // 作业行展示资源数：列表接口不含计数，按作业读取各自资源清单；失败的作业标为未知，不影响进入目录
      setJobResourceCounts({})
      void Promise.all(
        collected.map(async (job) => {
          try {
            const res = await api.listJobResources(job.code)
            return [job.code, Array.isArray(res?.items) ? res.items.length : 0] as const
          } catch {
            return [job.code, null] as const
          }
        }),
      ).then((entries) => {
        setJobResourceCounts(Object.fromEntries(entries))
      })
    } catch (err) {
      setJobsError(err)
      setJobs((prev) => prev ?? [])
    } finally {
      setJobsLoading(false)
    }
  }, [])

  const loadJobResources = useCallback(async (jobCode: string): Promise<void> => {
    const seq = ++jobLoadSeqRef.current
    setJobResourcesLoading(true)
    setJobResourcesError(null)
    try {
      const res = await api.listJobResources(jobCode)
      if (seq !== jobLoadSeqRef.current) return
      const items = Array.isArray(res?.items) ? res.items : []
      setJobResources(items.filter((item) => item && typeof item.path === 'string' && typeof item.bytes === 'number'))
    } catch (err) {
      if (seq !== jobLoadSeqRef.current) return
      setJobResourcesError(err)
      setJobResources((prev) => prev ?? [])
    } finally {
      if (seq === jobLoadSeqRef.current) setJobResourcesLoading(false)
    }
  }, [])

  useEffect(() => {
    if (scope === 'jobs' && selectedJobCode) {
      setJobResources(null)
      void loadJobResources(selectedJobCode)
    } else {
      setJobResources(null)
      setJobResourcesError(null)
    }
  }, [scope, selectedJobCode, loadJobResources])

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

  const viewingJob = scope === 'jobs' && selectedJobCode !== null
  // 作业资源写入需要 edit 能力；viewer/operator 可浏览作业目录，但只对个人共享文件显示写入动作
  const canWriteCurrent = !viewingJob || canEditJobResources
  const selectedJob = useMemo(
    () => (selectedJobCode ? jobs?.find((job) => job.code === selectedJobCode) ?? null : null),
    [jobs, selectedJobCode],
  )
  const activeTreeFiles: CodeAssetFile[] = viewingJob ? (jobResources ?? []) : scope === 'personal' ? (files ?? []) : []
  const fileTree = useMemo(() => buildFileTree(activeTreeFiles), [activeTreeFiles])
  const directoryListing = useMemo(
    () => listDirectoryFromTree(fileTree, scope === null || (scope === 'jobs' && !selectedJobCode) ? '' : currentDir),
    [fileTree, scope, selectedJobCode, currentDir],
  )
  const filteredListing = useMemo(
    () => searchDirectoryListing(directoryListing, query),
    [directoryListing, query],
  )
  const personalBreadcrumbs = useMemo(() => buildFileBreadcrumbs(currentDir), [currentDir])

  const resetQuery = (): void => setQuery('')

  const showRoot = (): void => {
    setScope(null)
    setSelectedJobCode(null)
    setCurrentDir('')
    resetQuery()
  }

  const enterScope = (next: FilesScope): void => {
    setScope(next)
    setSelectedJobCode(null)
    setCurrentDir('')
    resetQuery()
    if (next === 'jobs') void loadJobs()
    else void loadFiles()
  }

  const enterJob = (jobCode: string): void => {
    setScope('jobs')
    setSelectedJobCode(jobCode)
    setCurrentDir('')
    resetQuery()
  }

  const enterDirectory = (dirPath: string): void => {
    if (scope === null || (scope === 'jobs' && !selectedJobCode)) return
    const next = normalizeDirectoryPath(dirPath)
    if (next === currentDir) return
    setCurrentDir(next)
    resetQuery()
  }

  const refreshCurrent = useCallback(async (): Promise<void> => {
    if (scope === 'personal') {
      await loadFiles()
    } else if (scope === 'jobs' && selectedJobCode) {
      await loadJobResources(selectedJobCode)
    } else if (scope === 'jobs') {
      await loadJobs()
    } else {
      await loadFiles()
    }
  }, [scope, selectedJobCode, loadFiles, loadJobResources, loadJobs])

  const scopeBreadcrumbs = useMemo(() => {
    const items: Array<{ name: string; testId: string; isCurrent: boolean; onSelect: () => void }> = [
      { name: '根目录', testId: 'files-breadcrumb-root', isCurrent: scope === null, onSelect: showRoot },
    ]
    if (scope === null) return items
    if (scope === 'personal') {
      items.push({
        name: '我的共享',
        testId: 'files-breadcrumb-scope-personal',
        isCurrent: currentDir === '',
        onSelect: () => {
          setCurrentDir('')
          resetQuery()
        },
      })
      for (const crumb of personalBreadcrumbs.slice(1)) {
        items.push({
          name: crumb.name,
          testId: crumb.testId,
          isCurrent: crumb.isCurrent,
          onSelect: () => enterDirectory(crumb.path),
        })
      }
      return items
    }
    items.push({
      name: '作业资源',
      testId: 'files-breadcrumb-scope-jobs',
      isCurrent: selectedJobCode === null,
      onSelect: () => {
        setSelectedJobCode(null)
        setCurrentDir('')
        resetQuery()
      },
    })
    if (!selectedJobCode) return items
    items.push({
      name: selectedJob?.name ? `${selectedJob.name}（${selectedJobCode}）` : selectedJobCode,
      testId: `files-breadcrumb-job-${codeAssetSlug(selectedJobCode)}`,
      isCurrent: currentDir === '',
      onSelect: () => {
        setCurrentDir('')
        resetQuery()
      },
    })
    const jobSlug = codeAssetSlug(selectedJobCode)
    for (const crumb of personalBreadcrumbs.slice(1)) {
      items.push({
        name: crumb.name,
        testId: `files-breadcrumb-job-${jobSlug}-${codeAssetSlug(crumb.path)}`,
        isCurrent: crumb.isCurrent,
        onSelect: () => enterDirectory(crumb.path),
      })
    }
    return items
  }, [scope, currentDir, personalBreadcrumbs, selectedJob, selectedJobCode])

  const enterPersonalFilesAfterUpload = (): void => {
    setScope('personal')
    setSelectedJobCode(null)
    setCurrentDir('files')
    resetQuery()
  }

  const enterJobFilesAfterUpload = (jobCode: string, targetDir: string): void => {
    setScope('jobs')
    setSelectedJobCode(jobCode)
    setCurrentDir(targetDir)
    resetQuery()
  }

  const handleUploadChange = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setUploadError(null)
    setActionError(null)
    setFailedDelete(null)
    if (scope === 'jobs' && !selectedJobCode) {
      setUploadError('请先进入某个作业，再上传作业资源。')
      return
    }
    const targetJob = scope === 'jobs' && selectedJobCode ? selectedJobCode : null
    const targetDir = currentDir || 'files'
    if (targetJob && !canEditJobResources) {
      setUploadError('需要编辑权限才能修改作业资源。')
      return
    }
    let jobPathCheck: { path: string; fileName: string } | null = null
    if (targetJob) {
      // 作业资源允许任意扩展名（例如 general.file_read 的配置文本），只校验路径安全、大小与 UTF-8 文本
      const checked = validateJobResourcePath(`${targetDir}/${file.name}`)
      if (!checked.ok) {
        setUploadError(checked.message)
        return
      }
      jobPathCheck = { path: checked.path, fileName: codeAssetFileName(checked.path) }
    } else {
      const baseCheck = validateCodeAssetFileUpload({ fileName: file.name })
      if (!baseCheck.ok) {
        setUploadError(baseCheck.message)
        return
      }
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
      let fullCheck = jobPathCheck
      if (!fullCheck) {
        const checked = validateCodeAssetFileUpload({ fileName: file.name, content: decoded.content })
        if (!checked.ok) {
          setUploadError(checked.message)
          return
        }
        fullCheck = { path: checked.path, fileName: checked.fileName }
      }
      if (targetJob) {
        const logicalPath = fullCheck.path
        let existing: { sha256: string; bytes: number } | null = null
        try {
          const res = await api.getJobResource(targetJob, logicalPath)
          existing = { sha256: res.sha256, bytes: res.bytes }
        } catch (err) {
          if (isApiError(err) && (err.code === 'job_resource_not_found' || err.code === 'asset_not_found' || err.status === 404)) {
            existing = null
          } else {
            throw err
          }
        }
        if (existing) {
          setPendingOverwrite({
            path: logicalPath,
            fileName: fullCheck.fileName,
            content: decoded.content,
            existingSha: existing.sha256,
            existingBytes: existing.bytes,
            scope: 'job',
            jobCode: targetJob,
            targetDir,
          })
          return
        }
        await api.saveJobResource(targetJob, { path: logicalPath, content: decoded.content, expectedSha256: null })
        message.success(`已上传「${fullCheck.fileName}」`)
        setUploadError(null)
        enterJobFilesAfterUpload(targetJob, targetDir)
        await loadJobResources(targetJob)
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
          scope: 'personal',
          jobCode: null,
          targetDir: 'files',
        })
        return
      }
      await api.saveCodeAsset({ path: fullCheck.path, content: decoded.content, expectedSha256: null })
      message.success(`已上传「${fullCheck.fileName}」`)
      setUploadError(null)
      enterPersonalFilesAfterUpload()
      await loadFiles()
    } catch (err) {
      setUploadError(targetJob ? describeJobResourceError(err, 'save').description : describeCodeAssetUploadError(err))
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
      if (pending.scope === 'job' && pending.jobCode) {
        await api.saveJobResource(pending.jobCode, {
          path: pending.path,
          content: pending.content,
          expectedSha256: pending.existingSha,
        })
        setPendingOverwrite(null)
        message.success(`已上传「${pending.fileName}」`)
        enterJobFilesAfterUpload(pending.jobCode, pending.targetDir)
        await loadJobResources(pending.jobCode)
      } else {
        await api.saveCodeAsset({
          path: pending.path,
          content: pending.content,
          expectedSha256: pending.existingSha,
        })
        setPendingOverwrite(null)
        message.success(`已上传「${pending.fileName}」`)
        enterPersonalFilesAfterUpload()
        await loadFiles()
      }
      restoreFocusTo('files-upload')
    } catch (err) {
      const jobScoped = pendingOverwrite?.scope === 'job'
      setPendingOverwrite(null)
      setUploadError(jobScoped ? describeJobResourceError(err, 'save').description : describeCodeAssetUploadError(err))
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
      if (viewingJob && selectedJobCode) {
        await api.deleteJobResource(selectedJobCode, target.path)
      } else {
        await api.deleteCodeAsset(target.path)
      }
      setPendingDelete(null)
      message.success(`已删除「${codeAssetFileName(target.path)}」`)
      await refreshCurrent()
      restoreFocusTo('files-upload')
    } catch (err) {
      setPendingDelete(null)
      setActionError(viewingJob ? describeJobResourceError(err, 'save').description : describeCodeAssetDeleteError(err))
      setFailedDelete(target)
      restoreFocusTo(`files-delete-${codeAssetSlug(target.path)}`)
    } finally {
      setDeleteBusy(false)
    }
  }

  const editLanguage = editingFile ? codeLanguageFromPath(editingFile.path) ?? 'python' : 'python'

  const scopeRows: Array<{ id: FilesScope; name: string; description: string; meta: string }> = [
    { id: 'jobs', name: '作业资源', description: '每个作业独立的代码、脚本与配置文件', meta: '按作业进入' },
    { id: 'personal', name: '我的共享', description: '仅你自己可见的个人共享文件（旧路径默认引用这里）', meta: '个人文件' },
  ]
  const q = query.trim().toLowerCase()
  const filteredScopeRows = q ? scopeRows.filter((row) => row.name.toLowerCase().includes(q) || row.description.toLowerCase().includes(q)) : scopeRows
  const filteredJobs = (jobs ?? []).filter((job) => {
    if (!q) return true
    return job.name.toLowerCase().includes(q) || job.code.toLowerCase().includes(q)
  })
  const atScopeRoot = scope === null
  const atJobsList = scope === 'jobs' && selectedJobCode === null
  const summaryFolders = atScopeRoot ? scopeRows.length : atJobsList ? (jobs?.length ?? 0) : directoryListing.directories.length
  const summaryFiles = atScopeRoot || atJobsList ? 0 : directoryListing.files.length
  const summarySuffix =
    scope === 'jobs'
      ? selectedJobCode
        ? ' · 作业资源随作业发布并固定'
        : ' · 选择作业进入资源目录'
      : scope === 'personal'
        ? ' · 仅你自己可见'
        : ' · 请选择作用域'
  const uploadHintText =
    scope === 'jobs' && selectedJobCode
      ? currentDir
        ? `上传的文件保存在当前作业的 ${currentDir}/ 目录；作业资源随作业发布并固定。`
        : '上传的文件保存在当前作业的 files/ 目录；作业资源随作业发布并固定。'
      : scope === 'jobs'
        ? '请先进入某个作业；作业资源按作业隔离并随作业发布固定。'
        : '上传的文件保存在 files/ 目录。'
  const refreshLoading =
    scope === 'personal'
      ? loading && files !== null
      : scope === 'jobs'
        ? selectedJobCode
          ? jobResourcesLoading
          : jobsLoading
        : false

  const renderTreeCard = (visible: typeof filteredListing) => (
    <div className="card files-list-card">
      <div className="files-list__head" aria-hidden="true">
        <span>文件名 / 路径</span>
        <span>语言</span>
        <span>大小</span>
        <span>修改时间</span>
        <span>操作</span>
      </div>
      <ul className="files-list" aria-label="我的文件" data-testid="files-table">
        {visible.directories.map((dir) => {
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
        {visible.files.map((file) => {
          const slug = codeAssetSlug(file.path)
          const filename = codeAssetFileName(file.path)
          return (
            <li
              key={`file:${file.path}`}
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
              {canWriteCurrent && (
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
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )

  const noResultsCard = (
    <div className="card" data-testid="files-no-results">
      <EmptyState title="没有找到匹配的文件或目录" description="换个关键词试试。" />
    </div>
  )
  const dirEmptyCard = (
    <div className="card" data-testid="files-dir-empty">
      <EmptyState
        icon={<FolderOutlined />}
        title="这个目录还是空的"
        description={
          canWriteCurrent
            ? '当前目录没有文件或子目录；上传的文件保存在对应目录。'
            : '当前目录没有文件或子目录；当前角色只能查看作业资源。'
        }
        action={
          canWriteCurrent ? (
            <Button
              type="primary"
              icon={<UploadOutlined />}
              loading={uploading}
              onClick={() => fileInputRef.current?.click()}
              data-testid="files-dir-empty-upload"
            >
              上传文件
            </Button>
          ) : undefined
        }
      />
    </div>
  )
  const dirHasEntries = directoryListing.directories.length > 0 || directoryListing.files.length > 0
  const filteredHasEntries = filteredListing.directories.length > 0 || filteredListing.files.length > 0

  return (
    <div className="page files-page" data-testid="files-page">
      <PageHeader
        title="文件管理"
        description={
          <span className="files-header__desc">
            管理自己的代码、脚本与作业配置文本；作业资源按作业隔离并随作业发布固定，我的共享仅你自己可见。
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
              onClick={() => void refreshCurrent()}
              loading={refreshLoading}
              data-testid="files-refresh"
            >
              刷新
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              className="sr-only"
              data-testid="files-upload-input"
              accept={scope === 'jobs' && selectedJobCode ? undefined : CODE_ASSET_EXTENSIONS.join(',')}
              aria-label="上传文件"
              onChange={(event) => void handleUploadChange(event)}
            />
            <Button
              type="primary"
              icon={<UploadOutlined />}
              loading={uploading}
              disabled={(scope === 'jobs' && !selectedJobCode) || (viewingJob && !canEditJobResources)}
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
          {`当前目录：${summaryFolders} 个文件夹，${summaryFiles} 个文件${summarySuffix}`}
        </span>
      </div>
      <div className="files-upload-hint" data-testid="files-upload-hint">
        {uploadHintText}
      </div>
      <nav className="files-breadcrumb" data-testid="files-breadcrumb" aria-label="文件目录">
        <ol className="files-breadcrumb__list">
          {scopeBreadcrumbs.map((item) => (
            <li key={item.testId} className="files-breadcrumb__item">
              <button
                type="button"
                className="files-breadcrumb__link"
                data-testid={item.testId}
                aria-current={item.isCurrent ? 'page' : undefined}
                onClick={item.onSelect}
              >
                {item.name}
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

      {scope === null ? (
        filteredScopeRows.length === 0 ? noResultsCard : (
          <div className="card files-list-card">
            <div className="files-list__head" aria-hidden="true">
              <span>名称 / 说明</span><span>类型</span><span>范围</span><span>说明</span><span>操作</span>
            </div>
            <ul className="files-list" aria-label="文件作用域" data-testid="files-table">
              {filteredScopeRows.map((row) => (
                <li key={row.id} className="files-row files-row--folder" data-testid={`files-scope-row-${row.id}`}>
                  <div className="files-row__main">
                    <div className="files-row__title">
                      <FolderOutlined className="files-folder__icon" aria-hidden />
                      <button
                        type="button"
                        className="files-folder__name"
                        data-testid={row.id === 'jobs' ? 'files-scope-jobs' : 'files-scope-personal'}
                        aria-label={`进入${row.name}`}
                        onClick={() => enterScope(row.id)}
                      >
                        {row.name}
                      </button>
                    </div>
                    <span className="files-row__path muted">{row.description}</span>
                  </div>
                  <div className="files-row__meta">
                    <span className="files-row__language">文件夹</span>
                    <span className="files-row__size">{row.meta}</span>
                    <span className="files-row__time">—</span>
                  </div>
                  <div className="files-row__actions">
                    <Button type="text" onClick={() => enterScope(row.id)} data-testid={`files-open-scope-${row.id}`}>
                      进入
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )
      ) : scope === 'personal' ? (
        error !== null && error !== undefined ? (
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
        ) : files === null ? (
          <div className="card" data-testid="files-loading" role="status">
            <LoadingBlock label="正在加载文件…" rows={4} />
          </div>
        ) : currentDir === '' && files.length === 0 ? (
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
        ) : q !== '' && !filteredHasEntries ? noResultsCard
        : currentDir !== '' && !dirHasEntries ? dirEmptyCard
        : renderTreeCard(filteredListing)
      ) : selectedJobCode === null ? (
        jobsError !== null && jobsError !== undefined ? (
          <div className="card" data-testid="files-jobs-error" role="alert">
            <Alert
              type="error"
              showIcon
              title="加载作业列表失败"
              description={errorMessage(jobsError)}
              action={<Button size="small" onClick={() => void loadJobs()} data-testid="files-jobs-retry">重试</Button>}
            />
          </div>
        ) : jobs === null ? (
          <div className="card" data-testid="files-jobs-loading" role="status">
            <LoadingBlock label="正在加载作业列表…" rows={4} />
          </div>
        ) : jobs.length === 0 ? (
          <div className="card" data-testid="files-jobs-empty">
            <EmptyState icon={<FolderOutlined />} title="还没有作业" description="先在作业管理中创建作业，再回来管理作业资源。" />
          </div>
        ) : filteredJobs.length === 0 ? noResultsCard : (
          <div className="card files-list-card">
            <div className="files-list__head" aria-hidden="true">
              <span>作业名 / 编码</span><span>类型</span><span>状态</span><span>最近更新</span><span>操作</span>
            </div>
            <ul className="files-list" aria-label="作业资源" data-testid="files-table">
              {filteredJobs.map((job) => {
                const slug = codeAssetSlug(job.code)
                return (
                  <li key={job.code} className="files-row files-row--folder" data-testid={`files-job-row-${slug}`} data-job={job.code}>
                    <div className="files-row__main">
                      <div className="files-row__title">
                        <FolderOutlined className="files-folder__icon" aria-hidden />
                        <button
                          type="button"
                          className="files-folder__name"
                          data-testid={`files-job-${slug}`}
                          aria-label={`进入作业 ${job.code}`}
                          onClick={() => enterJob(job.code)}
                        >
                          {job.name}
                        </button>
                      </div>
                      <span className="files-row__path mono muted">
                        {job.code} ·{' '}
                        {jobResourceCounts[job.code] === undefined
                          ? '资源数读取中…'
                          : jobResourceCounts[job.code] === null
                            ? '资源数未知'
                            : `${jobResourceCounts[job.code]} 个资源`}
                      </span>
                    </div>
                    <div className="files-row__meta">
                      <span className="files-row__language">作业</span>
                      <span className="files-row__size">{job.enabled ? '已启用' : '已停用'}</span>
                      <span className="files-row__time">{formatDateTime(job.updatedAt)}</span>
                    </div>
                    <div className="files-row__actions">
                      <Button type="text" onClick={() => enterJob(job.code)} data-testid={`files-open-job-${slug}`}>
                        进入
                      </Button>
                    </div>
                  </li>
                )
              })}
            </ul>
          </div>
        )
      ) : jobResourcesError !== null && jobResourcesError !== undefined ? (
        <div className="card" data-testid="files-job-resources-error" role="alert">
          <Alert
            type="error"
            showIcon
            title="加载作业资源失败"
            description={errorMessage(jobResourcesError)}
            action={
              <Button size="small" onClick={() => selectedJobCode && void loadJobResources(selectedJobCode)} data-testid="files-job-resources-retry">
                重试
              </Button>
            }
          />
        </div>
      ) : jobResources === null ? (
        <div className="card" data-testid="files-job-resources-loading" role="status">
          <LoadingBlock label="正在加载作业资源…" rows={4} />
        </div>
      ) : currentDir === '' && jobResources.length === 0 ? (
        <div className="card" data-testid="files-job-empty">
          <EmptyState
            icon={<FolderOutlined />}
            title="这个作业还没有资源文件"
            description={
              canEditJobResources
                ? '上传文件到 jobs/、scripts/ 或 files/，或在作业编辑器中创建。'
                : '当前角色只能查看作业资源，不能上传或修改。'
            }
            action={
              canEditJobResources ? (
                <Button
                  type="primary"
                  icon={<UploadOutlined />}
                  loading={uploading}
                  onClick={() => fileInputRef.current?.click()}
                  data-testid="files-job-empty-upload"
                >
                  上传文件
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : q !== '' && !filteredHasEntries ? noResultsCard
      : currentDir !== '' && !dirHasEntries ? dirEmptyCard
      : renderTreeCard(filteredListing)}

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
        initialPath={editingFile ? (viewingJob ? toJobResourceRef(editingFile.path) : editingFile.path) : ''}
        jobCode={viewingJob ? selectedJobCode ?? undefined : undefined}
        pathLocked
        onClose={() => setEditingFile(null)}
        onSaved={() => {
          setEditingFile(null)
          void refreshCurrent()
        }}
      />
    </div>
  )
}
