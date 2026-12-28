import { useMemo, useState } from 'react'
import { Alert, Button, Drawer, Input, Select, Switch, Tooltip } from 'antd'
import {
  ApartmentOutlined,
  ExclamationCircleFilled,
  ReloadOutlined,
  SearchOutlined,
  WarningFilled,
} from '@ant-design/icons'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { api } from '../api/client'
import type { NodeTypeInfo } from '../api/types'
import { PageHeader } from '../components/PageHeader'
import { CodeBlock } from '../components/CodeBlock'
import { Markdown } from '../components/Markdown'
import { EmptyState, ErrorState, LoadingBlock } from '../components/StateBlocks'
import { ToneTag } from '../components/StatusTag'
import { useResource } from '../hooks/useResource'
import { formatJson } from '../utils/format'
import { nodeScopePlacementLabel, nodeScopes, nodeTestModeLabel } from '../utils/nodeScopes'

export function CatalogPage() {
  const auth = useAuth()
  const catalogRes = useResource(async (signal) => {
    const res = await api.listNodeTypes(signal)
    return res.items
  }, [])
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState<string | undefined>(undefined)
  const [onlyAvailable, setOnlyAvailable] = useState(false)
  const [selectedCode, setSelectedCode] = useState<string | null>(null)

  const allNodes = catalogRes.data ?? []
  const categories = useMemo(
    () => Array.from(new Set(allNodes.map((item) => item.category).filter(Boolean))).sort(),
    [allNodes],
  )

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return allNodes
      .filter((item) => {
        if (category && item.category !== category) return false
        if (onlyAvailable && !item.available) return false
        if (!keyword) return true
        return (
          item.displayName.toLowerCase().includes(keyword) ||
          item.code.toLowerCase().includes(keyword) ||
          item.description.toLowerCase().includes(keyword) ||
          item.category.toLowerCase().includes(keyword)
        )
      })
      .sort((a, b) => {
        if (a.available !== b.available) return a.available ? -1 : 1
        return a.category.localeCompare(b.category, 'zh-Hans-CN') || a.displayName.localeCompare(b.displayName, 'zh-Hans-CN')
      })
  }, [allNodes, search, category, onlyAvailable])

  const selected = selectedCode ? allNodes.find((item) => item.code === selectedCode) ?? null : null
  const hasFilters = Boolean(search.trim() || category || onlyAvailable)

  const clearFilters = (): void => {
    setSearch('')
    setCategory(undefined)
    setOnlyAvailable(false)
  }

  const openDetail = (node: NodeTypeInfo): void => setSelectedCode(node.code)

  return (
    <div className="page">
      <PageHeader
        title="节点目录"
        description="查看节点的用途、配置和使用说明。"
        extra={
          <div className="page-header__actions">
            <Button icon={<ReloadOutlined />} onClick={() => catalogRes.reload()} loading={catalogRes.loading && !!catalogRes.data}>
              刷新
            </Button>
            {auth.user?.role === 'admin' && (
              <Link to="/plugins">
                <Button>管理插件</Button>
              </Link>
            )}
          </div>
        }
      />

      <section className="card" aria-label="节点列表">
        <div className="card__toolbar">
          <div className="filter-bar">
            <Input
              allowClear
              prefix={<SearchOutlined aria-hidden />}
              placeholder="搜索名称、用途或分类"
              aria-label="搜索节点"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="filter-search"
              data-testid="catalog-search"
            />
            <Select
              allowClear
              placeholder="全部分类"
              aria-label="按分类筛选节点"
              value={category}
              options={categories.map((c) => ({ value: c, label: c }))}
              onChange={(value) => setCategory(value)}
              className="filter-select filter-select--narrow"
              data-testid="catalog-category-filter"
            />
            <label className="switch-field">
              <Switch
                size="small"
                checked={onlyAvailable}
                onChange={setOnlyAvailable}
                aria-label="只看可用的节点"
                data-testid="catalog-only-available"
              />
              <span>只看可用的</span>
            </label>
            {hasFilters && (
              <Button type="link" onClick={clearFilters}>
                清除筛选
              </Button>
            )}
          </div>
          <div className="toolbar-summary" aria-live="polite">
            {catalogRes.data ? `共 ${allNodes.length} 个节点${hasFilters ? `，当前显示 ${filtered.length} 个` : ''}` : ''}
          </div>
        </div>

        {catalogRes.loading && !catalogRes.data ? (
          <LoadingBlock label="正在加载节点目录…" rows={6} />
        ) : catalogRes.error && !catalogRes.data ? (
          <ErrorState title="加载节点目录失败" error={catalogRes.error} onRetry={() => catalogRes.reload()} />
        ) : allNodes.length === 0 ? (
          <EmptyState
            icon={<ApartmentOutlined />}
            title="还没有可用的节点"
            description={
              auth.user?.role === 'admin'
                ? '可以到「插件」安装提供节点的插件；如果仍然没有内容，请联系管理员。'
                : '当前系统还没有可用的节点，请联系管理员。'
            }
            action={
              auth.user?.role === 'admin' ? (
                <Link to="/plugins">
                  <Button type="primary">去插件管理</Button>
                </Link>
              ) : undefined
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<ApartmentOutlined />}
            title="没有匹配的节点"
            description="当前搜索、分类或可用性筛选下没有节点，请调整条件。"
            action={<Button onClick={clearFilters}>清除筛选</Button>}
          />
        ) : (
          <div className="catalog-grid">
            {filtered.map((node) => (
              <article
                key={node.code}
                className={`catalog-card${node.available ? '' : ' catalog-card--unavailable'}`}
                onClick={() => openDetail(node)}
                data-testid={`catalog-card-${node.code}`}
              >
                <header className="catalog-card__head">
                  <h2 className="catalog-card__title" title={node.displayName}>
                    <button
                      type="button"
                      className="catalog-card__title-btn"
                      onClick={(event) => {
                        event.stopPropagation()
                        openDetail(node)
                      }}
                    >
                      {node.displayName}
                    </button>
                  </h2>
                  <div className="catalog-card__tags">
                    {node.sideEffects && (
                      <Tooltip
                        title={`正式运行会修改外部数据或触发外部操作；${
                          node.runInTestMode === true ? '测试运行也会实际执行。' : '试运行只预览结果。'
                        }`}
                      >
                        <ToneTag tone="warning" icon={<WarningFilled aria-hidden />}>
                          会影响外部
                        </ToneTag>
                      </Tooltip>
                    )}
                    {!node.available && (
                      <ToneTag tone="danger" icon={<ExclamationCircleFilled aria-hidden />}>
                        不可用
                      </ToneTag>
                    )}
                  </div>
                </header>
                <div className="catalog-card__code mono" title={node.code}>
                  {node.code}
                </div>
                <p className="catalog-card__desc" title={node.description}>
                  {node.description || '暂无描述'}
                </p>
                {!node.available && node.error && (
                  <p className="catalog-card__error" role="note">
                    <ExclamationCircleFilled aria-hidden /> <span>{node.error}</span>
                  </p>
                )}
                <footer className="catalog-card__foot">
                  <span className="catalog-card__meta">
                    <span className="plain-tag">{node.category}</span>
                    <span className="mono-soft">v{node.version}</span>
                  </span>
                  <span className="catalog-card__source" title={node.plugin ? `由插件 ${node.plugin.name} 提供` : '系统自带'}>
                    {node.plugin ? `由插件 ${node.plugin.name} 提供` : '系统自带'}
                  </span>
                </footer>
              </article>
            ))}
          </div>
        )}
        {catalogRes.error !== null && catalogRes.data && (
          <div className="inline-error card__inline-error" role="alert">
            <span>刷新失败，当前显示的可能不是最新内容。请稍后重试。</span>
            <Button size="small" onClick={() => catalogRes.reload()}>
              重试
            </Button>
            <details className="tech-details">
              <summary>技术信息（供管理员排查）</summary>
              <pre>{catalogRes.error instanceof Error ? catalogRes.error.message : '请稍后重试'}</pre>
            </details>
          </div>
        )}
      </section>

      <Drawer
        open={!!selected}
        onClose={() => setSelectedCode(null)}
        title={selected ? `节点详情 · ${selected.displayName}` : '节点详情'}
        size={640}
        rootClassName="responsive-drawer catalog-drawer"
        className="catalog-drawer__content"
      >
        {selected && (
          <div className="catalog-detail" data-testid="catalog-detail">
            <div className="catalog-detail__head">
              <div>
                <h2 className="catalog-detail__title">{selected.displayName}</h2>
                <div className="mono catalog-detail__code">{selected.code}</div>
              </div>
              <div className="catalog-detail__tags">
                {selected.sideEffects && (
                  <ToneTag tone="warning" icon={<WarningFilled aria-hidden />}>
                    会影响外部
                  </ToneTag>
                )}
                {selected.available ? (
                  <ToneTag tone="success">可用</ToneTag>
                ) : (
                  <ToneTag tone="danger" icon={<ExclamationCircleFilled aria-hidden />}>
                    不可用
                  </ToneTag>
                )}
              </div>
            </div>

            {!selected.available && (
              <Alert
                type="error"
                showIcon
                title="该节点暂不可用，不能添加到作业"
                description={
                  <div>
                    <p>提供它的插件当前异常，请联系管理员处理。</p>
                    {selected.error && (
                      <details className="tech-details">
                        <summary>技术信息（供管理员排查）</summary>
                        <pre>{selected.error}</pre>
                      </details>
                    )}
                  </div>
                }
              />
            )}

            <p className="catalog-detail__desc">{selected.description || '暂无描述。'}</p>

            <dl className="summary-list">
              <div className="summary-list__row">
                <dt>功能分类</dt>
                <dd>{selected.category}</dd>
              </div>
              <div className="summary-list__row">
                <dt>版本</dt>
                <dd className="mono">v{selected.version}</dd>
              </div>
              <div className="summary-list__row">
                <dt>提供方</dt>
                <dd>{selected.plugin ? `由插件 ${selected.plugin.name} 提供` : '系统自带'}</dd>
              </div>
              <div className="summary-list__row">
                <dt>是否影响外部</dt>
                <dd>
                  {selected.sideEffects
                    ? `会写入文件、发送通知或调用外部系统；${
                        selected.runInTestMode === true ? '测试运行也会实际执行。' : '试运行只预览。'
                      }`
                    : '不会修改外部数据。'}
                </dd>
              </div>
              <div className="summary-list__row">
                <dt>可用位置</dt>
                <dd data-testid="catalog-detail-scopes">{nodeScopePlacementLabel(nodeScopes(selected))}</dd>
              </div>
              <div className="summary-list__row">
                <dt>测试运行</dt>
                <dd data-testid="catalog-detail-test-mode">{nodeTestModeLabel(selected)}</dd>
              </div>
            </dl>

            <section className="catalog-detail__section" aria-label="输出字段">
              <h3 className="catalog-detail__section-title">输出字段</h3>
              {selected.outputs && selected.outputs.length > 0 ? (
                <div className="chip-list">
                  {selected.outputs.map((output) => (
                    <code key={output} className="code-chip">
                      {output}
                    </code>
                  ))}
                </div>
              ) : (
                <p className="hint-text">该节点未说明输出内容。</p>
              )}
            </section>

            <section className="catalog-detail__section" aria-label="配置说明">
              <h3 className="catalog-detail__section-title">配置说明（技术详情）</h3>
              <details className="json-details">
                <summary>展开 / 收起</summary>
                <CodeBlock
                  text={formatJson(selected.configSchema)}
                  language="配置说明"
                  copyable
                  maxHeight={340}
                  ariaLabel="配置说明（技术详情）"
                />
              </details>
              <details className="tech-details catalog-detail__tech">
                <summary>技术信息（供管理员核对）</summary>
                <dl className="summary-list summary-list--compact">
                  <div className="summary-list__row">
                    <dt>完整节点标识</dt>
                    <dd className="mono wrap-anywhere">{selected.code}</dd>
                  </div>
                  <div className="summary-list__row">
                    <dt>插件包与版本</dt>
                    <dd className="mono wrap-anywhere">
                      {selected.plugin ? `${selected.plugin.name}@${selected.plugin.version}` : '系统自带'}
                    </dd>
                  </div>
                </dl>
              </details>
            </section>

            <section className="catalog-detail__section" aria-label="使用说明">
              <h3 className="catalog-detail__section-title">使用说明</h3>
              <div className="markdown-card">
                <Markdown text={selected.docs} />
              </div>
            </section>
          </div>
        )}
      </Drawer>
    </div>
  )
}
