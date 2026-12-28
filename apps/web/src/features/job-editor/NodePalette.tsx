import { useMemo, useState } from 'react'
import { Button, Input } from 'antd'
import { ApartmentOutlined, SearchOutlined } from '@ant-design/icons'
import type { NodeTypeInfo } from '../../api/types'
import { EmptyState, ErrorState, LoadingBlock } from '../../components/StateBlocks'
import { errorMessage } from '../../api/client'
import { filterNodeTypesByScope } from '../../utils/nodeScopes'

export interface NodePaletteProps {
  nodeTypes: NodeTypeInfo[]
  loading: boolean
  error: unknown
  onRetry: () => void
  onAdd: (type: NodeTypeInfo) => void
}

/** 节点面板：按 category 分组、可搜索、支持 HTML5 拖拽与点击添加；不可用节点置灰并展示原因。 */
export function NodePalette({ nodeTypes, loading, error, onRetry, onAdd }: NodePaletteProps) {
  const [keyword, setKeyword] = useState('')

  const groups = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    const scoped = filterNodeTypesByScope(nodeTypes, 'flow')
    const filtered = scoped.filter((type) => {
      if (!kw) return true
      return (
        type.displayName.toLowerCase().includes(kw) ||
        type.code.toLowerCase().includes(kw) ||
        type.category.toLowerCase().includes(kw) ||
        type.description.toLowerCase().includes(kw)
      )
    })
    const map = new Map<string, NodeTypeInfo[]>()
    for (const type of filtered) {
      const cat = type.category || '未分类'
      const list = map.get(cat) ?? []
      list.push(type)
      map.set(cat, list)
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b, 'zh-Hans-CN'))
  }, [nodeTypes, keyword])

  const busy = loading && nodeTypes.length === 0

  return (
    <div className="node-palette">
      <div className="node-palette__top">
        <Input
          allowClear
          prefix={<SearchOutlined aria-hidden />}
          placeholder="搜索节点名称、用途或分类"
          aria-label="搜索可添加的节点"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          data-testid="palette-search"
        />
        <p className="node-palette__hint">拖入画布或点击「添加」；不可用节点无法添加。</p>
      </div>
      <div className="node-palette__scroll">
        {busy ? (
          <LoadingBlock label="正在加载可用节点…" rows={5} />
        ) : error && nodeTypes.length === 0 ? (
          <ErrorState compact title="加载可用节点失败" error={error} onRetry={onRetry} />
        ) : groups.length === 0 ? (
          <EmptyState
            compact
            icon={<ApartmentOutlined />}
            title={keyword.trim() ? '没有匹配的节点' : '还没有可用的节点'}
            description={
              keyword.trim()
                ? '换一个关键词试试。'
                : '可以到「插件」安装提供节点的插件，或联系管理员。'
            }
            action={
              keyword.trim() ? (
                <Button size="small" onClick={() => setKeyword('')}>
                  清除搜索
                </Button>
              ) : undefined
            }
          />
        ) : (
          groups.map(([category, list]) => (
            <section key={category} className="palette-group" aria-label={`${category} 分类节点`}>
              <h2 className="palette-group__title">
                <span>{category}</span>
                <span className="palette-group__count">{list.length}</span>
              </h2>
              <ul className="palette-group__list">
                {list.map((type) => (
                  <li key={type.code}>
                    <div
                      className={`palette-item${type.available ? '' : ' is-unavailable'}`}
                      draggable={type.available}
                      onDragStart={(event) => {
                        if (!type.available) {
                          event.preventDefault()
                          return
                        }
                        event.dataTransfer.setData('application/eps-node-type', type.code)
                        event.dataTransfer.setData('text/plain', type.code)
                        event.dataTransfer.effectAllowed = 'copy'
                      }}
                      title={type.description || type.displayName}
                      data-testid={`palette-row-${type.code}`}
                    >
                      <div className="palette-item__main">
                        <div className="palette-item__title-row">
                          <span className="palette-item__name">{type.displayName}</span>
                          {type.sideEffects && (
                            <span className="palette-item__flag palette-item__flag--warn" title="正式运行会修改外部数据或触发外部操作">
                              会影响外部
                            </span>
                          )}
                          {!type.available && (
                            <span className="palette-item__flag palette-item__flag--danger">暂不可用</span>
                          )}
                        </div>
                        <div className="mono palette-item__code" title={type.code}>
                          {type.code}
                        </div>
                        {!type.available && (
                          <div className="palette-item__error">{type.error || '提供这个节点的插件当前异常'}</div>
                        )}
                      </div>
                      <Button
                        size="small"
                        className="palette-item__add"
                        disabled={!type.available}
                        onClick={() => onAdd(type)}
                        data-testid={`palette-item-${type.code}`}
                      >
                        添加<span className="sr-only">节点 {type.displayName}</span>
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
        {error !== null && error !== undefined && nodeTypes.length > 0 && (
          <div className="inline-error" role="alert">
            <span>刷新可用节点失败，请稍后重试。</span>
            <Button size="small" onClick={onRetry}>
              重试
            </Button>
            <details className="tech-details">
              <summary>技术信息（供管理员排查）</summary>
              <pre>{errorMessage(error)}</pre>
            </details>
          </div>
        )}
      </div>
    </div>
  )
}
