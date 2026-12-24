import { useMemo, useState } from 'react'
import { Input } from 'antd'
import { SearchOutlined } from '@ant-design/icons'
import type { VariableGroup } from '../utils/variables'
import { VARIABLE_TYPE_LABEL } from '../utils/jobVariables'

export interface VariablePickerProps {
  groups: VariableGroup[]
  onPick: (ref: string) => void
}

/** Searchable list of upstream node outputs, job params and built-ins. */
export function VariablePicker({ groups, onPick }: VariablePickerProps) {
  const [query, setQuery] = useState('')
  const hasUpstream = groups.some((group) => group.id.startsWith('node:'))
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return groups
    return groups
      .map((group) => {
        const groupMatches = group.label.toLowerCase().includes(needle)
        return {
          ...group,
          options: groupMatches
            ? group.options
            : group.options.filter(
                (option) =>
                  option.label.toLowerCase().includes(needle) || option.ref.toLowerCase().includes(needle),
              ),
        }
      })
      .filter((group) => group.options.length > 0)
  }, [groups, query])

  return (
    <div className="variable-picker" data-testid="variable-picker">
      <Input
        size="small"
        allowClear
        prefix={<SearchOutlined aria-hidden />}
        placeholder="搜索上游节点、字段或内置变量"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        aria-label="搜索变量"
        data-testid="variable-picker-search"
      />
      <p className="variable-picker__hint">
        {hasUpstream
          ? '点击即可插入到光标处；只列出当前节点的上游祖先。'
          : '当前节点没有上游节点；可使用作业参数或内置变量。'}
      </p>
      <div className="variable-picker__list">
        {filtered.map((group) => (
          <div key={group.id} className="variable-picker__group" data-testid={`variable-group-${group.id}`}>
            <div className="variable-picker__group-title">
              <span>{group.label}</span>
              {group.tag && <span className="variable-picker__group-tag">{group.tag}</span>}
            </div>
            {group.options.map((option) => (
              <button
                key={option.ref}
                type="button"
                className="variable-picker__item"
                onClick={() => onPick(option.ref)}
                data-testid={`variable-option-${option.ref}`}
              >
                <span className="variable-picker__option-main">
                  <span className="variable-picker__option-head">
                    <span className="variable-picker__label">{option.label}</span>
                    <span className="variable-picker__tags">
                      {option.type && (
                        <span className="variable-picker__tag">{VARIABLE_TYPE_LABEL[option.type]}</span>
                      )}
                      {option.required && <span className="variable-picker__tag variable-picker__tag--required">必填</span>}
                      {option.secret && (
                        <span className="variable-picker__tag variable-picker__tag--secret">密钥引用</span>
                      )}
                    </span>
                  </span>
                  {option.description && <span className="variable-picker__desc">{option.description}</span>}
                  {option.hint && <span className="variable-picker__meta">{option.hint}</span>}
                </span>
                <code className="variable-picker__ref">{`\${${option.ref}}`}</code>
              </button>
            ))}
          </div>
        ))}
        {filtered.length === 0 && <div className="variable-picker__empty">没有匹配的变量</div>}
      </div>
    </div>
  )
}
