import type { PluginCandidate } from '../api/types'
import { satisfiesRange, SUPPORTED_PLUGIN_API_VERSION } from './semver'
import { pluginErrorDetailsSuffix } from './plugins'

export interface PluginErrorInfo {
  /** 面向用户的主标题（人话） */
  title: string
  /** 发生了什么、有什么影响 */
  description: string
  /** 接下来可以怎么做 */
  suggestion: string
  /** 出错的大致阶段（用用户语言表述） */
  stage:
    | '读取来源'
    | '检查插件文件'
    | '核对文件校验值'
    | '检查是否兼容'
    | '核对安装内容'
    | '启用插件'
    | '安装插件'
  code: string
}

interface ErrLike {
  code?: string
  message?: string
  status?: number
}

const RULES: Array<{
  codes: string[]
  title: string
  description: string
  suggestion: string
  stage: PluginErrorInfo['stage']
}> = [
  {
    codes: ['plugin.unsupported_url', 'plugin.invalid_url'],
    title: '不支持这个地址',
    description: '目前只能从 GitHub 仓库地址或本地安装包安装插件。',
    suggestion: '请填写形如 https://github.com/owner/repo 的仓库地址，或改用「本地文件」方式。',
    stage: '读取来源',
  },
  {
    codes: ['plugin.unreachable', 'plugin.repo_unreachable', 'plugin.repository_unreachable'],
    title: '暂时无法访问这个仓库',
    description: '系统现在连不上该仓库，或仓库地址不正确。',
    suggestion: '请确认仓库地址无误，并检查网络后重试；如果一直失败，请联系管理员。',
    stage: '读取来源',
  },
  {
    codes: ['plugin.private_repository'],
    title: '没有权限读取这个私有仓库',
    description: '这个仓库是私有的，系统当前没有读取它的权限。',
    suggestion: '请联系管理员确认访问权限；界面不会索取或保存你的 GitHub 密码或令牌。',
    stage: '读取来源',
  },
  {
    codes: ['plugin.no_release', 'plugin.release_not_found'],
    title: '没有找到可安装的版本',
    description: '这个仓库还没有发布可安装的插件，或者指定的版本不存在。',
    suggestion: '请确认仓库地址和版本号是否正确，或让插件提供者先发布一个可安装的版本。',
    stage: '读取来源',
  },
  {
    codes: ['plugin.invalid_index', 'plugin.index_invalid'],
    title: '插件清单无法识别',
    description: '安装包里的插件清单格式不正确，可能已损坏或不符合要求。',
    suggestion: '请联系插件提供者按规范重新打包并发布。',
    stage: '检查插件文件',
  },
  {
    codes: ['plugin.digest_mismatch'],
    title: '插件文件校验没有通过',
    description: '下载或读取到的插件文件与登记的校验值不一致，安装已取消。',
    suggestion: '文件可能在发布后被改动或已损坏，请联系插件提供者重新发布；不要忽略这个提示。',
    stage: '核对文件校验值',
  },
  {
    codes: ['plugin.release_mismatch'],
    title: '安装内容在确认后发生了变化',
    description: '你确认的版本与现在读取到的内容不一致，为避免装错，安装已取消。',
    suggestion: '请返回上一步重新查找可用插件，核对来源与版本后再确认安装。',
    stage: '检查插件文件',
  },
  {
    codes: ['plugin.upload_expired'],
    title: '安装包已过期，请重新选择',
    description: '上次读取的安装包暂存已过期（超过 1 小时）或已被清理。',
    suggestion: '请重新选择本地安装包并读取。',
    stage: '读取来源',
  },
  {
    codes: ['plugin.unsupported_archive'],
    title: '不支持这种文件格式',
    description: '本地安装包只支持 .zip、.tgz 或 .tar.gz 格式。',
    suggestion: '请确认文件是离线插件包，并更换为受支持的格式。',
    stage: '读取来源',
  },
  {
    codes: ['plugin.upload_too_large'],
    title: '安装包太大',
    description: '本地安装包不能超过 64 MB。',
    suggestion: '请换一个更小的安装包，或联系插件提供者精简内容。',
    stage: '读取来源',
  },
  {
    codes: ['plugin.incompatible', 'plugin.engine_incompatible', 'plugin.api_incompatible'],
    title: '这个插件与当前平台不兼容',
    description: '插件要求的平台版本或接口版本与当前系统不匹配，无法安装。',
    suggestion: '请换一个兼容的插件版本，或联系管理员升级/回滚平台后再安装。',
    stage: '检查是否兼容',
  },
  {
    codes: ['plugin.invalid_package', 'plugin.package_invalid'],
    title: '插件文件无法使用',
    description: '插件包的内容不完整或格式不正确。',
    suggestion: '请联系插件提供者重新打包；如果你是从本地文件安装，请确认拿到的是完整的离线安装包。',
    stage: '检查插件文件',
  },
  {
    codes: ['plugin.already_installed'],
    title: '这个版本已经安装过了',
    description: '系统里已经有相同版本的插件，不会重复覆盖。',
    suggestion: '如需重新安装，请先卸载现有版本，或安装一个新的版本。',
    stage: '安装插件',
  },
  {
    codes: ['plugin.duplicate_node'],
    title: '新增功能与已有插件重名',
    description: '插件要提供的一个节点与当前已启用的插件重名。',
    suggestion: '请先停用或卸载提供同名节点的插件，然后再安装。',
    stage: '启用插件',
  },
  {
    codes: ['plugin.activation_failed'],
    title: '插件启用失败',
    description: '插件文件已通过检查，但启动时出错，暂时无法使用。',
    suggestion: '请确认插件版本是否适用于当前平台；也可以换一个版本或联系插件提供者。',
    stage: '启用插件',
  },
  {
    codes: ['plugin.active_runs'],
    title: '插件正在被运行中的任务使用',
    description: '还有正在运行或排队中的任务在使用这个插件，当前操作已取消。',
    suggestion: '请等这些任务结束后，或先停止它们，再重试。',
    stage: '安装插件',
  },
  {
    codes: ['plugin.referenced_by_revision'],
    title: '还有已发布的作业在使用这个插件',
    description: '已有正式发布的作业用到了这个插件，因此暂时不能卸载。',
    suggestion: '请先重新发布或停用相关作业，再回来卸载。',
    stage: '安装插件',
  },
]

