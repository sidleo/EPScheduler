import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Alert, App, Button, Input, Modal, Tooltip } from 'antd'
import {
  ExclamationCircleOutlined,
  FileTextOutlined,
  ReloadOutlined,
  SaveOutlined,
} from '@ant-design/icons'
import { InfoTip } from '../../components/InfoTip'
import { api, isApiError } from '../../api/client'
import {
  CODE_ASSET_MAX_LABEL,
  CODE_LANGUAGE_EXTENSIONS,
  CODE_LANGUAGE_LABEL,
  MAX_CODE_ASSET_BYTES,
  codeAssetBytes,
  codeAssetDirectory,
  codeAssetFileName,
  codeLanguageFromPath,
  createSingleFlightGuard,
  describeCodeAssetError,
  formatAssetByteCounter,
  languageExtensionIssue,
  normalizeCodeLanguage,
  suggestCodeAssetPath,
} from '../../utils/codeAsset'
import {
  describeJobResourceError,
  isJobResourceRef,
  jobResourceLogicalPath,
  toJobResourceRef,
} from '../../utils/jobResources'

const PATH_INPUT_ID = 'asset-editor-path-input'
const CONTENT_TEXTAREA_ID = 'asset-editor-content-input'

export interface AssetEditorModalProps {
  open: boolean
  nodeTypeCode: 'general.code' | 'general.script'
  nodeKey: string
  /** 节点配置里的 language（python / javascript / typescript，缺省 python） */
  language: unknown
  /** 当前节点配置中已保存的代码文件路径（可能为空） */
  initialPath: string
  /** 关闭弹窗（不写回配置） */
  onClose: () => void
  /** 保存成功：回传服务端确认后的路径；父组件负责把路径写回节点配置并关闭弹窗 */
  onSaved: (path: string) => void
  /** 固定路径的现有文件模式（/files 文件管理页）：只读显示完整路径，不显示可编辑文件名/打开或创建按钮 */
  pathLocked?: boolean
  /** 当前作业编码（传入后，空路径/新建默认使用该作业的 job:// 作用域；无前缀旧路径仍读写个人共享） */
  jobCode?: string
  /** 发起在线编辑时的作用域选择；legacy 无前缀配置始终保持个人共享 */
  initialScope?: 'job' | 'personal'
}

/**
 * 在线代码/脚本文件编辑器：
 * 读取/新建文件 → 编辑 → 以 expectedSha256 乐观锁保存；冲突不覆盖，要求重新读取。
 */
