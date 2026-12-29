import { useEffect, useState } from 'react'
import { Alert, App, Button, Form, Input, Modal } from 'antd'
import { api, errorMessage, isApiError } from '../api/client'

interface ChangePasswordValues {
  currentPassword: string
  newPassword: string
  confirmPassword: string
}

export function ChangePasswordModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message } = App.useApp()
  const [form] = Form.useForm<ChangePasswordValues>()
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    form.resetFields()
    setFormError(null)
    setSubmitting(false)
  }, [open, form])

  const close = (): void => {
    if (submitting) return
    form.resetFields()
    onClose()
  }

  const submit = async (values: ChangePasswordValues): Promise<void> => {
    setSubmitting(true)
    setFormError(null)
    try {
      await api.changePassword({
        currentPassword: values.currentPassword,
        newPassword: values.newPassword,
      })
      message.success('密码已修改')
      form.resetFields()
      onClose()
    } catch (err) {
      if (isApiError(err) && err.code === 'invalid_current_password') {
        form.setFields([{ name: 'currentPassword', errors: ['原密码不正确，请重新输入'] }])
      } else {
        setFormError(errorMessage(err))
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      title="修改密码"
      onCancel={close}
      footer={
        <div className="modal-footer">
          <Button onClick={close} disabled={submitting}>
            取消
          </Button>
          <Button
            type="primary"
            loading={submitting}
            disabled={submitting}
            onClick={() => form.submit()}
            data-testid="change-password-submit"
          >
            {submitting ? '提交中…' : '确认修改'}
          </Button>
        </div>
      }
      mask={{ closable: false }}
      width={520}
      destroyOnHidden={false}
    >
      {formError && (
        <Alert
          className="modal-alert"
          type="error"
          showIcon
          title="修改密码失败"
          description={formError}
        />
      )}
      <Alert
        className="modal-alert"
        type="info"
        showIcon
        title="修改后当前登录保持有效，其他设备上的登录会失效。"
        description="新密码至少 6 位，不限制字符组成。修改密码不会撤销已创建的 Agent 访问令牌。"
      />
      <Form
        form={form}
        layout="vertical"
        onFinish={(values) => void submit(values)}
        data-testid="change-password-form"
        autoComplete="off"
      >
        <Form.Item
          name="currentPassword"
          label="原密码"
          rules={[{ required: true, message: '请输入原密码' }]}
        >
          <Input.Password
            autoComplete="current-password"
            placeholder="请输入原密码"
            data-testid="change-password-current"
            aria-label="原密码"
          />
        </Form.Item>
        <Form.Item
          name="newPassword"
          label="新密码"
          rules={[
            { required: true, message: '请输入新密码' },
            { min: 6, message: '密码长度至少 6 位' },
          ]}
        >
          <Input.Password
            autoComplete="new-password"
            placeholder="至少 6 位"
            data-testid="change-password-new"
            aria-label="新密码"
          />
        </Form.Item>
        <Form.Item
          name="confirmPassword"
          label="确认新密码"
          dependencies={['newPassword']}
          rules={[
            { required: true, message: '请再次输入新密码' },
            ({ getFieldValue }) => ({
              validator(_rule, value) {
                if (!value || getFieldValue('newPassword') === value) return Promise.resolve()
                return Promise.reject(new Error('两次输入的新密码不一致'))
              },
            }),
          ]}
        >
          <Input.Password
            autoComplete="new-password"
            placeholder="再次输入新密码"
            data-testid="change-password-confirm"
            aria-label="确认新密码"
          />
        </Form.Item>
      </Form>
    </Modal>
  )
}