export function describePluginError(err: unknown): PluginErrorInfo {
  const e = (err ?? {}) as ErrLike
  const code = String(e.code ?? '').toLowerCase()
  const message = String(e.message ?? '')
  // 依赖/标识冲突类错误：保留后端 message 并拼接 details（missing / dependents / id）
  const suffix = pluginErrorDetailsSuffix(e)
  if (code === 'plugin.dependency_unavailable' || code === 'plugin.required_by' || code === 'plugin.extension_id_conflict') {
    const rawMessage = message || '插件操作没有成功。'
    if (code === 'plugin.dependency_unavailable') {
      return {
        title: '缺少依赖插件',
        description: `${rawMessage}${suffix}`,
        suggestion: '请先启用或安装它所依赖的插件后再试。',
        stage: '启用插件',
        code,
      }
    }
    if (code === 'plugin.required_by') {
      return {
        title: '仍被其他插件依赖',
        description: `${rawMessage}${suffix}`,
        suggestion: '请先停用依赖它的插件后再停用这个插件（不会自动级联停用）。',
        stage: '启用插件',
        code,
      }
    }
    return {
      title: '插件标识冲突',
      description: `${rawMessage}${suffix}`,
      suggestion: '请先停用或卸载使用相同插件标识的插件后再试（例如替换内置插件时需先停用内置插件）。',
      stage: '安装插件',
      code,
    }
  }
  const matched = RULES.find(
    (rule) => rule.codes.includes(code) || rule.codes.some((c) => code.includes(c)),
  )
  if (matched) {
    return {
      title: matched.title,
      description: matched.description,
      suggestion: matched.suggestion,
      stage: matched.stage,
      code: code || 'unknown',
    }
  }
  // 没有结构化 code 时，按消息关键词兜底分类，避免吞掉原因
  const lower = `${code} ${message}`.toLowerCase()
  if (lower.includes('github') && lower.includes('url')) return { ...RULES[0], code: code || 'unsupported_url' }
  if (lower.includes('private')) return { ...RULES[2], code: code || 'private_repository' }
  if (lower.includes('no_release') || lower.includes('no release')) return { ...RULES[3], code: code || 'no_release' }
  if (lower.includes('index')) return { ...RULES[4], code: code || 'invalid_index' }
  if (lower.includes('digest') || lower.includes('sha256')) return { ...RULES[5], code: code || 'digest_mismatch' }
  if (lower.includes('upload_expired') || lower.includes('expired')) return { ...RULES[7], code: code || 'upload_expired' }
  if (lower.includes('unsupported_archive')) return { ...RULES[8], code: code || 'unsupported_archive' }
  if (lower.includes('too_large')) return { ...RULES[9], code: code || 'upload_too_large' }
  if (lower.includes('incompat') || lower.includes('engine') || lower.includes('apiversion')) {
    return { ...RULES[10], code: code || 'incompatible' }
  }
  if (lower.includes('already_installed')) return { ...RULES[12], code: code || 'already_installed' }
  if (lower.includes('activat')) return { ...RULES[14], code: code || 'activation_failed' }
  return {
    title: '安装插件失败',
    description: message || '安装过程中出现了未预计的问题。',
    suggestion:
      e.status === 0
        ? '请确认网络正常后重试。'
        : '请稍后重试；如果一直失败，请把「技术信息」发给管理员或插件提供者。',
    stage: '安装插件',
    code: code || 'unknown',
  }
}

export interface CompatibilityConclusion {
  engineOk: boolean
  apiOk: boolean
  compatible: boolean
  reasons: string[]
}

export function evaluateCompatibility(
  candidate: Pick<PluginCandidate, 'engines' | 'apiVersion'>,
  engineVersion: string | null,
): CompatibilityConclusion {
  const reasons: string[] = []
  let engineOk = false
  if (!engineVersion) {
    reasons.push('暂时无法确认当前平台版本，不能判断是否兼容')
  } else if (!candidate.engines?.epscheduler) {
    engineOk = false
    reasons.push('插件没有说明适用的平台版本')
  } else if (satisfiesRange(engineVersion, candidate.engines.epscheduler)) {
    engineOk = true
  } else {
    reasons.push(
      `当前平台版本 ${engineVersion} 不在插件支持的版本范围（${candidate.engines.epscheduler}）内`,
    )
  }
  const apiOk = candidate.apiVersion === SUPPORTED_PLUGIN_API_VERSION
  if (!apiOk) {
    reasons.push(
      `插件需要的接口版本（${String(candidate.apiVersion)}）与当前平台支持的接口版本（${SUPPORTED_PLUGIN_API_VERSION}）不一致`,
    )
  }
  return { engineOk, apiOk, compatible: engineOk && apiOk, reasons }
}
