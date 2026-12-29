import { useEffect, useState } from 'react'
import { DownloadOutlined } from '@ant-design/icons'
import { Alert, App, Button, Divider, Form, Input, List, Modal, Popconfirm, Spin, Typography } from 'antd'
import { api, errorMessage } from '../api/client'
import type { AiTokenInfo, CreateAiTokenResponse } from '../api/types'
import { copyText } from '../utils/clipboard'
import { formatDateTime } from '../utils/format'

interface AiTokenFormValues {
  name: string
}

function suggestedInstanceName(origin: string): string {
  try {
    const url = new URL(origin)
    const host = url.hostname.replace(/[^A-Za-z0-9._-]/g, '-')
    const raw = url.port ? `${host}-${url.port}` : host
    const name = raw.replace(/^[^A-Za-z0-9]+/, '').slice(0, 32)
    return name || 'eps'
  } catch {
    return 'eps'
  }
}

function buildAgentSetupPrompt(origin: string, token: string): string {
  const name = suggestedInstanceName(origin)
  return [
    '请安装并使用 EPScheduler Agent Skill：',
    '',
    `1. 下载 ${origin}/api/agent/skill/download 并解压到你的 skills 目录（需要 Node.js 24+）。`,
    `2. 用解压后的 Skill CLI 添加实例 \`${name}\`：`,
    `   - 实例名：${name}`,
    `   - 服务地址：${origin}`,
    `   - Agent 访问令牌：${token}`,
    `   - 在 Skill 根目录执行：\`node scripts/eps.mjs instance add ${name} --server ${origin} --token-stdin --use\`，并通过 stdin 传入上面的令牌。`,
    '3. 执行 `node scripts/eps.mjs instance list` 确认当前实例，然后告诉我结果。',
    '',
    '如果同名实例已存在，请先告诉我，不要覆盖。不要回显令牌，也不要写入仓库、日志或作业配置。',
  ].join('\n')
}

