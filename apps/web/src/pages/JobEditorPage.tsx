import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Drawer, Dropdown, Input, Modal, Tooltip, type MenuProps } from 'antd'
import {
  ApartmentOutlined,
  ArrowLeftOutlined,
  CheckCircleOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  EllipsisOutlined,
  ExclamationCircleOutlined,
  ExportOutlined,
  HistoryOutlined,
  KeyOutlined,
  LinkOutlined,
  PlayCircleOutlined,
  SaveOutlined,
  StopOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { api, errorMessage, isApiError } from '../api/client'
import type { Issue, JobDetail, JobDraft, NodeSpec, NodeTypeInfo, RunMode } from '../api/types'
import { PageHeader } from '../components/PageHeader'
import { CodeBlock } from '../components/CodeBlock'
import { RunModal } from '../components/RunModal'
import { EmptyState, ErrorState, LoadingBlock } from '../components/StateBlocks'
import { EnabledTag, RevisionTag } from '../components/StatusTag'
import { useMediaQuery, WIDE_EDITOR_QUERY } from '../hooks/useMediaQuery'
import { useResource } from '../hooks/useResource'
import { formatDateTime } from '../utils/format'
import {
  addEdgeToGraph,
  countIssueLevels,
  createNodeFromType,
  edgeKey,
  nextAutoPosition,
  removeEdgeFromGraph,
  removeNodeFromGraph,
  renameNodeInGraph,
  updateEdgeInGraph,
  validateNewEdge,
} from '../utils/graph'
import { cloneJson } from '../utils/schema'
import { withJobVariableDefaults } from '../utils/jobVariables'
import { FlowCanvas } from '../features/job-editor/FlowCanvas'
import { NodePalette } from '../features/job-editor/NodePalette'
import { Inspector } from '../features/job-editor/Inspector'
import { JobSettingsForm } from '../features/job-editor/JobSettingsForm'
import { JobAccessSection } from '../features/job-editor/JobAccessSection'
import { RevisionsDrawer } from '../features/job-editor/RevisionsDrawer'

function focusAfterClose(testId: string): void {
  window.setTimeout(() => {
    document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.focus()
  }, 70)
}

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

function focusInModalById(id: string): void {
  const focus = (): void => {
    if (!isIdleFocus()) return
    const el = document.getElementById(id)
    if (el && document.activeElement !== el) (el as HTMLElement).focus()
  }
  window.setTimeout(focus, 20)
  window.setTimeout(focus, 90)
  window.setTimeout(focus, 240)
}

interface TokenModalState {
  title: string
  token: string | null
  configured?: boolean
}

export function JobEditorPage() {
  const { code = '' } = useParams<{ code: string }>()
  // /jobs/new 由 /jobs/:code 动态路由承载：code='new' 时进入新建作业模式（本地空白草稿，保存时创建作业）
  const isNew = code === 'new'
  const auth = useAuth()
  const { message, modal } = App.useApp()
  const navigate = useNavigate()
  const wide = useMediaQuery(WIDE_EDITOR_QUERY)
  const canEdit = auth.can('editor')
  const canRun = auth.can('operator')

  const jobRes = useResource((signal) => (isNew ? Promise.resolve(null) : api.getJob(code, signal)), [code, isNew])
  const catalogRes = useResource(async (signal) => (await api.listNodeTypes(signal)).items, [])
  const nodeTypes = catalogRes.data ?? []

  const [serverJob, setServerJob] = useState<JobDetail | null>(null)
  const [draft, setDraft] = useState<JobDraft | null>(null)
  const [baseline, setBaseline] = useState('')
  const [issues, setIssues] = useState<Issue[] | null>(null)
  const [validating, setValidating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [selectedNodeKey, setSelectedNodeKey] = useState<string | null>(null)
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState('node')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [revisionsOpen, setRevisionsOpen] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [publishMessage, setPublishMessage] = useState('')
  const [publishing, setPublishing] = useState(false)
  const [publishError, setPublishError] = useState<unknown>(null)
  const [runModal, setRunModal] = useState<RunMode | null>(null)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [tokenModal, setTokenModal] = useState<TokenModalState | null>(null)
  const [yamlModal, setYamlModal] = useState<{ yaml: string } | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)

  const dirty = !!draft && JSON.stringify(draft) !== baseline
  const [accessDirty, setAccessDirty] = useState(false)
  const hasUnsavedChanges = dirty || accessDirty

  const draftRef = useRef<JobDraft | null>(draft)
  draftRef.current = draft
  const serverJobRef = useRef<JobDetail | null>(serverJob)
  serverJobRef.current = serverJob
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const settingsErrorRef = useRef<string | null>(settingsError)
  settingsErrorRef.current = settingsError
  const nodeTypesRef = useRef<NodeTypeInfo[]>(nodeTypes)
  nodeTypesRef.current = nodeTypes
  const loadedCodeRef = useRef<string | null>(null)
  const allowLeaveRef = useRef(false)

  // 切换作业时重置全部编辑器状态
  useEffect(() => {
    allowLeaveRef.current = false
    loadedCodeRef.current = null
    setServerJob(null)
    setDraft(null)
    setBaseline('')
    setIssues(null)
    setSelectedNodeKey(null)
    setSelectedEdgeId(null)
    setInspectorTab('node')
    setSettingsError(null)
    setInspectorOpen(false)
    setPaletteOpen(false)
    setRevisionsOpen(false)
    setPublishOpen(false)
    setRunModal(null)
    setAccessDirty(false)
  }, [code])

  // 首次加载到作业数据时初始化草稿
  useEffect(() => {
    const data = jobRes.data
    if (!data || data.code !== code) return
    if (loadedCodeRef.current === code) return
    loadedCodeRef.current = code
    setServerJob(data)
    const nextDraft = withJobVariableDefaults(cloneJson(data.draft))
    setDraft(nextDraft)
    setBaseline(JSON.stringify(nextDraft))
  }, [jobRes.data, code])

  // 新建作业模式（/jobs/new）：不请求后端，初始化一份本地空白草稿；保存时创建作业并跳转到 /jobs/:code
  useEffect(() => {
    if (!isNew) return
    if (loadedCodeRef.current === 'new') return
    loadedCodeRef.current = 'new'
    const now = new Date().toISOString()
    const owner = auth.user?.username ?? ''
    const freshDraft: JobDraft = {
      name: '',
      description: '',
      group: '',
      tags: [],
      schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
      schedules: [{ kind: 'manual', timezone: 'Asia/Shanghai' }],
      concurrency: { policy: 'allow', queueLimit: 1, maxParallelNodes: 4 },
      defaultParams: {},
      variableDefs: [],
      retryNum: 0,
      nodeTimeoutSeconds: 300,
      runTimeoutSeconds: 3600,
      graph: { nodes: [], edges: [], hooks: [] },
    }
    const freshJob: JobDetail = {
      code: 'new',
      name: '',
      description: '',
      group: '',
      tags: [],
      owner,
      ownerUserId: null,
      enabled: false,
      schedule: freshDraft.schedule,
      schedules: freshDraft.schedules,
      revisionNo: null,
      revisionDirty: true,
      nextRunAt: null,
      lastRun: null,
      updatedAt: now,
      draft: freshDraft,
      webhookConfigured: false,
      revision: null,
      authorizations: [],
    }
    setServerJob(freshJob)
    setDraft(freshDraft)
    setBaseline(JSON.stringify(freshDraft))
  }, [isNew, auth.user?.username])

  // 有未保存的草稿或访问权限修改时阻止关闭/刷新页面
  useEffect(() => {
    if (!hasUnsavedChanges) return undefined
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [hasUnsavedChanges])

  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      hasUnsavedChanges && !allowLeaveRef.current && currentLocation.pathname !== nextLocation.pathname,
  )

  const clearIssues = useCallback(() => {
    setIssues((prev) => (prev === null ? prev : null))
  }, [])

  const updateDraft = useCallback((updater: (d: JobDraft) => JobDraft) => {
    setDraft((prev) => (prev ? updater(prev) : prev))
    setIssues((prev) => (prev === null ? prev : null))
  }, [])

  const handleAccessUpdated = useCallback(
    (updated: JobDetail) => {
      const stillVisible =
        auth.user?.role === 'admin' ||
        updated.owner === auth.user?.username ||
        updated.authorizations.some((entry) => entry.username === auth.user?.username)
      if (!stillVisible) {
        allowLeaveRef.current = true
        message.info('负责人已转让，你已无权访问这个作业')
        navigate('/jobs', { replace: true })
        return
      }
      setServerJob(updated)
    },
    [auth.user, message, navigate],
  )

  const handleSettingsInvalid = useCallback((invalid: boolean) => {
    setSettingsError(
      invalid ? '作业变量、动作或运行时间格式有误，请先修正。' : null,
    )
  }, [])

  const saveDraft = useCallback(
    async (opts: { silent?: boolean } = {}): Promise<JobDetail | null> => {
      const currentDraft = draftRef.current
      if (!currentDraft) return null
      if (!canEdit) {
        if (!opts.silent) message.warning('当前角色不能保存草稿')
        return null
      }
      if (settingsErrorRef.current) {
        if (!opts.silent) message.error(settingsErrorRef.current)
        return null
      }
      setSaving(true)
      try {
        if (isNew) {
          // 新建作业：先生成作业编码并创建作业，再保存完整草稿，然后跳转到该作业的正式路由
          const newCode = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
          const finalDraft: JobDraft = {
            ...currentDraft,
            name: currentDraft.name.trim() || '未命名作业',
          }
          await api.createJob({
            code: newCode,
            name: finalDraft.name,
            description: finalDraft.description,
            group: finalDraft.group,
          })
          const resp = await api.updateJob(newCode, finalDraft)
          setServerJob(resp)
          const nextDraft = withJobVariableDefaults(cloneJson(resp.draft))
          setDraft(nextDraft)
          setBaseline(JSON.stringify(nextDraft))
          allowLeaveRef.current = true
          if (!opts.silent) message.success('草稿已保存')
          navigate(`/jobs/${encodeURIComponent(newCode)}`, { replace: true })
          return resp
        }
        const resp = await api.updateJob(code, currentDraft)
        setServerJob(resp)
        const nextDraft = withJobVariableDefaults(cloneJson(resp.draft))
        setDraft(nextDraft)
        setBaseline(JSON.stringify(nextDraft))
        if (!opts.silent) message.success('草稿已保存')
        return resp
      } catch (err) {
        message.error(`保存草稿失败：${errorMessage(err)}`)
        return null
      } finally {
        setSaving(false)
      }
    },
    [canEdit, code, isNew, message, navigate, auth.user?.username],
  )

  const handleSave = useCallback(() => {
    if (saving) return
    void saveDraft()
  }, [saveDraft, saving])

  const runValidate = useCallback(async (): Promise<Issue[] | null> => {
    if (isNew) {
      message.info('这是尚未保存的新作业，请先保存草稿后再检查')
      return null
    }
    const currentDraft = draftRef.current
    if (!currentDraft) return null
    if (settingsErrorRef.current) {
      message.error(settingsErrorRef.current)
      return null
    }
    setValidating(true)
    try {
      const res = await api.validateJob(code, currentDraft)
      setIssues(res.issues)
      setInspectorTab('issues')
      if (!wide) setInspectorOpen(true)
      const counts = countIssueLevels(res.issues)
      if (res.ok) {
        message.success(counts.warnings > 0 ? `检查通过（有 ${counts.warnings} 个提醒）` : '检查通过')
      } else {
        message.error(
          `发现 ${counts.errors} 个问题${counts.warnings > 0 ? `、${counts.warnings} 个提醒` : ''}`,
        )
      }
      return res.issues
    } catch (err) {
      message.error(`检查没有完成：${errorMessage(err)}`)
      return null
    } finally {
      setValidating(false)
    }
  }, [code, isNew, message, wide])

  const handleOpenPublish = useCallback(async () => {
    if (!canEdit || !draftRef.current) return
    if (isNew) {
      message.info('请先保存草稿，再发布作业')
      return
    }
    if (settingsErrorRef.current) {
      message.error(settingsErrorRef.current)
      return
    }
    // 发布的是已保存草稿：先静默保存未保存修改，再校验已保存草稿
    if (dirtyRef.current) {
      const saved = await saveDraft({ silent: true })
      if (!saved) return
    }
    setValidating(true)
    try {
      const res = await api.validateJob(code)
      setIssues(res.issues)
      const counts = countIssueLevels(res.issues)
      if (!res.ok) {
        message.error(`检查没有通过：还有 ${counts.errors} 个问题，暂时不能发布`)
        setInspectorTab('issues')
        if (!wide) setInspectorOpen(true)
        return
      }
    } catch (err) {
      message.error(`发布前检查没有完成：${errorMessage(err)}`)
      return
    } finally {
      setValidating(false)
    }
    setPublishMessage('')
    setPublishError(null)
    setPublishOpen(true)
  }, [canEdit, code, isNew, message, saveDraft, wide])

  const handlePublish = async (): Promise<void> => {
    if (publishing) return
    if (isNew) {
      message.info('请先保存草稿，再发布作业')
      return
    }
    setPublishing(true)
    setPublishError(null)
    try {
      const rev = await api.publishJob(code, publishMessage.trim() || undefined)
      setServerJob((prev) =>
        prev
          ? {
              ...prev,
              revisionNo: rev.revNo,
              revision: rev,
              revisionDirty: false,
              updatedAt: new Date().toISOString(),
            }
          : prev,
      )
      setPublishOpen(false)
      message.success(`已发布第 ${rev.revNo} 版`)
    } catch (err) {
      setPublishError(err)
      if (isApiError(err)) {
        const details = err.details as { issues?: Issue[] } | null | undefined
        if (details && Array.isArray(details.issues)) {
          setIssues(details.issues)
          setInspectorTab('issues')
          if (!wide) setInspectorOpen(true)
        }
      }
    } finally {
      setPublishing(false)
    }
  }

  const handleToggle = useCallback(() => {
    if (isNew) {
      message.info('请先保存草稿，再启用或停用作业')
      return
    }
    const job = serverJobRef.current
    if (!job) return
    const disabling = job.enabled
    modal.confirm({
      title: disabling ? `停用作业「${job.name}」？` : `启用作业「${job.name}」？`,
      icon: <ExclamationCircleOutlined />,
      content: disabling
        ? '停用后暂停自动运行，已发布内容不变；仍可手动运行。'
        : '启用后将按计划自动运行。',
      okText: disabling ? '停用作业' : '启用作业',
      cancelText: '取消',
      okButtonProps: disabling ? { danger: true } : undefined,
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        try {
          const resp = disabling ? await api.disableJob(code) : await api.enableJob(code)
          setServerJob((prev) =>
            prev
              ? {
                  ...prev,
                  enabled: resp.enabled,
                  nextRunAt: resp.nextRunAt,
                  updatedAt: resp.updatedAt,
                  revisionNo: resp.revisionNo,
                  revisionDirty: resp.revisionDirty,
                  revision: resp.revision,
                }
              : prev,
          )
          message.success(disabling ? `已停用作业「${job.name}」` : `已启用作业「${job.name}」`)
        } catch (err) {
          message.error(errorMessage(err))
        }
      },
      afterClose: () => focusAfterClose('editor-toggle'),
    })
  }, [code, isNew, message, modal])

  const handleDelete = useCallback(() => {
    if (isNew) {
      message.info('这是尚未保存的新作业，无需删除')
      return
    }
    const job = serverJobRef.current
    if (!job) return
    if (job.enabled) {
      message.warning('请先停用作业后再删除')
      return
    }
    modal.confirm({
      title: `删除作业「${job.name}」？`,
      icon: <ExclamationCircleOutlined />,
      content: (
        <div>
          <p>
            将永久删除作业「{job.name}」的草稿与全部已发布修订，无法恢复。
          </p>
          <p>历史运行记录保留，未保存的修改会丢弃。</p>
        </div>
      ),
      okText: '删除作业',
      cancelText: '取消',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        try {
          await api.deleteJob(code)
          allowLeaveRef.current = true
          message.success(`已删除作业「${job.name}」`)
          navigate('/jobs')
        } catch (err) {
          message.error(errorMessage(err))
        }
      },
      afterClose: () => focusAfterClose('editor-more'),
    })
  }, [code, isNew, message, modal, navigate])

  const handleExport = useCallback(async (): Promise<void> => {
    if (isNew) {
      message.info('请先保存草稿，再导出备份')
      return
    }
    setBusyAction('export')
    try {
      const res = await api.exportJob(code)
      setYamlModal({ yaml: res.yaml })
    } catch (err) {
      message.error(`导出备份失败：${errorMessage(err)}`)
    } finally {
      setBusyAction(null)
    }
  }, [code, isNew, message])

  const handleViewWebhook = useCallback(async (): Promise<void> => {
    if (isNew) {
      message.info('请先保存草稿，再配置外部触发')
      return
    }
    setBusyAction('webhook')
    try {
      const res = await api.getWebhookStatus(code)
      setTokenModal({ title: '外部触发密钥状态', token: null, configured: res.configured })
    } catch (err) {
      message.error(`读取外部触发状态失败：${errorMessage(err)}`)
    } finally {
      setBusyAction(null)
    }
  }, [code, isNew, message])

  const handleRotateWebhook = useCallback(() => {
    if (isNew) {
      message.info('请先保存草稿，再生成外部触发密钥')
      return
    }
    modal.confirm({
      title: '重新生成外部触发密钥？',
      icon: <ExclamationCircleOutlined />,
      content: (
        <div>
          <p>
            将立即生成新的外部触发密钥，旧密钥马上失效；外部系统如果还在使用旧密钥，之后触发这个作业会失败。
          </p>
          <p>新密钥只在生成后显示一次，请立即复制并更新调用方；关闭弹窗后无法再次查看，只能重新生成。</p>
        </div>
      ),
      okText: '重新生成密钥',
      cancelText: '取消',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        try {
          const res = await api.rotateWebhookToken(code)
          setServerJob((prev) => (prev ? { ...prev, webhookConfigured: true } : prev))
          setTokenModal({ title: '新的外部触发密钥', token: res.webhookToken })
        } catch (err) {
          message.error(`重新生成外部触发密钥失败：${errorMessage(err)}`)
        }
      },
      afterClose: () => focusAfterClose('editor-more'),
    })
  }, [code, message, modal])

  /* ------------------------------ 画布与节点操作 ------------------------------ */

  const handleSelectNode = useCallback(
    (key: string | null) => {
      setSelectedNodeKey(key)
      if (key) {
        setSelectedEdgeId(null)
        setInspectorTab('node')
        if (!wide) setInspectorOpen(true)
      }
    },
    [wide],
  )

  const handleSelectEdge = useCallback(
    (edgeId: string | null) => {
      setSelectedEdgeId(edgeId)
      if (edgeId) {
        setSelectedNodeKey(null)
        setInspectorTab('node')
        if (!wide) setInspectorOpen(true)
      }
    },
    [wide],
  )

  const handleAddNode = useCallback(
    (typeCode: string, position?: { x: number; y: number }) => {
      const current = draftRef.current
      if (!current) return
      if (!canEdit) {
        message.warning('当前角色不能添加节点')
        return
      }
      const type = nodeTypesRef.current.find((t) => t.code === typeCode)
      if (!type) {
        message.error('节点类型不存在，或节点目录尚未加载完成')
        return
      }
      if (!type.available) {
        message.warning(`节点「${type.displayName}」当前不可用：${type.error ?? '所属插件不可用'}`)
        return
      }
      const node = createNodeFromType(type, current.graph.nodes)
      if (position) {
        node.pos = { x: Math.max(0, Math.round(position.x)), y: Math.max(0, Math.round(position.y)) }
      } else if (current.graph.nodes.length > 0) {
        const maxY = Math.max(
          ...current.graph.nodes.map((n, index) =>
            n.pos && Number.isFinite(n.pos.y) ? n.pos.y : nextAutoPosition(index).y,
          ),
        )
        node.pos = { x: 48, y: maxY + 150 }
      } else {
        node.pos = nextAutoPosition(0)
      }
      setDraft({ ...current, graph: { ...current.graph, nodes: [...current.graph.nodes, node] } })
      clearIssues()
      setSelectedNodeKey(node.nodeKey)
      setSelectedEdgeId(null)
      setInspectorTab('node')
      if (!wide) {
        setPaletteOpen(false)
        setInspectorOpen(true)
      }
    },
    [canEdit, clearIssues, message, wide],
  )

  const handleMoveNode = useCallback(
    (nodeKey: string, position: { x: number; y: number }) => {
      if (!canEdit) return
      setDraft((prev) =>
        prev
          ? {
              ...prev,
              graph: {
                ...prev.graph,
                nodes: prev.graph.nodes.map((n) =>
                  n.nodeKey === nodeKey ? { ...n, pos: position } : n,
                ),
              },
            }
          : prev,
      )
    },
    [canEdit],
  )

  const addEdge = useCallback(
    (from: string, to: string, condition: string): string | null => {
      if (!canEdit) return '当前角色不能编辑画布'
      const current = draftRef.current
      if (!current) return '草稿尚未加载'
      if (settingsErrorRef.current) return settingsErrorRef.current
      const validation = validateNewEdge(current.graph.nodes, current.graph.edges, from, to)
      if (!validation.ok) return validation.message
      setDraft({ ...current, graph: addEdgeToGraph(current.graph, from, to, condition) })
      setIssues((prev) => (prev === null ? prev : null))
      return null
    },
    [canEdit],
  )

  const handleConnect = useCallback(
    (from: string, to: string) => {
      const err = addEdge(from, to, '')
      if (err) message.warning(err)
    },
    [addEdge, message],
  )

  const handleUpdateEdgeCondition = useCallback(
    (from: string, to: string, condition: string) => {
      if (!canEdit) return
      setDraft((prev) =>
        prev
          ? { ...prev, graph: updateEdgeInGraph(prev.graph, from, to, condition) }
          : prev,
      )
      setIssues((prev) => (prev === null ? prev : null))
      message.success('连线条件已保存')
    },
    [canEdit, message],
  )

  const requestRemoveEdge = useCallback(
    (from: string, to: string) => {
      if (!canEdit) return
      modal.confirm({
        title: '删除这条连线？',
        icon: <ExclamationCircleOutlined />,
        content: (
          <div>
            <p>
              将删除从「{from}」到「{to}」的连线及其执行条件；两个节点会保留。
            </p>
            <p>删除后可以重新连接，但条件需要重新填写。</p>
          </div>
        ),
        okText: '删除连线',
        cancelText: '取消',
        okButtonProps: { danger: true },
        focusable: { autoFocusButton: 'cancel' },
        onOk: () => {
          setDraft((prev) =>
            prev ? { ...prev, graph: removeEdgeFromGraph(prev.graph, from, to) } : prev,
          )
          setIssues((prev) => (prev === null ? prev : null))
          if (selectedEdgeId === edgeKey(from, to)) setSelectedEdgeId(null)
          message.success('连线已删除')
        },
        afterClose: () => {
          if (document.querySelector('[data-testid="edge-delete"]')) {
            focusAfterClose('edge-delete')
          } else {
            focusAfterClose('edge-add')
          }
        },
      })
    },
    [canEdit, message, modal, selectedEdgeId],
  )

  const handleUpdateNode = useCallback(
    (nodeKey: string, updater: (node: NodeSpec) => NodeSpec) => {
      if (!canEdit) return
      setDraft((prev) =>
        prev
          ? {
              ...prev,
              graph: {
                ...prev.graph,
                nodes: prev.graph.nodes.map((n) => (n.nodeKey === nodeKey ? updater(n) : n)),
              },
            }
          : prev,
      )
      setIssues((prev) => (prev === null ? prev : null))
    },
    [canEdit],
  )

  const handleRenameNode = useCallback((oldKey: string, newKey: string) => {
    setDraft((prev) => (prev ? { ...prev, graph: renameNodeInGraph(prev.graph, oldKey, newKey) } : prev))
    setIssues((prev) => (prev === null ? prev : null))
    setSelectedNodeKey((prev) => (prev === oldKey ? newKey : prev))
    setSelectedEdgeId((prev) =>
      prev && (prev.startsWith(`${oldKey}=>`) || prev.endsWith(`=>${oldKey}`)) ? null : prev,
    )
  }, [])

  const requestRemoveNode = useCallback(
    (nodeKey: string) => {
      if (!canEdit) return
      const current = draftRef.current
      if (!current) return
      const node = current.graph.nodes.find((n) => n.nodeKey === nodeKey)
      if (!node) return
      const type = nodeTypesRef.current.find((t) => t.code === node.typeCode)
      const title = node.title || type?.displayName || nodeKey
      const edgeCount = current.graph.edges.filter(
        (e) => e.fromNodeKey === nodeKey || e.toNodeKey === nodeKey,
      ).length
      modal.confirm({
        title: `删除节点「${title}」？`,
        icon: <ExclamationCircleOutlined />,
        content: (
          <div>
            <p>
              将移除节点「{title}」及其全部配置
              {edgeCount > 0 ? `，并同时删除与它相连的 ${edgeCount} 条连线` : ''}。
            </p>
            <p>删除后需要重新检查；保存前可放弃修改。</p>
          </div>
        ),
        okText: '删除节点',
        cancelText: '取消',
        okButtonProps: { danger: true },
        focusable: { autoFocusButton: 'cancel' },
        onOk: () => {
          setDraft((prev) =>
            prev ? { ...prev, graph: removeNodeFromGraph(prev.graph, nodeKey) } : prev,
          )
          setIssues((prev) => (prev === null ? prev : null))
          setSelectedNodeKey((prev) => (prev === nodeKey ? null : prev))
          setSelectedEdgeId((prev) =>
            prev && (prev.startsWith(`${nodeKey}=>`) || prev.endsWith(`=>${nodeKey}`)) ? null : prev,
          )
          message.success(`已删除节点「${title}」`)
        },
        afterClose: () => focusAfterClose('inspector-jump-node'),
      })
    },
    [canEdit, message, modal],
  )

  const handleIssueClick = useCallback(
    (issue: Issue) => {
      const current = draftRef.current
      if (!current) return
      if (issue.nodeKey && current.graph.nodes.some((n) => n.nodeKey === issue.nodeKey)) {
        setSelectedNodeKey(issue.nodeKey)
        setSelectedEdgeId(null)
        setInspectorTab('node')
        if (!wide) setInspectorOpen(true)
        return
      }
      const field = issue.field ?? ''
      const settingsFields = [
        'name',
        'defaultParams',
        'variableDefs',
        'schedule',
        'concurrency',
        'retryNum',
        'nodeTimeoutSeconds',
        'runTimeoutSeconds',
        'graph.hooks',
      ]
      if (
        issue.scope === 'schedule' ||
        issue.scope === 'hook' ||
        settingsFields.some(
          (p) => field === p || field.startsWith(`${p}.`) || field.startsWith(`${p}[`),
        )
      ) {
        setInspectorTab('settings')
        if (!wide) setInspectorOpen(true)
      }
    },
    [wide],
  )

  const handleRestoreRevision = useCallback(
    (revNo: number) => {
      if (!canEdit) return
      modal.confirm({
        title: `恢复第 ${revNo} 版到草稿？`,
        icon: <ExclamationCircleOutlined />,
        content: (
          <div>
            <p>会用第 {revNo} 版的内容替换当前草稿，未保存的修改会丢失。</p>
            <p>恢复后不会自动生效：还需要再点「发布」，发布会生成新的修订。</p>
          </div>
        ),
        okText: '恢复为草稿',
        cancelText: '取消',
        okButtonProps: { danger: true },
        focusable: { autoFocusButton: 'cancel' },
        onOk: async () => {
          try {
            const resp = await api.rollbackJob(code, revNo)
            setServerJob(resp)
            const nextDraft = withJobVariableDefaults(cloneJson(resp.draft))
            setDraft(nextDraft)
            setBaseline(JSON.stringify(nextDraft))
            setIssues(null)
            setSelectedNodeKey(null)
            setSelectedEdgeId(null)
            setSettingsError(null)
            setRevisionsOpen(false)
            message.success(`已恢复第 ${revNo} 次修订到草稿，发布后生效`)
          } catch (err) {
            message.error(`恢复修订失败：${errorMessage(err)}`)
          }
        },
      })
    },
    [canEdit, code, message, modal],
  )

  /* ------------------------------ 运行 ------------------------------ */

  const realBlockedReason = useMemo(() => {
    if (!serverJob) return '作业尚未加载'
    if (serverJob.revisionNo === null || !serverJob.revision) {
      return '还没有发布过：正式运行只能使用已发布的修订，请先点「发布」'
    }
    if (dirty || serverJob.revisionDirty) {
      return '有修改未发布：请先保存并发布。'
    }
    if (settingsError) return settingsError
    return null
  }, [dirty, serverJob, settingsError])

  const beforeRun = useCallback(async (): Promise<boolean> => {
    if (!dirtyRef.current) return true
    const saved = await saveDraft({ silent: true })
    return saved !== null
  }, [saveDraft])

  const handleRunClick = useCallback(
    (mode: RunMode) => {
      if (!canRun) return
      if (isNew) {
        message.info('请先保存草稿，再运行作业')
        return
      }
      if (settingsErrorRef.current) {
        message.error(settingsErrorRef.current)
        return
      }
      if (mode === 'real' && realBlockedReason) {
        message.warning(realBlockedReason)
        return
      }
      setRunModal(mode)
    },
    [canRun, message, realBlockedReason],
  )

  /* ------------------------------ 派生数据 ------------------------------ */

  const issueCounts = countIssueLevels(issues)

  const moreItems: MenuProps['items'] = [
    {
      key: 'webhook-view',
      icon: <LinkOutlined aria-hidden />,
      label: (
        <span data-testid="editor-webhook-view">
          接口调用（高级）：外部触发密钥{serverJob?.webhookConfigured ? '（已配置）' : '（未配置）'}
        </span>
      ),
      disabled: busyAction !== null,
    },
    {
      key: 'webhook-rotate',
      icon: <KeyOutlined aria-hidden />,
      label: <span data-testid="editor-webhook-rotate">重新生成外部触发密钥</span>,
    },
    {
      key: 'export',
      icon: <ExportOutlined aria-hidden />,
      label: <span data-testid="editor-export">导出备份文件</span>,
      disabled: busyAction !== null,
    },
    { type: 'divider' },
    {
      key: 'delete',
      icon: <DeleteOutlined aria-hidden />,
      label: (
        <span data-testid="editor-delete">
          {serverJob?.enabled ? '删除作业（需先停用）' : '删除作业'}
        </span>
      ),
      danger: true,
      disabled: !!serverJob?.enabled,
    },
  ]

  const onMoreClick: MenuProps['onClick'] = ({ key }) => {
    if (key === 'export') void handleExport()
    else if (key === 'webhook-view') void handleViewWebhook()
    else if (key === 'webhook-rotate') handleRotateWebhook()
    else if (key === 'delete') handleDelete()
  }

  /* ------------------------------ 加载 / 错误 / 无权限状态 ------------------------------ */

  if (jobRes.loading && !serverJob && !draft) {
    return (
      <div className="page">
        <PageHeader title="编辑作业" back={{ to: '/jobs', label: '作业' }} />
        <LoadingBlock label="正在加载作业草稿…" rows={6} />
      </div>
    )
  }

  if (jobRes.error && !serverJob) {
    const notFound = isApiError(jobRes.error) && jobRes.error.status === 404
    return (
      <div className="page">
        <PageHeader title="编辑作业" back={{ to: '/jobs', label: '作业' }} />
        <div className="card">
          {notFound ? (
            <EmptyState
              title="没有找到这个作业"
              description={`没有找到作业 ${code}，它可能已被删除，或链接有误。`}
              action={
                <Link to="/jobs">
                  <Button type="primary">返回作业列表</Button>
                </Link>
              }
            />
          ) : (
            <ErrorState title="加载作业失败" error={jobRes.error} onRetry={() => jobRes.reload()} />
          )}
        </div>
      </div>
    )
  }

  if (!draft || !serverJob) return null

  /* ------------------------------ 子内容 ------------------------------ */

  const inspectorContent = (
    <Inspector
      draft={draft}
      issues={issues}
      validating={validating}
      readOnly={!canEdit}
      dirty={dirty}
      saving={saving}
      activeTab={inspectorTab}
      onTabChange={setInspectorTab}
      selectedNodeKey={selectedNodeKey}
      selectedEdgeId={selectedEdgeId}
      nodeTypes={nodeTypes}
      jobCode={serverJob.code}
      onSelectNode={handleSelectNode}
      onUpdateNode={handleUpdateNode}
      onRenameNode={handleRenameNode}
      onRequestRemoveNode={requestRemoveNode}
      onAddEdge={addEdge}
      onUpdateEdgeCondition={handleUpdateEdgeCondition}
      onRequestRemoveEdge={requestRemoveEdge}
      onSave={handleSave}
      onValidate={() => void runValidate()}
      onIssueClick={handleIssueClick}
      settingsContent={
        <>
          <JobSettingsForm
            key={serverJob.code}
            draft={draft}
            nodeTypes={nodeTypes}
            readOnly={!canEdit}
            onChange={updateDraft}
            onInvalidChange={handleSettingsInvalid}
          />
          {!isNew && (
            <JobAccessSection
              job={serverJob}
              draftDirty={dirty}
              onUpdated={handleAccessUpdated}
              onDirtyChange={setAccessDirty}
            />
          )}
        </>
      }
    />
  )

  const paletteContent = (
    <NodePalette
      nodeTypes={nodeTypes}
      loading={catalogRes.loading}
      error={catalogRes.error}
      onRetry={() => catalogRes.reload()}
      onAdd={(type) => handleAddNode(type.code)}
    />
  )

  return (
    <div className="page editor-page">
      <header className="editor-header">
        <div className="editor-header__top">
          <div className="editor-header__title-block">
            <Link to="/jobs" className="page-header__back">
              <ArrowLeftOutlined aria-hidden /> 作业
            </Link>
            <div className="editor-title-row">
              <h1 className="page-header__title editor-title" title={draft.name || '未命名作业'}>
                {draft.name || '未命名作业'}
              </h1>
              <span className="mono editor-code" title="作业编码">
                {serverJob.code}
              </span>
            </div>
            <div className="editor-tags">
              <EnabledTag enabled={serverJob.enabled} />
              <RevisionTag revisionNo={serverJob.revisionNo} dirty={dirty || serverJob.revisionDirty} />
              {hasUnsavedChanges && (
                <span className="unsaved-indicator" data-testid="editor-dirty-indicator">
                  <span className="dirty-dot" aria-hidden /> 有未保存修改
                </span>
              )}
              <span className="muted editor-updated">
                上次保存 {formatDateTime(serverJob.updatedAt, false)}
                {serverJob.nextRunAt && serverJob.enabled
                  ? ` · 下次运行 ${formatDateTime(serverJob.nextRunAt, false)}`
                  : ''}
              </span>
            </div>
          </div>
        </div>

        <div className="editor-toolbar" role="toolbar" aria-label="编辑器操作">
          <div className="editor-toolbar__group">
            {!wide && (
              <>
                <Button
                  icon={<ApartmentOutlined />}
                  onClick={() => setPaletteOpen(true)}
                  data-testid="editor-open-palette"
                >
                  节点目录
                </Button>
                <Button onClick={() => setInspectorOpen(true)} data-testid="editor-open-inspector">
                  属性
                </Button>
              </>
            )}
            {canEdit && (
              <>
                <Tooltip title={!dirty ? '没有未保存的修改' : undefined}>
                  <span className="btn-wrap">
                    <Button
                      icon={<SaveOutlined />}
                      type={dirty ? 'primary' : 'default'}
                      loading={saving}
                      disabled={saving || !dirty || validating}
                      onClick={handleSave}
                      data-testid="editor-save"
                    >
                      {saving ? '保存中…' : '保存'}
                    </Button>
                  </span>
                </Tooltip>
                <Button
                  icon={<CheckCircleOutlined />}
                  loading={validating}
                  disabled={validating || saving}
                  onClick={() => void runValidate()}
                  data-testid="editor-validate"
                >
                  检查
                </Button>
              </>
            )}
            <Button
              icon={<HistoryOutlined />}
              onClick={() => setRevisionsOpen(true)}
              data-testid="editor-revisions"
            >
              修订记录
            </Button>
            {issues !== null && (
              <button
                type="button"
                className={`issues-chip${issueCounts.errors > 0 ? ' issues-chip--error' : issueCounts.warnings > 0 ? ' issues-chip--warning' : ' issues-chip--ok'}`}
                onClick={() => {
                  setInspectorTab('issues')
                  if (!wide) setInspectorOpen(true)
                }}
                data-testid="editor-issues-chip"
              >
                {issueCounts.errors > 0
                  ? `发现 ${issueCounts.errors} 个问题`
                  : issueCounts.warnings > 0
                    ? `${issueCounts.warnings} 个提醒`
                    : '检查通过'}
                {issueCounts.errors > 0 && issueCounts.warnings > 0 ? ` · ${issueCounts.warnings} 个提醒` : ''}
              </button>
            )}
          </div>
          <div className="editor-toolbar__group editor-toolbar__group--right">
            {canRun && (
              <>
                <Tooltip title={settingsError ?? undefined}>
                  <span className="btn-wrap">
                    <Button
                      icon={<PlayCircleOutlined />}
                      onClick={() => handleRunClick('test')}
                      disabled={saving || settingsError !== null}
                      data-testid="editor-run-test"
                    >
                      试运行
                    </Button>
                  </span>
                </Tooltip>
                <Tooltip title={realBlockedReason ?? undefined}>
                  <span className="btn-wrap">
                    <Button
                      danger
                      icon={<ThunderboltOutlined />}
                      onClick={() => handleRunClick('real')}
                      disabled={!!realBlockedReason || saving || validating}
                      data-testid="editor-run-real"
                    >
                      正式运行
                    </Button>
                  </span>
                </Tooltip>
              </>
            )}
            {canEdit && (
              <Button
                type={!dirty ? 'primary' : 'default'}
                icon={<CloudUploadOutlined />}
                loading={validating || publishing}
                disabled={validating || publishing || saving}
                onClick={() => void handleOpenPublish()}
                data-testid="editor-publish"
              >
                发布
              </Button>
            )}
            {canEdit && (
              <Button
                icon={serverJob.enabled ? <StopOutlined /> : <CheckCircleOutlined />}
                onClick={handleToggle}
                data-testid="editor-toggle"
              >
                {serverJob.enabled ? '停用' : '启用'}
              </Button>
            )}
            {canEdit && (
              <Dropdown trigger={['click']} menu={{ items: moreItems, onClick: onMoreClick }}>
                <Button icon={<EllipsisOutlined />} aria-label="更多操作" title="更多操作" data-testid="editor-more" />
              </Dropdown>
            )}
          </div>
        </div>
      </header>

      {!canEdit && (
        <div className="inline-note editor-readonly-note" role="note">
          你当前是只读权限，只能查看草稿、检查结果和修订记录，不能修改或发布{canRun ? '；但可以发起运行。' : '。'}
        </div>
      )}
      {!canRun && canEdit && (
        <div className="inline-note editor-readonly-note" role="note">
          你可以编辑和发布作业，但不能发起、停止或重试运行。
        </div>
      )}

      <div className="editor-main">
        {wide && (
          <aside className="editor-palette" aria-label="节点目录面板">
            {paletteContent}
          </aside>
        )}
        <section className="editor-canvas" aria-label="作业画布">
          <FlowCanvas
            key={serverJob.code}
            draft={draft}
            nodeTypes={nodeTypes}
            issues={issues}
            selectedNodeKey={selectedNodeKey}
            selectedEdgeId={selectedEdgeId}
            onSelectNode={handleSelectNode}
            onSelectEdge={handleSelectEdge}
            onAddNodeAt={handleAddNode}
            onMoveNode={handleMoveNode}
            onConnect={handleConnect}
            onRequestDeleteNode={canEdit ? requestRemoveNode : undefined}
            showMiniMap={wide}
            onOpenPalette={!wide ? () => setPaletteOpen(true) : undefined}
          />
        </section>
        {wide && (
          <aside className="editor-inspector" aria-label="属性面板">
            {inspectorContent}
          </aside>
        )}
      </div>

      {!wide && (
        <>
          <Drawer
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            placement="left"
            size={340}
            title="节点目录"
            rootClassName="responsive-drawer editor-drawer"
            styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', minHeight: 0 } }}
          >
            {paletteContent}
          </Drawer>
          <Drawer
            open={inspectorOpen}
            onClose={() => setInspectorOpen(false)}
            placement="right"
            size={420}
            title="属性"
            rootClassName="responsive-drawer editor-drawer"
            styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', minHeight: 0 } }}
          >
            {inspectorContent}
          </Drawer>
        </>
      )}

      <RevisionsDrawer
        open={revisionsOpen}
        jobCode={code}
        jobName={draft.name || code}
        currentRevisionNo={serverJob.revisionNo}
        readOnly={!canEdit}
        onClose={() => setRevisionsOpen(false)}
        onRestore={handleRestoreRevision}
      />

      <RunModal
        open={runModal !== null}
        jobCode={code}
        jobName={draft.name || code}
        mode={runModal ?? 'test'}
        initialParams={draft.defaultParams}
        initialVariableDefs={draft.variableDefs}
        beforeRun={runModal === 'test' ? beforeRun : undefined}
        returnFocusTestId={runModal === 'real' ? 'editor-run-real' : 'editor-run-test'}
        onClose={() => setRunModal(null)}
        onStarted={(run) => {
          setRunModal(null)
          navigate(`/runs/${encodeURIComponent(run.jobCode)}/${run.runSeq}`)
        }}
      />

      <Modal
        open={publishOpen}
        title={`发布作业（将生成第 ${(serverJob.revisionNo ?? 0) + 1} 次修订）`}
        onCancel={() => {
          if (!publishing) setPublishOpen(false)
        }}
        footer={
          <div className="modal-footer">
            <Button onClick={() => setPublishOpen(false)} disabled={publishing}>
              取消
            </Button>
            <Button
              type="primary"
              loading={publishing}
              onClick={() => void handlePublish()}
              data-testid="publish-submit"
            >
              {publishing ? '发布中…' : `发布第 ${(serverJob.revisionNo ?? 0) + 1} 次修订`}
            </Button>
          </div>
        }
        mask={{ closable: false }}
        width={540}
        destroyOnHidden
        afterOpenChange={(visible) => {
          if (visible) focusInModalById('publish-message')
        }}
      >
        <div className="modal-body-stack">
          <p className="modal-intro">
            将当前草稿发布为第 {(serverJob.revisionNo ?? 0) + 1} 次修订，并记录所用插件版本。之后正式运行和定时运行都使用它。
          </p>
          {publishError !== null && (
            <Alert
              type="error"
              showIcon
              title="发布失败"
              description={errorMessage(publishError)}
              data-testid="publish-error"
            />
          )}
          <div className="form-field">
            <label className="form-field__label" htmlFor="publish-message">
              修订说明（可选）
            </label>
            <Input.TextArea
              id="publish-message"
              rows={3}
              maxLength={200}
              showCount
              value={publishMessage}
              onChange={(e) => setPublishMessage(e.target.value)}
              placeholder="例如：调整重试次数并新增导出节点"
              data-testid="publish-message"
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={!!tokenModal}
        title={tokenModal?.title ?? '外部触发密钥'}
        onCancel={() => setTokenModal(null)}
        footer={
          <div className="modal-footer">
            <Button type="primary" onClick={() => setTokenModal(null)}>
              我已保存，关闭
            </Button>
          </div>
        }
        width={580}
        mask={{ closable: false }}
        destroyOnHidden
      >
        {tokenModal && (
          <div className="modal-body-stack">
            {tokenModal.token ? (
              <>
                <Alert
                  type="warning"
                  showIcon
                  title="新密钥只显示这一次"
                  description="关闭后无法再次查看这个密钥；如果丢失只能重新生成，旧密钥会立即失效。请立即复制并通过安全的方式保存。"
                />
                <CodeBlock
                  text={tokenModal.token}
                  language="外部触发密钥"
                  copyable
                  maxHeight={120}
                  ariaLabel="新的外部触发密钥"
                  testId="webhook-token-value"
                />
                <p className="hint-text">
                  这个密钥等同于密码：拿到它的人都可以从外部触发这个作业。请勿发给无关人员，也不要写入公开文档。
                </p>
                <details className="tech-details">
                  <summary>接口调用说明（技术人员）</summary>
                  <div className="error-detail">
                    <p>
                      向 <code>/webhook/&lt;上面的密钥&gt;</code> 发送 HTTP POST 请求即可触发一次正式运行。
                    </p>
                    <p>请求头：<code>Content-Type: application/json</code>；请求体为 JSON 对象，会作为本次运行的参数。</p>
                    <p>重新生成密钥后，旧密钥立即失效，继续使用旧密钥的调用会失败。</p>
                  </div>
                </details>
              </>
            ) : (
              <Alert
                type={tokenModal.configured ? 'success' : 'info'}
                showIcon
                title={tokenModal.configured ? '已配置外部触发密钥' : '尚未配置外部触发密钥'}
                description={
                  tokenModal.configured
                    ? '密钥已配置（出于安全考虑不再显示明文）。如需更换，请使用「重新生成外部触发密钥」；旧密钥会立即失效。'
                    : '当前还没有可用的外部触发密钥。请使用「重新生成外部触发密钥」生成一个；新密钥只显示一次。'
                }
              />
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={!!yamlModal}
        title="导出备份文件（只读）"
        onCancel={() => setYamlModal(null)}
        footer={
          <div className="modal-footer">
            <Button type="primary" onClick={() => setYamlModal(null)}>
              关闭
            </Button>
          </div>
        }
        width={660}
        destroyOnHidden
      >
        {yamlModal && (
          <div className="modal-body-stack">
            <p className="modal-intro">
              以下为当前已保存草稿的内容，可用于备份或迁移到其他环境。文件为 YAML 格式，通常不需要手动修改；如需修改请回到编辑器。
            </p>
            <CodeBlock
              text={yamlModal.yaml}
              language="YAML"
              copyable
              maxHeight={420}
              ariaLabel="作业备份内容"
            />
          </div>
        )}
      </Modal>

      <Modal
        open={blocker.state === 'blocked'}
        title="离开编辑器？"
        onCancel={() => {
          if (blocker.state === 'blocked') blocker.reset()
        }}
        footer={
          <div className="modal-footer">
            <Button
              autoFocus
              onClick={() => {
                if (blocker.state === 'blocked') blocker.reset()
              }}
            >
              留在此页
            </Button>
            <Button
              danger
              type="primary"
              onClick={() => {
                if (blocker.state === 'blocked') blocker.proceed()
              }}
              data-testid="editor-leave-confirm"
            >
              放弃修改并离开
            </Button>
          </div>
        }
        mask={{ closable: false }}
        width={480}
        destroyOnHidden
      >
        <p>当前有未保存的修改（草稿或访问权限），离开后这些修改将丢失且无法恢复。</p>
        <p className="hint-text">可以先留在此页点击「保存」保存草稿，或点击「保存访问权限」，再离开。</p>
      </Modal>
    </div>
  )
}
