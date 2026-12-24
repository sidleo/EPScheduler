import { useCallback, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Checkbox, Drawer, Modal, Select, Switch, Tooltip } from 'antd'
import {
  ExclamationCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  RollbackOutlined,
} from '@ant-design/icons'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { api, errorMessage } from '../api/client'
import type { PluginComponentInfo, PluginInfo } from '../api/types'
import { InfoTip } from '../components/InfoTip'
import { PageHeader } from '../components/PageHeader'
import { EmptyState, ErrorState, LoadingBlock, NoPermission } from '../components/StateBlocks'
import { PluginStatusTag, ToneTag } from '../components/StatusTag'
import { useResource } from '../hooks/useResource'
import { formatDateTime } from '../utils/format'
import { describePermission } from '../utils/permissions'
import { InstallWizard } from '../features/plugins/InstallWizard'
import { invalidateUiExtensionPagesCache } from '../utils/extensionPages'
import { invalidateUiExtensionSlotsCache } from '../utils/extensionSlots'
import { invalidatePluginCatalogCache } from '../utils/pluginCatalog'
import { invalidatePluginSettingsCache } from '../utils/pluginSettings'
import {
  BUILTIN_PLUGIN_NOTICE,
  PLUGIN_COMPONENT_TYPE_LABEL,
  canManagePlugin,
  canTogglePlugin,
  groupPluginsForList,
  pluginDisplayName,
  pluginErrorMessage,
  pluginsSummaryText,
  resolveComponentDependencies,
  resolvePluginDependencies,
  safeTestId,
  showsBuiltinReadonlyNotice,
  sortPluginComponents,
} from '../utils/plugins'

function safeId(name: string): string {
  return safeTestId(name)
}

