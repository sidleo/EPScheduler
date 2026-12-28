import { useCallback, useEffect, useMemo, useState } from 'react'
import { App, Button, Select } from 'antd'
import { api, errorMessage } from '../../api/client'
import type { JobAssignableUser, JobAuthorization, JobDetail } from '../../api/types'
import { useAuth } from '../../auth/AuthContext'
import { ROLE_LABEL } from '../../utils/format'

export interface JobAccessSectionProps {
  job: JobDetail
  onUpdated: (job: JobDetail) => void
  /** Whether the draft has unsaved edits (used to warn before a transfer drops visibility). */
  draftDirty?: boolean
  /** Reports unsaved access-permission edits to the page so navigation guards cover them. */
  onDirtyChange?: (dirty: boolean) => void
}

function sortedIds(ids: readonly number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b)
}

/**
 * 作业访问权限：查看限负责人、被授权人和管理员；编辑与运行仍受全局角色约束。
 * 负责人本人与管理员可以转让负责人、增删授权成员。
 */
export function JobAccessSection({ job, onUpdated, draftDirty = false, onDirtyChange }: JobAccessSectionProps) {
  const auth = useAuth()
  const { message, modal } = App.useApp()
  const isAdmin = auth.user?.role === 'admin'
  const canManage = isAdmin || (job.owner !== '' && job.owner === auth.user?.username)
  const [users, setUsers] = useState<JobAssignableUser[]>([])
  const [usersLoading, setUsersLoading] = useState(false)
  const [usersError, setUsersError] = useState<unknown>(null)
  const [usersReload, setUsersReload] = useState(0)
  const [ownerId, setOwnerId] = useState<number | ''>(job.ownerUserId ?? '')
  const [authorizedIds, setAuthorizedIds] = useState<number[]>(() =>
    sortedIds(job.authorizations.map((entry) => entry.userId)),
  )
  const [saving, setSaving] = useState(false)

  const serverAuthIds = useMemo(
    () => sortedIds(job.authorizations.map((entry) => entry.userId)),
    [job.authorizations],
  )
  const serverAuthKey = serverAuthIds.join(',')

  // Sync from the server only when the job or the actual owner/grant content changes. Unrelated
  // JobDetail refreshes (saving the draft, rolling back a revision) keep the same content and must
  // not wipe an unsaved access-permission selection.
  useEffect(() => {
    setOwnerId(job.ownerUserId ?? '')
    setAuthorizedIds(serverAuthIds)
  }, [job.code, job.ownerUserId, serverAuthKey])

  useEffect(() => {
    if (!canManage) return undefined
    const controller = new AbortController()
    setUsersLoading(true)
    setUsersError(null)
    api
      .listAssignableUsers(controller.signal)
      .then((res) => setUsers(res.items))
      .catch((err) => {
        if ((err as { name?: string })?.name !== 'AbortError') setUsersError(err)
      })
      .finally(() => {
        if (!controller.signal.aborted) setUsersLoading(false)
      })
    return () => controller.abort()
  }, [canManage, usersReload])

  const ownerOptions = useMemo(() => {
    const options = users.map((user) => ({
      value: user.id,
      label: `${user.displayName}（${user.username} · ${ROLE_LABEL[user.role]}）`,
    }))
    if (
      job.ownerUserId !== null &&
      !options.some((option) => option.value === job.ownerUserId)
    ) {
      options.push({
        value: job.ownerUserId,
        label: `${job.owner || `用户 ${job.ownerUserId}`}（当前负责人）`,
      })
    }
    return options
  }, [users, job.owner, job.ownerUserId])

  const authorizationOptions = useMemo(() => {
    const options = users
      .filter((user) => user.id !== ownerId)
      .map((user) => ({
        value: user.id,
        label: `${user.displayName}（${user.username} · ${ROLE_LABEL[user.role]}）`,
      }))
    for (const entry of job.authorizations) {
      if (entry.userId === ownerId || options.some((option) => option.value === entry.userId)) continue
      options.push({
        value: entry.userId,
        label: `${entry.displayName || entry.username}（${entry.username} · ${ROLE_LABEL[entry.role]}${entry.active ? '' : ' · 已停用'}）`,
      })
    }
    return options
  }, [users, job.authorizations, ownerId])

  const initialOwnerId = job.ownerUserId ?? ''
  const dirty =
    ownerId !== initialOwnerId ||
    JSON.stringify(sortedIds(authorizedIds)) !== JSON.stringify(serverAuthIds)

  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  const handleOwnerChange = useCallback(
    (value: number) => {
      setOwnerId(value)
      setAuthorizedIds((prev) => prev.filter((id) => id !== value))
    },
    [],
  )

  // Whether this save would remove the current non-admin owner's own access.
  const willLoseAccess = useMemo(() => {
    if (isAdmin || !auth.user) return false
    const target = users.find((user) => user.id === ownerId)
    const nextOwnerUsername = target?.username ?? (ownerId === job.ownerUserId ? job.owner : '')
    if (nextOwnerUsername === auth.user.username) return false
    const nextAuth = sortedIds(authorizedIds).filter((id) => id !== ownerId)
    return !nextAuth.some((id) => {
      const option = users.find((user) => user.id === id)
      const existing = job.authorizations.find((entry) => entry.userId === id)
      return (option?.username ?? existing?.username) === auth.user!.username
    })
  }, [auth.user, authorizedIds, isAdmin, job.authorizations, job.owner, job.ownerUserId, ownerId, users])

  const performSave = useCallback(async () => {
    if (!canManage || ownerId === '' || saving) return
    setSaving(true)
    try {
      const nextAuth = sortedIds(authorizedIds).filter((id) => id !== ownerId)
      const body: { ownerUserId?: number; authorizedUserIds?: number[] } = {}
      if (ownerId !== initialOwnerId) body.ownerUserId = ownerId
      if (JSON.stringify(nextAuth) !== JSON.stringify(serverAuthIds)) body.authorizedUserIds = nextAuth
      if (Object.keys(body).length === 0) return
      const updated = await api.updateJobAccess(job.code, body)
      onUpdated(updated)
      message.success('访问权限已保存')
    } catch (err) {
      message.error(`保存访问权限失败：${errorMessage(err)}`)
    } finally {
      setSaving(false)
    }
  }, [
    authorizedIds,
    canManage,
    initialOwnerId,
    job.code,
    message,
    onUpdated,
    ownerId,
    saving,
    serverAuthIds,
  ])

  const handleSave = useCallback(() => {
    if (!canManage || ownerId === '' || saving) return
    if (!willLoseAccess) {
      void performSave()
      return
    }
    modal.confirm({
      title: '确认转让负责人？',
      content: draftDirty
        ? '转让后你将不再拥有这个作业的访问权限，当前未保存的草稿修改也会丢失。建议先保存草稿并确认是否需要将自己加入授权成员。'
        : '转让后你将不再拥有这个作业的访问权限。如果仍需查看，请先将你自己加入授权成员。',
      okText: '确认转让',
      cancelText: '取消',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: () => performSave(),
    })
  }, [canManage, draftDirty, modal, ownerId, performSave, saving, willLoseAccess])

  const ownerLabel =
    job.ownerUserId === null
      ? '未指定负责人（仅管理员可操作）'
      : job.owner || `用户 ${job.ownerUserId}`

  const describeAuthorization = (entry: JobAuthorization): string =>
    `${entry.displayName || entry.username}（${entry.username} · ${ROLE_LABEL[entry.role]}${entry.active ? '' : ' · 已停用'}）`

  return (
    <section className="settings-section" aria-label="访问权限" data-testid="job-access-section">
      <h2 className="settings-section__title">访问权限</h2>
      <p className="inline-note" role="note">
        仅负责人、被授权人和管理员可以查看此作业；编辑与运行还需要满足角色的权限要求。定时调度和外部触发不受影响。
      </p>
      {!canManage && (
        <>
          <div className="form-field">
            <span className="form-field__label">负责人</span>
            <div data-testid="job-access-owner-readonly">{ownerLabel}</div>
          </div>
          <div className="form-field">
            <span className="form-field__label">授权成员</span>
            <div data-testid="job-access-users-readonly">
              {job.authorizations.length > 0
                ? job.authorizations.map((entry) => describeAuthorization(entry)).join('、')
                : '暂无授权成员'}
            </div>
          </div>
        </>
      )}
      {canManage && (
        <>
          <div className="form-field">
            <label className="form-field__label" htmlFor="job-access-owner">
              负责人
            </label>
            <Select<number>
              id="job-access-owner"
              value={ownerId === '' ? undefined : ownerId}
              options={ownerOptions}
              loading={usersLoading}
              onChange={handleOwnerChange}
              placeholder="请选择负责人"
              aria-label="负责人"
              className="full-width"
              data-testid="job-access-owner"
              disabled={saving}
            />
            {usersError !== null && (
              <p className="field-error" role="alert">
                加载用户列表失败：{errorMessage(usersError)}{' '}
                <Button type="link" size="small" onClick={() => setUsersReload((value) => value + 1)}>
                  重试
                </Button>
              </p>
            )}
            {ownerId === '' && (
              <p className="field-error" role="alert">
                请先选择负责人。
              </p>
            )}
            {ownerId !== '' && ownerId !== job.ownerUserId && !isAdmin && (
              <p className="inline-note" aria-live="polite">
                转让负责人后，你将不再拥有这个作业的管理权限；如果未把自己加入授权成员，也将无法继续查看此作业。
              </p>
            )}
          </div>
          <div className="form-field">
            <label className="form-field__label" htmlFor="job-access-users">
              授权成员
            </label>
            <Select<number[]>
              id="job-access-users"
              mode="multiple"
              value={authorizedIds}
              options={authorizationOptions}
              loading={usersLoading}
              onChange={(value) => setAuthorizedIds(sortedIds(value))}
              placeholder="选择被授权的成员（可多选）"
              aria-label="授权成员"
              className="full-width"
              data-testid="job-access-users"
              disabled={saving}
              allowClear
            />
            <p className="inline-note">被授权人可以查看此作业；能否编辑、运行仍取决于其角色权限。访问权限仅负责人或管理员可管理。</p>
          </div>
          <div className="job-access-actions">
            <Button
              type="primary"
              onClick={handleSave}
              loading={saving}
              disabled={!dirty || ownerId === ''}
              data-testid="job-access-save"
            >
              保存访问权限
            </Button>
          </div>
        </>
      )}
    </section>
  )
}