export function AssetEditorModal({
  open,
  nodeTypeCode,
  nodeKey,
  language,
  initialPath,
  onClose,
  onSaved,
  pathLocked = false,
  jobCode,
  initialScope,
}: AssetEditorModalProps) {
  const { modal, message } = App.useApp()
  const lang = normalizeCodeLanguage(language)
  const allowedExtensions = CODE_LANGUAGE_EXTENSIONS[lang]
  const isScript = nodeTypeCode === 'general.script'
  const dirPrefix = `${codeAssetDirectory(nodeTypeCode)}/`
  const suggestedLogical = suggestCodeAssetPath(nodeTypeCode, nodeKey, lang)
  const suggestedPath = Boolean(jobCode) && initialScope !== 'personal' ? toJobResourceRef(suggestedLogical) : suggestedLogical
  const suggestedName = codeAssetFileName(suggestedLogical)
  const useJobScope =
    Boolean(jobCode) &&
    (isJobResourceRef(initialPath) ||
      (!initialPath.trim() && initialScope !== 'personal'))
  // 文件管理页固定路径的作业资源：允许任意扩展名的 UTF-8 文本（配置/数据文件）；节点代码编辑器仍强制语言扩展名
  const freeFormText = pathLocked && useJobScope
  const logicalForValidation = (value: string): string =>
    isJobResourceRef(value) ? jobResourceLogicalPath(value) : value
  const toDisplayName = (fullPath: string): string => {
    const raw = isJobResourceRef(fullPath) ? jobResourceLogicalPath(fullPath) : fullPath
    return raw.startsWith(dirPrefix) ? raw.slice(dirPrefix.length) : raw
  }
  const toFullPath = (input: string): string => {
    const value = input.trim()
    if (!value) return ''
    if (isJobResourceRef(value)) return toJobResourceRef(value)
    const logical = value.startsWith(dirPrefix) ? value : `${dirPrefix}${value}`
    return useJobScope ? toJobResourceRef(logical) : logical
  }

  const [pathInput, setPathInput] = useState('')
  const detectedLanguage = freeFormText ? codeLanguageFromPath(jobResourceLogicalPath(pathInput)) : lang
  const langLabel = detectedLanguage ? CODE_LANGUAGE_LABEL[detectedLanguage] : freeFormText ? '纯文本' : CODE_LANGUAGE_LABEL[lang]
  const [loadedPath, setLoadedPath] = useState<string | null>(null)
  const [loadedSha, setLoadedSha] = useState<string | null>(null)
  const [isNew, setIsNew] = useState(false)
  const [content, setContent] = useState('')
  const [baseline, setBaseline] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [saveError, setSaveError] = useState<unknown>(null)
  const [pathError, setPathError] = useState<string | null>(null)
  const loadSeqRef = useRef(0)
  const saveActionRef = useRef<() => void>(() => {})
  // 同步防重入守卫：React 的 saving 状态要等重渲染才生效，极快的双击/连按 Cmd+S 可能绕过它
  const saveGuardRef = useRef(createSingleFlightGuard())

  const dirty = content !== baseline
  const bytes = useMemo(() => codeAssetBytes(content), [content])
  const tooLarge = bytes > MAX_CODE_ASSET_BYTES
  const pathIssue = useMemo(
    () => (freeFormText ? null : languageExtensionIssue(logicalForValidation(pathInput), lang)),
    [pathInput, lang, freeFormText],
  )
  const trimmedPath = pathInput.trim()
  const pathChanged = loadedPath === null || trimmedPath !== loadedPath
  const editorDisabled = loading || saving || loadedPath === null || loadError !== null
  const canSave =
    !loading &&
    !saving &&
    loadedPath !== null &&
    !pathChanged &&
    pathIssue === null &&
    loadError === null &&
    (isNew || dirty) &&
    !tooLarge

  const describeEditorError = (err: unknown, operation: 'load' | 'save') => {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : ''
    const jobError = code.startsWith('job_resource_') || (useJobScope && code === 'invalid_asset_path')
    if (!jobError) return describeCodeAssetError(err, operation)
    const jobInfo = describeJobResourceError(err, operation)
    return {
      ...jobInfo,
      code,
      raw: err instanceof Error && err.message && err.message !== code ? err.message : undefined,
      canReload: Boolean(jobInfo.conflict) || code === 'job_resource_not_found',
    }
  }
  const errorInfo = saveError !== null ? describeEditorError(saveError, 'save') : null
  const loadErrorInfo = saveError === null && loadError !== null ? describeEditorError(loadError, 'load') : null
  const errorToShow = errorInfo ?? loadErrorInfo
  const displayPathIssue = pathError ?? (trimmedPath ? pathIssue : null)

  const loadAsset = useCallback(async (targetPath: string): Promise<void> => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setLoadError(null)
    setSaveError(null)
    setPathError(null)
    try {
      const jobScoped = isJobResourceRef(targetPath)
      if (jobScoped) {
        if (!jobCode) {
          setLoadedPath(null)
          setLoadedSha(null)
          setIsNew(false)
          setLoadError(new Error('作业尚未保存，无法读取作业资源'))
          return
        }
        const res = await api.getJobResource(jobCode, jobResourceLogicalPath(targetPath))
        if (seq !== loadSeqRef.current) return
        setLoadedPath(targetPath)
        setPathInput(targetPath)
        setLoadedSha(res.sha256)
        setContent(res.content)
        setBaseline(res.content)
        setIsNew(false)
        return
      }
      const res = await api.getCodeAsset(targetPath)
      if (seq !== loadSeqRef.current) return
      setLoadedPath(res.path)
      setPathInput(res.path)
      setLoadedSha(res.sha256)
      setContent(res.content)
      setBaseline(res.content)
      setIsNew(false)
    } catch (err) {
      if (seq !== loadSeqRef.current) return
      const notFound = isApiError(err) && (
        err.code === 'asset_not_found' ||
        err.code === 'job_resource_not_found' ||
        err.status === 404
      )
      if (notFound) {
        // 文件还不存在：空白新建；保存时以 expectedSha256 = null 创建（若期间被别人创建会收到冲突）
        setLoadedPath(targetPath)
        setPathInput(targetPath)
        setLoadedSha(null)
        setContent('')
        setBaseline('')
        setIsNew(true)
        setLoadError(null)
      } else {
        setLoadedPath(null)
        setLoadedSha(null)
        setIsNew(false)
        setLoadError(err)
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [jobCode])

  // 打开时重置，并自动读取当前配置路径（为空则用建议路径）
  useEffect(() => {
    if (!open) return undefined
    const startPath = initialPath.trim() || suggestedPath
    loadSeqRef.current += 1
    saveGuardRef.current.exit()
    setPathInput(startPath)
    setLoadedPath(null)
    setLoadedSha(null)
    setIsNew(false)
    setContent('')
    setBaseline('')
    setLoading(false)
    setSaving(false)
    setLoadError(null)
    setSaveError(null)
    setPathError(null)
    const issue = freeFormText ? null : languageExtensionIssue(logicalForValidation(startPath), lang)
    if (issue) {
      setPathError(issue)
      return undefined
    }
    void loadAsset(startPath)
    return undefined
  }, [open, initialPath, nodeTypeCode, nodeKey, lang, loadAsset, suggestedPath, freeFormText])

  // 打开后把初始焦点放到路径输入框（弹窗内；用户已操作时不抢焦点）
  useEffect(() => {
    if (!open || pathLocked) return undefined
    const timer = window.setTimeout(() => {
      const el = document.getElementById(PATH_INPUT_ID) as HTMLInputElement | null
      const active = document.activeElement as HTMLElement | null
      const idle =
        !active ||
        active === document.body ||
        active === document.documentElement ||
        active.classList.contains('ant-modal-close')
      if (el && idle) el.focus()
    }, 80)
    return () => window.clearTimeout(timer)
  }, [open, nodeKey, pathLocked])

  // 让可滚动的弹窗内容区可通过键盘聚焦滚动（axe: scrollable-region-focusable）
  useEffect(() => {
    if (!open) return undefined
    const timer = window.setTimeout(() => {
      document
        .querySelectorAll<HTMLElement>('.asset-editor-modal .ant-modal-body')
        .forEach((el) => el.setAttribute('tabindex', '0'))
    }, 60)
    return () => window.clearTimeout(timer)
  }, [open])

  // Cmd/Ctrl + S 保存（弹窗打开期间；确认弹窗出现时不触发）
  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 's') return
      if (document.querySelector('.ant-modal-confirm')) return
      event.preventDefault()
      event.stopPropagation()
      saveActionRef.current()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  const doClose = (): void => {
    loadSeqRef.current += 1
    saveGuardRef.current.exit()
    setLoading(false)
    setSaving(false)
    onClose()
  }

  /** 关闭/取消/Esc：有未保存修改时二次确认（默认焦点留在继续编辑） */
  const requestClose = (): void => {
    if (saving) return
    if (dirty) {
      modal.confirm({
        title: '要放弃未保存的修改吗？',
        icon: <ExclamationCircleOutlined />,
        content: '文件还没有保存，关闭后这次编辑会丢失。',
        okText: '放弃修改并关闭',
        cancelText: '继续编辑',
        okButtonProps: { danger: true },
        focusable: { autoFocusButton: 'cancel' },
        onOk: doClose,
      })
      return
    }
    doClose()
  }

  const confirmDiscardAnd = (actionTitle: string, actionText: string, onConfirm: () => void): void => {
    modal.confirm({
      title: actionTitle,
      icon: <ExclamationCircleOutlined />,
      content: '当前有尚未保存的修改。重新读取会用文件里的内容替换编辑器中的内容，未保存的修改将丢失。',
      okText: actionText,
      cancelText: '继续编辑',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: onConfirm,
    })
  }

  /** 点击「创建并打开 / 打开或创建」：文件名与扩展名校验通过后才读取；有未保存修改时先确认 */
  const handleLoadClick = (): void => {
    if (loading || saving) return
    const issue = freeFormText ? null : languageExtensionIssue(logicalForValidation(trimmedPath), lang)
    if (issue) {
      setPathError(issue)
      setLoadError(null)
      return
    }
    setPathError(null)
    setLoadError(null)
    if (dirty) {
      confirmDiscardAnd('要重新读取代码文件吗？', '丢弃修改并重新读取', () => void loadAsset(trimmedPath))
      return
    }
    void loadAsset(trimmedPath)
  }

  /** 保存冲突/文件被移除后的「重新读取最新内容」：需要确认丢弃本地修改 */
  const handleReloadFromError = (): void => {
    if (loading || saving) return
    const target = loadedPath ?? trimmedPath
    const issue = freeFormText ? null : languageExtensionIssue(logicalForValidation(target), lang)
    if (issue) {
      setPathError(issue)
      return
    }
    if (dirty) {
      confirmDiscardAnd('要丢弃本地修改并重新读取吗？', '丢弃修改并重新读取', () => void loadAsset(target))
      return
    }
    void loadAsset(target)
  }

  const handleSave = async (): Promise<void> => {
    // 先同步占位再判断状态：同一事件循环内的第二次触发（双击/连按快捷键）直接忽略
    if (!saveGuardRef.current.enter()) return
    try {
      if (!canSave || saving || !loadedPath) return
      const issue = freeFormText ? null : languageExtensionIssue(logicalForValidation(loadedPath), lang)
      if (issue) {
        setPathError(issue)
        return
      }
      if (codeAssetBytes(content) > MAX_CODE_ASSET_BYTES) return
      setSaving(true)
      setSaveError(null)
      try {
        const jobScoped = isJobResourceRef(loadedPath)
        if (jobScoped && !jobCode) throw new Error('作业尚未保存，无法保存作业资源')
        const res = jobScoped && jobCode
          ? await api.saveJobResource(jobCode, {
              path: jobResourceLogicalPath(loadedPath),
              content,
              expectedSha256: isNew ? null : loadedSha,
            })
          : await api.saveCodeAsset({
              path: loadedPath,
              content,
              expectedSha256: isNew ? null : loadedSha,
            })
        const savedPath = jobScoped ? toJobResourceRef(loadedPath) : res.path
        setLoadedPath(savedPath)
        setPathInput(savedPath)
        setLoadedSha(res.sha256)
        setIsNew(false)
        setBaseline(content)
        setSaveError(null)
        message.success(
          res.created
            ? `已创建并保存「${codeAssetFileName(logicalForValidation(savedPath))}」`
            : `已保存「${codeAssetFileName(logicalForValidation(savedPath))}」`,
        )
        onSaved(savedPath)
      } catch (err) {
        // 冲突/失败时保留本地编辑内容，绝不静默覆盖
        setSaveError(err)
      } finally {
        setSaving(false)
      }
    } finally {
      saveGuardRef.current.exit()
    }
  }

  saveActionRef.current = () => {
    if (!saveGuardRef.current.busy && canSave && !saving) void handleSave()
  }

  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Tab' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    if (editorDisabled) return
    const el = event.currentTarget
    const start = el.selectionStart ?? content.length
    const end = el.selectionEnd ?? start
    const next = `${content.slice(0, start)}  ${content.slice(end)}`
    setContent(next)
    window.requestAnimationFrame(() => {
      el.selectionStart = start + 2
      el.selectionEnd = start + 2
    })
  }

  let saveDisabledReason: string | undefined
  if (saving) saveDisabledReason = '正在保存…'
  else if (loading) saveDisabledReason = '正在读取代码文件…'
  else if (loadedPath === null && loadError !== null) saveDisabledReason = '读取失败，请先重新读取'
  else if (loadedPath === null) saveDisabledReason = pathLocked ? '文件尚未加载' : '请填写文件名并创建或打开'
  else if (pathChanged) saveDisabledReason = '文件名已修改，请先打开或创建后再保存'
  else if (pathIssue) saveDisabledReason = pathIssue
  else if (tooLarge) saveDisabledReason = `文件超过 ${CODE_ASSET_MAX_LABEL}，请精简后重试`
  else if (loadError !== null) saveDisabledReason = '读取失败，请先重新读取'
  else if (!isNew && !dirty) saveDisabledReason = '没有需要保存的修改'

  const modalTitle = pathLocked ? '在线编辑文件' : isScript ? '在线编辑脚本文件' : '在线编辑代码文件'

  return (
    <Modal
      open={open}
      title={modalTitle}
      onCancel={requestClose}
      width={920}
      className="asset-editor-modal"
      mask={{ closable: false }}
      closable={!saving}
      footer={
        <div className="modal-footer modal-footer--wrap">
          <Button onClick={requestClose} disabled={saving} data-testid="asset-editor-cancel">
            取消
          </Button>
          <Tooltip title={saveDisabledReason}>
            <span className="btn-wrap">
              <Button
                type="primary"
                icon={<SaveOutlined />}
                loading={saving}
                disabled={!canSave}
                onClick={() => void handleSave()}
                data-testid="asset-editor-save"
              >
                {saving ? '保存中…' : isNew ? '创建并保存' : '保存'}
              </Button>
            </span>
          </Tooltip>
        </div>
      }
      styles={{ body: { overflowY: 'auto', overflowX: 'hidden' } }}
    >
      <div className="asset-editor" data-testid="asset-editor">
        <Alert
          type="info"
          showIcon
          title={useJobScope ? '保存到作业草稿' : '保存后立即生效'}
          description={
            useJobScope
              ? '测试运行读取最新草稿；正式运行读取已发布修订的资源快照，重新发布后生效。'
              : pathLocked
                ? '已发布的作业和之后的运行都会使用新文件。'
                : '已发布的作业再次运行时也会使用新文件。'
          }
        />

        {pathLocked ? (
          <div className="form-field asset-editor__path-field">
            <div className="form-field__label-row">
              <span className="form-field__label">当前文件</span>
              <InfoTip
                label="当前文件"
                testId="asset-editor-path-help"
                help={freeFormText ? '保存在当前作业草稿；支持任意 UTF-8 文本文件（≤512 KB）。' : `保存在服务器；作业运行时自动读取。支持 ${allowedExtensions.join('、')}。`}
              />
            </div>
            <div className="asset-editor__locked-path" data-testid="asset-editor-locked-path">
              <span className="asset-editor__locked-name mono">{codeAssetFileName(pathInput)}</span>
              <span className="asset-editor__locked-full mono muted">{pathInput}</span>
            </div>
          </div>
        ) : (
        <div className="form-field asset-editor__path-field">
          <div className="form-field__label-row">
            <label className="form-field__label" htmlFor={PATH_INPUT_ID}>
              文件名
            </label>
            <InfoTip
              label="文件名"
              testId="asset-editor-path-help"
              help={`保存在服务器；作业运行时自动读取。支持 ${allowedExtensions.join('、')}。`}
            />
          </div>
          <div className="asset-editor__path-row">
            <Input
              id={PATH_INPUT_ID}
              className="mono-input"
              value={toDisplayName(pathInput)}
              onChange={(e) => {
                setPathInput(toFullPath(e.target.value))
                setPathError(null)
                setLoadError(null)
                setSaveError(null)
              }}
              onPressEnter={handleLoadClick}
              placeholder={suggestedName}
              disabled={saving}
              spellCheck={false}
              autoComplete="off"
              status={displayPathIssue ? 'error' : undefined}
              aria-invalid={displayPathIssue ? true : undefined}
              data-testid="asset-editor-path"
            />
            {(pathChanged || loadedPath === null) && (
              <Button
                icon={<ReloadOutlined />}
                onClick={handleLoadClick}
                loading={loading}
                disabled={saving}
                data-testid="asset-editor-load"
              >
                {loadedPath === null || isNew ? '创建并打开' : '打开或创建'}
              </Button>
            )}
          </div>
          {displayPathIssue && (
            <p className="field-error" role="alert" data-testid="asset-editor-path-error">
              {displayPathIssue}
            </p>
          )}
          {!displayPathIssue && pathChanged && loadedPath !== null && (
            <p className="hint-text" data-testid="asset-editor-needs-reload">
              路径已修改，请先读取或新建（不会覆盖原文件）。
            </p>
          )}
        </div>
        )}

        <div className="asset-editor__meta">
          <span className="asset-editor__meta-item">
            <FileTextOutlined aria-hidden /> 当前文件：
            <code className="asset-editor__loaded-path" title={loadedPath ?? undefined}>
              {loading
                ? '正在读取…'
                : loadedPath
                  ? pathLocked
                    ? codeAssetFileName(loadedPath)
                    : toDisplayName(loadedPath)
                  : '尚未打开'}
            </code>
          </span>
          <span className="asset-editor__meta-item">语言：{langLabel}</span>
          <span
            className={`asset-editor__meta-item asset-editor__state${dirty ? ' is-dirty' : ''}`}
            data-testid="asset-editor-dirty"
            data-dirty={dirty ? 'true' : 'false'}
          >
            {isNew ? '新文件' : '已保存'} · {dirty ? '已修改，尚未保存' : '未修改'}
          </span>
          <span
            className={`asset-editor__meta-item asset-editor__bytes${tooLarge ? ' is-over' : ''}`}
            data-testid="asset-editor-bytes"
          >
            已输入 {formatAssetByteCounter(bytes)} / {CODE_ASSET_MAX_LABEL} 上限
          </span>
        </div>

        {errorToShow && (
          <div data-testid="asset-editor-error">
            <Alert
              type="error"
              showIcon
              title={errorToShow.title}
              description={
                <div className="error-detail">
                  <p>{errorToShow.description}</p>
                  <p>建议：{errorToShow.suggestion}</p>
                  {errorToShow.canReload && (
                    <div className="asset-editor__error-actions">
                      <Button
                        size="small"
                        danger={Boolean(errorToShow.conflict)}
                        onClick={handleReloadFromError}
                        data-testid="asset-editor-reload"
                      >
                        重新读取最新内容
                      </Button>
                      {errorToShow.conflict && (
                        <span className="hint-text">重新读取会丢弃你尚未保存的修改。</span>
                      )}
                    </div>
                  )}
                  {errorToShow.raw && (
                    <details className="tech-details">
                      <summary>技术信息（供管理员排查）</summary>
                      <pre>{errorToShow.raw}</pre>
                    </details>
                  )}
                </div>
              }
            />
          </div>
        )}

        {tooLarge && (
          <Alert
            type="error"
            showIcon
            title="代码文件过大，无法保存"
            description={`已超过 ${CODE_ASSET_MAX_LABEL}，请精简或拆分为多个文件。`}
          />
        )}

        <div className="form-field asset-editor__content-field">
          <label className="form-field__label" htmlFor={CONTENT_TEXTAREA_ID}>
            代码内容
          </label>
          <Input.TextArea
            id={CONTENT_TEXTAREA_ID}
            className="asset-editor__textarea"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={handleTextareaKeyDown}
            disabled={editorDisabled}
            readOnly={loading || saving}
            spellCheck={false}
            wrap="off"
            autoSize={false}
            rows={16}
            placeholder={
              loading
                ? '正在读取代码文件…'
                : isNew
                  ? '在这里编写代码；保存后会创建这个文件。'
                  : '在这里编写代码…'
            }
            aria-label="代码内容"
            aria-describedby="asset-editor-content-help"
            aria-invalid={tooLarge || Boolean(errorInfo?.conflict) || undefined}
            data-testid="asset-editor-content"
          />
          <p className="form-field__help" id="asset-editor-content-help">
            支持用 Ctrl / ⌘ + S 保存；按 Tab 插入两个空格。{loading ? '正在读取代码文件…' : ''}
            {nodeTypeCode === 'general.script' && !loading && loadedPath && isNew
              ? '保存后会创建这个脚本文件。'
              : ''}
          </p>
        </div>
      </div>
    </Modal>
  )
}