export function PluginsPage() {
  const auth = useAuth()
  const { message, modal } = App.useApp()
  const isAdmin = auth.user?.role === 'admin'

  const pluginsRes = useResource(
    async (signal) => {
      if (!isAdmin) return []
      const res = await api.listPlugins(signal)
      return res.items
    },
    [isAdmin],
    { keepPreviousData: true },
  )
  const { setData: setPlugins, reload } = pluginsRes

  const [wizardOpen, setWizardOpen] = useState(false)
  const [pending, setPending] = useState<{ name: string; action: 'enable' | 'disable' } | null>(null)
  const [componentPending, setComponentPending] = useState<{ pluginName: string; componentId: string } | null>(null)
  // 单一「内置插件」折叠组：每次页面加载默认收起（不做持久化）；其他插件始终扁平可见
  const [builtinOpen, setBuiltinOpen] = useState(false)
  // 插件详情抽屉：按 name 派生当前插件，操作成功后内容自动更新
  const [detailName, setDetailName] = useState<string | null>(null)

  // 回滚弹窗状态
  const [rollbackTarget, setRollbackTarget] = useState<PluginInfo | null>(null)
  const [rollbackVersion, setRollbackVersion] = useState<string | undefined>(undefined)
  const [rollbackSubmitting, setRollbackSubmitting] = useState(false)
  const [rollbackError, setRollbackError] = useState<unknown>(null)

  // 卸载弹窗状态（需勾选知晓后确认）
  const [removeTarget, setRemoveTarget] = useState<PluginInfo | null>(null)
  const [removeAck, setRemoveAck] = useState(false)
  const [removeSubmitting, setRemoveSubmitting] = useState(false)
  const [removeError, setRemoveError] = useState<unknown>(null)
  const removeCancelRef = useRef<HTMLButtonElement | null>(null)

  const replacePlugin = useCallback(
    (info: PluginInfo) => {
      setPlugins((prev) => (prev ? prev.map((p) => (p.name === info.name ? info : p)) : prev))
    },
    [setPlugins],
  )

  const handleToggle = (plugin: PluginInfo, enable: boolean): void => {
    const label = pluginDisplayName(plugin)
    const testId = safeId(plugin.name)
    const providesNodes = plugin.nodes.length > 0
    modal.confirm({
      title: enable ? `启用「${label} v${plugin.version}」？` : `停用「${label} v${plugin.version}」？`,
      icon: <ExclamationCircleOutlined />,
      content: enable ? (
        providesNodes ? (
          <div>
            <p>将新增 {plugin.nodes.length} 个可用节点。</p>
            <p className="muted">若节点重名或插件无法启动，会保持停用并说明原因。</p>
          </div>
        ) : (
          <div>
            <p>启用后，它提供的页面与功能会恢复可用。</p>
          </div>
        )
      ) : providesNodes ? (
        <div>
          <p>使用它的作业将无法检查和运行。</p>
          <p className="muted">正在运行的任务结束后才能停用；停用不会删除插件。</p>
        </div>
      ) : (
        <div>
          <p>它提供的页面与功能将不可用，可随时重新启用。</p>
        </div>
      ),
      okText: enable ? '启用插件' : '停用插件',
      cancelText: '取消',
      okButtonProps: enable ? undefined : { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        setPending({ name: plugin.name, action: enable ? 'enable' : 'disable' })
        try {
          const info = enable ? await api.enablePlugin(plugin.name) : await api.disablePlugin(plugin.name)
          replacePlugin(info)
          invalidateUiExtensionPagesCache()
          invalidateUiExtensionSlotsCache()
          invalidatePluginCatalogCache()
      invalidatePluginSettingsCache()
          message.success(enable ? `已启用插件「${label}」` : `已停用插件「${label}」`)
        } catch (err) {
          message.error(pluginErrorMessage(err), 6)
          reload()
        } finally {
          setPending(null)
        }
      },
      afterClose: () => {
        window.setTimeout(() => {
          const el = document.querySelector<HTMLElement>(
            `[data-testid="plugin-disable-${testId}"], [data-testid="plugin-enable-${testId}"]`,
          )
          el?.focus()
        }, 70)
      },
    })
  }

  const openRollback = (plugin: PluginInfo): void => {
    setRollbackTarget(plugin)
    setRollbackVersion(undefined)
    setRollbackError(null)
    setRollbackSubmitting(false)
  }

  const handleRollback = async (): Promise<void> => {
    if (!rollbackTarget || !rollbackVersion) return
    setRollbackSubmitting(true)
    setRollbackError(null)
    try {
      const info = await api.rollbackPlugin(rollbackTarget.name, rollbackVersion)
      replacePlugin(info)
      invalidateUiExtensionPagesCache()
          invalidateUiExtensionSlotsCache()
      invalidatePluginCatalogCache()
      invalidatePluginSettingsCache()
      message.success(`已将插件「${pluginDisplayName(rollbackTarget)}」切换到版本 v${rollbackVersion}`)
      setRollbackTarget(null)
    } catch (err) {
      setRollbackError(err)
    } finally {
      setRollbackSubmitting(false)
    }
  }

  const openRemove = (plugin: PluginInfo): void => {
    setRemoveTarget(plugin)
    setRemoveAck(false)
    setRemoveError(null)
    setRemoveSubmitting(false)
  }

  const handleRemove = async (): Promise<void> => {
    if (!removeTarget || !removeAck) return
    setRemoveSubmitting(true)
    setRemoveError(null)
    try {
      await api.removePlugin(removeTarget.name)
      invalidateUiExtensionPagesCache()
          invalidateUiExtensionSlotsCache()
      invalidatePluginCatalogCache()
      invalidatePluginSettingsCache()
      message.success(`已卸载插件「${pluginDisplayName(removeTarget)}」`)
      const removedName = removeTarget.name
      setRemoveTarget(null)
      setDetailName((current) => (current === removedName ? null : current))
      setPlugins((prev) => (prev ? prev.filter((p) => p.name !== removedName) : prev))
      reload()
    } catch (err) {
      setRemoveError(err)
    } finally {
      setRemoveSubmitting(false)
    }
  }

  const handleComponentToggle = async (
    plugin: PluginInfo,
    component: PluginComponentInfo,
    nextEnabled: boolean,
  ): Promise<void> => {
    if (componentPending) return
    setComponentPending({ pluginName: plugin.name, componentId: component.id })
    try {
      const info = nextEnabled
        ? await api.enablePluginComponent(plugin.name, component.id)
        : await api.disablePluginComponent(plugin.name, component.id)
      replacePlugin(info)
      // 让 Web 内置页守卫/导航、外部 iframe 页面列表立即按新组件状态刷新（无需刷新整页）
      invalidatePluginCatalogCache()
      invalidatePluginSettingsCache()
      invalidateUiExtensionPagesCache()
          invalidateUiExtensionSlotsCache()
      message.success(`已${nextEnabled ? '启用' : '停用'}组件「${component.label}」`)
    } catch (err) {
      message.error(pluginErrorMessage(err), 6)
    } finally {
      setComponentPending(null)
    }
  }

  const plugins = useMemo(() => pluginsRes.data ?? [], [pluginsRes.data])
  const pluginGroups = useMemo(() => groupPluginsForList(plugins), [plugins])
  const detailPlugin = detailName ? plugins.find((plugin) => plugin.name === detailName) ?? null : null

  const renderPluginRow = (plugin: PluginInfo) => {
    const id = safeId(plugin.name)
    const label = pluginDisplayName(plugin)
    return (
      <div key={plugin.name} className="card plugin-row" data-testid={`plugin-card-${id}`} role="listitem">
        <div className="plugin-row__main">
          <div className="plugin-row__heading">
            <span className="plugin-row__name" title={label}>
              {label}
            </span>
            <span className="plugin-row__pkg mono" title={plugin.name}>
              {plugin.name}
            </span>
            <span className="plugin-row__tags">
              {plugin.builtin && <ToneTag tone="info">内置</ToneTag>}
              <ToneTag tone="neutral">v{plugin.version}</ToneTag>
              <PluginStatusTag status={plugin.status} />
            </span>
          </div>
          <p className="plugin-row__desc" title={plugin.description || undefined}>
            {plugin.description || '暂无描述'}
          </p>
        </div>
        <Button
          className="plugin-row__detail"
          size="small"
          onClick={() => setDetailName(plugin.name)}
          data-testid={`plugin-detail-${id}`}
          aria-label={`查看插件「${label}」详情`}
        >
          详情
        </Button>
      </div>
    )
  }

  if (!isAdmin) {
    return (
      <div className="page">
        <PageHeader title="插件" description="安装、启用、停用、切换版本或卸载插件。" />
        <div className="card">
          <NoPermission
            title="无权限访问插件管理"
            description="只有管理员可以安装、启用、停用、切换版本或卸载插件。"
            action={
              <Link to="/jobs">
                <Button type="primary">返回作业列表</Button>
              </Link>
            }
          />
        </div>
      </div>
    )
  }

  const rollbackOptions = rollbackTarget
    ? [...rollbackTarget.installedVersions]
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map((v) => ({
          value: v,
          label:
            v === rollbackTarget.activeVersion
              ? `${v}（当前活动版本）`
              : v === rollbackTarget.version
                ? `${v}（当前版本）`
                : v,
        }))
    : []

  return (
    <div className="page">
      <PageHeader
        title="插件"
        description="安装、启用、停用、切换版本或卸载插件。"
        extra={
          <div className="page-header__actions">
            <Button icon={<ReloadOutlined />} onClick={() => reload()} loading={pluginsRes.loading && !!pluginsRes.data}>
              刷新
            </Button>
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => setWizardOpen(true)}
              title="安装前会显示来源与权限"
              data-testid="plugins-install-open"
            >
              安装插件
            </Button>
          </div>
        }
      />

      {pluginsRes.loading && !pluginsRes.data ? (
        <div className="card">
          <LoadingBlock label="正在加载已安装插件…" rows={6} />
        </div>
      ) : pluginsRes.error && !pluginsRes.data ? (
        <div className="card">
          <ErrorState title="加载插件列表失败" error={pluginsRes.error} onRetry={() => reload()} />
        </div>
      ) : plugins.length === 0 ? (
        <div className="card">
          <EmptyState
            title="还没有插件"
            description="安装后可在节点目录使用它提供的节点。"
            action={
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setWizardOpen(true)}>
                安装插件
              </Button>
            }
          />
        </div>
      ) : (
        <>
          <div className="section-meta" aria-live="polite">
            {pluginsSummaryText(plugins)}
          </div>
          <div className="plugin-groups">
            <section className="plugin-group plugin-builtin-group" data-testid="plugin-group-builtin">
              <button
                type="button"
                id="plugin-builtin-toggle"
                className="plugin-builtin-group__toggle"
                aria-expanded={builtinOpen}
                aria-controls="plugin-builtin-content"
                data-testid="plugin-builtin-toggle"
                onClick={() => setBuiltinOpen((open) => !open)}
              >
                <span className="plugin-builtin-group__title" id="plugin-builtin-toggle-label">
                  内置插件
                </span>
                <span className="plugin-builtin-group__count">{pluginGroups.builtin.length} 个</span>
                <RightOutlined
                  aria-hidden
                  className={`plugin-builtin-group__chevron${builtinOpen ? ' is-open' : ''}`}
                />
              </button>
              {builtinOpen && (
                <div
                  id="plugin-builtin-content"
                  className="plugin-builtin-group__content"
                  data-testid="plugin-builtin-content"
                  role="region"
                  aria-labelledby="plugin-builtin-toggle-label"
                >
                  <div className="plugin-list" role="list" aria-label="内置插件列表">
                    {pluginGroups.builtin.map((plugin) => renderPluginRow(plugin))}
                  </div>
                </div>
              )}
            </section>

            {pluginGroups.thirdParty.length > 0 ? (
              <div className="plugin-list plugin-third-party-list" role="list" aria-label="已安装的插件">
                {pluginGroups.thirdParty.map((plugin) => renderPluginRow(plugin))}
              </div>
            ) : (
              <div className="card plugin-group__empty" data-testid="plugin-third-party-empty">
                <EmptyState title="还没有安装其他插件" description="安装后会显示在这里。" compact />
              </div>
            )}
          </div>
        </>      )}

      {pluginsRes.error !== null && pluginsRes.data && (
        <div className="inline-error" role="alert">
          <span>刷新插件列表失败：{errorMessage(pluginsRes.error)}</span>
          <Button size="small" onClick={() => reload()}>
            重试
          </Button>
        </div>
      )}

      {/* 插件详情抽屉：完整信息与操作都放在这里 */}
      <Drawer
        open={detailPlugin !== null}
        onClose={() => setDetailName(null)}
        title="插件详情"
        placement="right"
        size={560}
        zIndex={900}
        rootClassName="plugin-detail-drawer-root"
        destroyOnHidden
      >
        {detailPlugin &&
          (() => {
            const id = safeId(detailPlugin.name)
            const pendingHere = pending?.name === detailPlugin.name
            const otherVersions = detailPlugin.installedVersions.filter((v) => v !== detailPlugin.activeVersion)
            const dependencies = resolvePluginDependencies(detailPlugin.requires, plugins)
            const components = sortPluginComponents(detailPlugin.components ?? [])
            const pluginActive = detailPlugin.enabled && detailPlugin.status === 'active'
            const toggleAllowed = canTogglePlugin(detailPlugin)
            const manageAllowed = canManagePlugin(detailPlugin)
            const showNotice = showsBuiltinReadonlyNotice(detailPlugin)
            const showButtons = toggleAllowed || manageAllowed
            return (
              <div className="plugin-detail" data-testid="plugin-detail-drawer">
                <div className="plugin-detail__scroll">
                  <div className="plugin-detail__header">
                    <h2 className="plugin-detail__title">{pluginDisplayName(detailPlugin)}</h2>
                    <div className="plugin-detail__ident">
                      <span className="mono plugin-detail__pkg">{detailPlugin.name}</span>
                      <ToneTag tone="neutral">v{detailPlugin.version}</ToneTag>
                      {detailPlugin.builtin && <ToneTag tone="info">内置</ToneTag>}
                      <PluginStatusTag status={detailPlugin.status} />
                    </div>
                    {detailPlugin.description && <p className="plugin-detail__desc">{detailPlugin.description}</p>}
                  </div>

                  {detailPlugin.status === 'failed' && (
                    <Alert
                      className="plugin-detail__error"
                      type="error"
                      showIcon
                      title="插件暂时无法使用"
                      description={
                        <div>
                          <p>
                            插件启动失败，可能缺少所需组件。可尝试切换旧版本；仍不行请停用并联系提供者。
                          </p>
                          {detailPlugin.error && (
                            <details className="tech-details">
                              <summary>技术信息（供管理员排查）</summary>
                              <pre>{detailPlugin.error}</pre>
                            </details>
                          )}
                        </div>
                      }
                    />
                  )}

                  <section
                    className="plugin-components"
                    data-testid="plugin-components"
                    aria-labelledby={`plugin-components-title-${id}`}
                  >
                    <div className="plugin-components__head">
                      <h3 className="plugin-components__title" id={`plugin-components-title-${id}`}>
                        组件
                      </h3>
                      <span className="plugin-components__count">{components.length} 个</span>
                    </div>
                    {!pluginActive && (
                      <p className="plugin-components__hint" data-testid={`plugin-components-disabled-hint-${id}`}>
                        插件当前未启用，请先启用插件后再调整组件。
                      </p>
                    )}
                    {components.length > 0 ? (
                      <ul className="plugin-components__list">
                        {components.map((component) => {
                          const typeLabel = PLUGIN_COMPONENT_TYPE_LABEL[component.type] ?? component.type
                          const readonlyComponent = component.canDisable === false
                          const pendingThis =
                            componentPending?.pluginName === detailPlugin.name &&
                            componentPending?.componentId === component.id
                          const requires = component.requires ?? []
                          const dependencyLabels = resolveComponentDependencies(requires, plugins).map(
                            (dependency) => dependency.label,
                          )
                          return (
                            <li
                              key={component.id}
                              className="plugin-component"
                              data-testid={`plugin-component-${component.id}`}
                            >
                              <div className="plugin-component__main">
                                <span className="plugin-component__label">{component.label}</span>
                                <span className="plugin-component__meta">
                                  <ToneTag tone="neutral">{typeLabel}</ToneTag>
                                  <span className="mono muted plugin-component__id">{component.id}</span>
                                </span>
                                {readonlyComponent && (
                                  <span className="plugin-component__readonly">不可停用</span>
                                )}
                                {requires.length > 0 && (
                                  <p
                                    className="plugin-component__requires"
                                    data-testid={`plugin-component-requires-${component.id}`}
                                    title={requires.join('、')}
                                  >
                                    依赖：{dependencyLabels.join('、')}
                                  </p>
                                )}
                              </div>
                              <Switch
                                size="small"
                                checked={component.enabled}
                                loading={pendingThis}
                                disabled={
                                  !pluginActive ||
                                  readonlyComponent ||
                                  componentPending !== null ||
                                  pendingHere
                                }
                                onChange={(checked) => void handleComponentToggle(detailPlugin, component, checked)}
                                data-testid={`plugin-component-toggle-${id}-${safeId(component.id)}`}
                                aria-label={`${component.label}（${typeLabel}）`}
                              />
                            </li>
                          )
                        })}
                      </ul>
                    ) : (
                      <p className="hint-text plugin-components__empty">该插件没有可单独开关的组件。</p>
                    )}
                    {components.length > 0 && (
                      <p className="hint-text plugin-components__note">
                        组件可单独开关，不会卸载插件。
                      </p>
                    )}
                  </section>

                  <dl className="plugin-detail__meta">
                    <div className="plugin-meta-item">
                      <dt>当前版本</dt>
                      <dd className="mono">{detailPlugin.activeVersion ? `v${detailPlugin.activeVersion}` : '未启用'}</dd>
                    </div>
                    <div className="plugin-meta-item">
                      <dt>已安装的版本</dt>
                      <dd className="mono">{detailPlugin.installedVersions.join('、') || '—'}</dd>
                    </div>
                    <div className="plugin-meta-item">
                      <dt>安装时间</dt>
                      <dd className="mono-soft">{formatDateTime(detailPlugin.installedAt, false)}</dd>
                    </div>
                    <div className="plugin-meta-item">
                      <dt>来源</dt>
                      <dd>
                        {detailPlugin.builtin ? (
                          <span className="muted">内置插件，随调度器提供</span>
                        ) : detailPlugin.source ? (
                          <div className="plugin-source">
                            <span className="wrap-anywhere">
                              {detailPlugin.source.url.startsWith('http') ? detailPlugin.source.url : '本地安装包'}
                            </span>
                            <span className="plugin-source__meta">
                              版本：<span className="mono">{detailPlugin.source.ref || '—'}</span>
                            </span>
                          </div>
                        ) : (
                          <span className="muted">从本地文件安装（未记录来源）</span>
                        )}
                      </dd>
                    </div>
                    <div className="plugin-meta-item">
                      <dt>
                        权限说明
                        <InfoTip
                          label="权限说明"
                          help="由插件作者提供，仅用于提前了解，不能限制插件实际能做什么。"
                        />
                      </dt>
                      <dd>
                        {detailPlugin.permissions.length > 0 ? (
                          <span className="chip-list chip-list--inline">
                            {detailPlugin.permissions.map((p) => (
                              <code key={p} className="code-chip">
                                {describePermission(p)}
                              </code>
                            ))}
                          </span>
                        ) : (
                          <span className="muted">未声明权限</span>
                        )}
                      </dd>
                    </div>
                    <div className="plugin-meta-item">
                      <dt>依赖插件</dt>
                      <dd>
                        {dependencies.length > 0 ? (
                          <ul className="plugin-requires" data-testid={`plugin-requires-${id}`}>
                            {dependencies.map((dependency) => (
                              <li key={dependency.id}>
                                <span>{dependency.label}</span>
                                {dependency.name !== dependency.label && (
                                  <span className="mono muted">{dependency.name}</span>
                                )}
                                {!dependency.available && <span className="muted">（当前不可用）</span>}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <span className="muted">不依赖其他插件</span>
                        )}
                      </dd>
                    </div>
                    <div className="plugin-meta-item">
                      <dt>提供的节点</dt>
                      <dd>
                        {detailPlugin.nodes.length > 0 ? (
                          <ul className="plugin-nodes">
                            {detailPlugin.nodes.map((n) => (
                              <li key={n.code}>
                                <span>{n.displayName}</span>
                                <span className="mono muted">{n.code}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <span className="muted">不提供节点</span>
                        )}
                      </dd>
                    </div>
                  </dl>

                  {detailPlugin.source && (
                    <details className="tech-details plugin-detail__tech">
                      <summary>技术信息（供管理员核对）</summary>
                      <dl className="summary-list summary-list--compact">
                        <div className="summary-list__row">
                          <dt>完整包名</dt>
                          <dd className="mono wrap-anywhere">
                            {detailPlugin.name}@{detailPlugin.version}
                          </dd>
                        </div>
                        <div className="summary-list__row">
                          <dt>提交编号</dt>
                          <dd className="mono wrap-anywhere">{detailPlugin.source.commit}</dd>
                        </div>
                        <div className="summary-list__row">
                          <dt>文件校验值（SHA-256）</dt>
                          <dd className="mono wrap-anywhere">{detailPlugin.source.sha256}</dd>
                        </div>
                        <div className="summary-list__row">
                          <dt>版本引用</dt>
                          <dd className="mono wrap-anywhere">{detailPlugin.source.ref}</dd>
                        </div>
                      </dl>
                    </details>
                  )}
                </div>

                {(showButtons || showNotice) && (
                  <div className="plugin-detail__actions">
                    {detailPlugin.builtin && detailPlugin.canDisable && (
                      <p className="plugin-detail__notice" data-testid={`plugin-builtin-toggle-hint-${id}`}>
                        内置插件：可停用，停用后它提供的页面与功能将不可用；可随时重新启用。
                      </p>
                    )}
                    {showNotice && (
                      <p className="plugin-detail__notice" data-testid={`plugin-builtin-notice-${id}`}>
                        {BUILTIN_PLUGIN_NOTICE}
                      </p>
                    )}
                    {showButtons && (
                      <div className="plugin-detail__buttons">
                        {toggleAllowed &&
                          (detailPlugin.enabled ? (
                            <Button
                              onClick={() => handleToggle(detailPlugin, false)}
                              loading={pendingHere && pending?.action === 'disable'}
                              disabled={pendingHere}
                              data-testid={`plugin-disable-${id}`}
                            >
                              停用
                            </Button>
                          ) : (
                            <Button
                              onClick={() => handleToggle(detailPlugin, true)}
                              loading={pendingHere && pending?.action === 'enable'}
                              disabled={pendingHere}
                              data-testid={`plugin-enable-${id}`}
                            >
                              启用
                            </Button>
                          ))}
                        {manageAllowed && (
                          <>
                            <Tooltip title={otherVersions.length === 0 ? '没有其他已安装的版本可供切换' : undefined}>
                              <span className="btn-wrap">
                                <Button
                                  icon={<RollbackOutlined />}
                                  onClick={() => openRollback(detailPlugin)}
                                  disabled={detailPlugin.installedVersions.length <= 1 || pendingHere}
                                  data-testid={`plugin-rollback-${id}`}
                                >
                                  切换版本
                                </Button>
                              </span>
                            </Tooltip>
                            <Button
                              danger
                              onClick={() => openRemove(detailPlugin)}
                              disabled={pendingHere}
                              data-testid={`plugin-remove-${id}`}
                            >
                              卸载
                            </Button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })()}
      </Drawer>

      <InstallWizard
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
        onInstalled={() => {
          invalidateUiExtensionPagesCache()
          invalidateUiExtensionSlotsCache()
          invalidatePluginCatalogCache()
      invalidatePluginSettingsCache()
          reload()
        }}
      />

      {/* 回滚确认 */}
      <Modal
        open={!!rollbackTarget}
        title={
          rollbackTarget ? `切换插件版本「${pluginDisplayName(rollbackTarget)}」` : '切换插件版本'
        }
        okText="确认切换"
        cancelText="取消"
        onCancel={() => {
          if (!rollbackSubmitting) setRollbackTarget(null)
        }}
        onOk={() => void handleRollback()}
        confirmLoading={rollbackSubmitting}
        okButtonProps={{ disabled: !rollbackVersion || rollbackVersion === rollbackTarget?.activeVersion }}
        mask={{ closable: false }}
        width={560}
        destroyOnHidden
      >
        {rollbackTarget && (
          <div className="modal-body-stack">
            <Alert
              type="warning"
              showIcon
              title="切换版本会换回旧版本，请确认影响范围"
              description={
                <div>
                  <p>
                    将把「{pluginDisplayName(rollbackTarget)}」从 v
                    {rollbackTarget.activeVersion ?? rollbackTarget.version} 切换到所选版本，插件仍保持启用。
                  </p>
                  <p>
                    如果有已发布的作业正在使用其他版本，切换后这些作业可能无法运行。请重新检查并发布受影响的作业。
                  </p>
                </div>
              }
            />
            <div className="form-field">
              <label className="form-field__label" htmlFor="plugin-rollback-version">
                选择要切换到的版本
              </label>
              <Select
                id="plugin-rollback-version"
                value={rollbackVersion}
                onChange={setRollbackVersion}
                options={rollbackOptions}
                placeholder="请选择要切换到的版本"
                className="full-width"
                data-testid="plugin-rollback-version"
                aria-label="选择要切换到的版本"
              />
            </div>
            {rollbackVersion && rollbackVersion === rollbackTarget.activeVersion && (
              <p className="hint-text">所选版本已是当前使用的版本，无需切换。</p>
            )}
            {rollbackError !== null && (
              <Alert
                type="error"
                showIcon
                title="切换版本失败"
                description={pluginErrorMessage(rollbackError)}
                data-testid="plugin-rollback-error"
              />
            )}
          </div>
        )}
      </Modal>

      {/* 卸载确认（需勾选知晓后确认） */}
      <Modal
        open={!!removeTarget}
        title={removeTarget ? `卸载插件「${pluginDisplayName(removeTarget)}」？` : '卸载插件'}
        onCancel={() => {
          if (!removeSubmitting) setRemoveTarget(null)
        }}
        footer={
          <div className="modal-footer">
            <Button
              ref={removeCancelRef}
              onClick={() => {
                if (!removeSubmitting) setRemoveTarget(null)
              }}
              disabled={removeSubmitting}
              autoFocus
            >
              取消
            </Button>
            <Button
              danger
              type="primary"
              loading={removeSubmitting}
              disabled={!removeAck || removeSubmitting}
              onClick={() => void handleRemove()}
              data-testid="plugin-uninstall-confirm"
            >
              {removeSubmitting ? '正在卸载…' : '卸载插件'}
            </Button>
          </div>
        }
        mask={{ closable: false }}
        width={560}
        destroyOnHidden
        afterOpenChange={(open) => {
          // 卸载确认默认焦点放在「取消」，避免误触危险操作
          if (open) window.setTimeout(() => removeCancelRef.current?.focus(), 0)
        }}
      >
        {removeTarget && (
          <div className="modal-body-stack">
            <Alert
              type="error"
              showIcon
              title="卸载后无法恢复"
              description={
                <div>
                  <p>
                    将移除「{pluginDisplayName(removeTarget)}」的全部已安装版本（
                    {removeTarget.installedVersions.join('、')}），并移除它提供的节点。
                  </p>
                  <p>使用它的已发布作业需重新安装后才能运行；有任务运行时无法卸载。</p>
                </div>
              }
            />
            <Checkbox
              checked={removeAck}
              onChange={(e) => setRemoveAck(e.target.checked)}
              data-testid="plugin-uninstall-ack"
            >
              我明白卸载后，使用它的已发布作业需重新安装才能运行。
            </Checkbox>
            {removeError !== null && (
              <Alert
                type="error"
                showIcon
                title="卸载失败"
                description={pluginErrorMessage(removeError)}
                data-testid="plugin-uninstall-error"
              />
            )}
          </div>
        )}
      </Modal>
    </div>
  )
}