export function AiTokensModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message } = App.useApp()
  const [form] = Form.useForm<AiTokenFormValues>()
  const [tokens, setTokens] = useState<AiTokenInfo[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [created, setCreated] = useState<CreateAiTokenResponse | null>(null)
  const [revokingId, setRevokingId] = useState<number | null>(null)

  const refresh = async (): Promise<void> => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await api.listAiTokens()
      setTokens(res.items)
    } catch (err) {
      setLoadError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    form.resetFields()
    setCreated(null)
    setFormError(null)
    setRevokingId(null)
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const close = (): void => {
    if (creating) return
    // The plaintext token is intentionally dropped once the dialog closes.
    setCreated(null)
    onClose()
  }

  const copy = async (text: string, okText: string): Promise<void> => {
    const ok = await copyText(text)
    if (ok) message.success(okText)
    else message.error('复制失败，请手动选中文本复制')
  }

  const submit = async (values: AiTokenFormValues): Promise<void> => {
    setCreating(true)
    setFormError(null)
    try {
      const res = await api.createAiToken({ name: values.name.trim() })
      setCreated(res)
      form.resetFields()
      await refresh()
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  const revoke = async (token: AiTokenInfo): Promise<void> => {
    setRevokingId(token.id)
    try {
      await api.revokeAiToken(token.id)
      setCreated((current) => (current && current.id === token.id ? null : current))
      message.success(`已撤销令牌「${token.name}」`)
      await refresh()
    } catch (err) {
      message.error(`撤销失败：${errorMessage(err)}`)
    } finally {
      setRevokingId(null)
    }
  }

  return (
    <Modal
      open={open}
      title="Agent 接入"
      onCancel={close}
      closable={!creating}
      footer={
        <div className="modal-footer">
          <Button onClick={close} disabled={creating} data-testid="ai-token-close">
            关闭
          </Button>
        </div>
      }
      mask={{ closable: false }}
      width={600}
      destroyOnHidden={false}
    >
      <div
        data-testid="agent-skill-section"
        style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }}
      >
        <div>
          <div style={{ marginBottom: 4, fontWeight: 600 }}>Agent Skill</div>
          <Typography.Text type="secondary">
            下载后解压到 Agent 的 skills 目录。需要 Node.js 24+；随后按 SKILL.md 用实例地址和令牌执行{' '}
            <Typography.Text code style={{ whiteSpace: 'nowrap' }}>eps instance add</Typography.Text>。
          </Typography.Text>
        </div>
        <Button
          icon={<DownloadOutlined />}
          href="/api/agent/skill/download"
          data-testid="agent-skill-download"
          style={{ flexShrink: 0 }}
        >
          下载 Agent Skill
        </Button>
      </div>

      <Divider style={{ margin: '16px 0' }} />

      <div style={{ marginBottom: 12, fontWeight: 600 }}>Agent 访问令牌</div>
      <Alert
        className="modal-alert"
        type="info"
        showIcon
        title="令牌让 Agent 以你的身份调用本实例的 API。"
        description="令牌只在创建时显示一次，请像密码一样保管，不要发给不可信的人。"
      />

      {created && (
        <Alert
          className="modal-alert"
          type="warning"
          showIcon
          title="令牌只显示这一次，请立即复制令牌或接入提示词。"
          description={
            <div data-testid="ai-token-created">
              <Input.TextArea
                readOnly
                value={created.token}
                aria-label="新创建的 Agent 访问令牌"
                data-testid="ai-token-secret"
                autoSize={{ minRows: 2 }}
                style={{ marginBottom: 8 }}
              />
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Button
                  size="small"
                  onClick={() => void copy(created.token, '已复制令牌')}
                  data-testid="ai-token-copy-secret"
                >
                  复制令牌
                </Button>
                <Button
                  size="small"
                  onClick={() =>
                    void copy(buildAgentSetupPrompt(window.location.origin, created.token), '已复制接入提示词')
                  }
                  data-testid="ai-token-copy-prompt"
                >
                  复制接入提示词
                </Button>
              </div>
            </div>
          }
        />
      )}

      {formError && (
        <Alert
          className="modal-alert"
          type="error"
          showIcon
          title="创建令牌失败"
          description={formError}
        />
      )}
      <Form
        form={form}
        layout="vertical"
        onFinish={(values) => void submit(values)}
        data-testid="ai-token-form"
        autoComplete="off"
      >
        <Form.Item
          name="name"
          label="令牌名称"
          rules={[
            { required: true, whitespace: true, message: '请输入令牌名称' },
            { max: 100, message: '名称最多 100 个字符' },
          ]}
        >
          <Input placeholder="例如：我的 Agent" maxLength={100} data-testid="ai-token-name" aria-label="令牌名称" />
        </Form.Item>
        <Button
          type="primary"
          htmlType="submit"
          loading={creating}
          disabled={creating}
          data-testid="ai-token-create"
        >
          {creating ? '创建中…' : '创建令牌'}
        </Button>
      </Form>

      <div style={{ marginTop: 20 }}>
        <div style={{ marginBottom: 8, fontWeight: 600 }}>已创建的令牌</div>
        {loadError ? (
          <Alert type="error" showIcon title="读取 Agent 访问令牌失败" description={loadError} />
        ) : tokens === null || loading ? (
          <Spin />
        ) : tokens.length === 0 ? (
          <Typography.Text type="secondary" data-testid="ai-token-empty">
            还没有 Agent 访问令牌。
          </Typography.Text>
        ) : (
          <List
            size="small"
            dataSource={tokens}
            renderItem={(token) => (
              <List.Item key={token.id} actions={[
                  <Popconfirm
                    key="revoke"
                    title="撤销这个令牌？"
                    description="使用它的 Agent 将立即失去访问权限，无法恢复。"
                    okText="撤销"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => revoke(token)}
                  >
                    <Button
                      type="link"
                      danger
                      size="small"
                      loading={revokingId === token.id}
                      data-testid="ai-token-revoke"
                    >
                      撤销
                    </Button>
                  </Popconfirm>,
                ]}
              >
                <List.Item.Meta
                  title={<span data-testid="ai-token-row">{token.name}</span>}
                  description={`创建于 ${formatDateTime(token.createdAt)}`}
                />
              </List.Item>
            )}
          />
        )}
      </div>
    </Modal>
  )
}
