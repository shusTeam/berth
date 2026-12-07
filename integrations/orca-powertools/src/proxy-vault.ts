import type { OrcaWorkerApi } from 'orca/worker'
import type { PowertoolsSettings } from './protocol.ts'
import { hasProxyCredentials, normalizeProxyUrl, redactProxyUrl } from './proxy.ts'

export const PROXY_AUTH_SECRET_KEY = 'customProxyAuthUrl'
export const PROXY_AUTH_STORAGE_FALLBACK = 'customProxyAuthFallbackV1'
export const PROXY_SECRET_REVOKED_KEY = 'proxySecretRevokedV1'

function reconcileSecretWithConfiguredUrl(
  configuredRedacted: string,
  secretRaw: string
): { effective: string; shouldPurgeSecret: boolean } {
  if (!configuredRedacted) {
    return { effective: '', shouldPurgeSecret: Boolean(secretRaw) }
  }
  if (secretRaw && redactProxyUrl(secretRaw) === configuredRedacted) {
    return { effective: secretRaw, shouldPurgeSecret: false }
  }
  return { effective: configuredRedacted, shouldPurgeSecret: Boolean(secretRaw) }
}

export function createProxySecretVault(orca: OrcaWorkerApi) {
  let effectiveCustomProxyUrl = ''
  let proxySecurityErrorUrl: string | undefined
  let scrubError: string | undefined
  let deleteError: string | undefined
  let tombstoneError: string | undefined
  let readError: string | undefined
  let legacyCleanupError: string | undefined
  let secretInvalidated = false
  let legacyPurgeFailed = false

  function getSecurityError(): string | undefined {
    return scrubError || tombstoneError || deleteError || readError || legacyCleanupError || undefined
  }

  async function tryPurgeLegacyFallback(): Promise<boolean> {
    try {
      await orca.storage.delete(PROXY_AUTH_STORAGE_FALLBACK)
      legacyPurgeFailed = false
      legacyCleanupError = undefined
      return true
    } catch (err) {
      legacyPurgeFailed = true
      legacyCleanupError = `清理旧版代理明文缓存失败: ${err instanceof Error ? err.message : String(err)}`
      orca.log(legacyCleanupError)
      return false
    }
  }

  async function checkRevocationTombstone(): Promise<'revoked' | 'clear' | 'error'> {
    try {
      const revoked = await orca.storage.get(PROXY_SECRET_REVOKED_KEY)
      tombstoneError = undefined
      return revoked === true ? 'revoked' : 'clear'
    } catch (err) {
      secretInvalidated = true
      tombstoneError = `读取代理密钥吊销标记失败，已拒绝加载凭据: ${err instanceof Error ? err.message : String(err)}`
      orca.log(tombstoneError)
      return 'error'
    }
  }

  async function tryDeleteSecretKey(required = false): Promise<boolean> {
    secretInvalidated = true
    effectiveCustomProxyUrl = redactProxyUrl(effectiveCustomProxyUrl)
    let secretFailed: string | undefined
    try {
      await orca.secrets.delete(PROXY_AUTH_SECRET_KEY)
      readError = undefined
    } catch (err) {
      secretFailed = `清理过期或已撤销的代理密钥失败: ${err instanceof Error ? err.message : String(err)}`
      deleteError = secretFailed
      orca.log(secretFailed)
      await orca.secrets.set(PROXY_AUTH_SECRET_KEY, '').catch(() => undefined)
    }
    const legacyOk = await tryPurgeLegacyFallback()
    if (!secretFailed && legacyOk) {
      deleteError = undefined
      try {
        await orca.storage.delete(PROXY_SECRET_REVOKED_KEY)
        tombstoneError = undefined
        secretInvalidated = false
      } catch (err) {
        secretInvalidated = true
        tombstoneError = `清理代理密钥吊销标记失败: ${err instanceof Error ? err.message : String(err)}`
        orca.log(tombstoneError)
      }
    } else {
      secretInvalidated = true
      if (secretFailed) deleteError = secretFailed
      await orca.storage.set(PROXY_SECRET_REVOKED_KEY, true).catch(() => undefined)
    }
    if (required && (secretFailed || !legacyOk || secretInvalidated)) {
      const errs = [secretFailed, !legacyOk ? legacyCleanupError : undefined, tombstoneError].filter(Boolean)
      throw new Error(Array.from(new Set(errs)).join('; '))
    }
    return !secretFailed && legacyOk && !secretInvalidated
  }

  async function saveRawProxySecret(rawUrl: string, rollback: () => Promise<void>): Promise<string> {
    const normalized = normalizeProxyUrl(rawUrl)
    let prot: { status?: string } | null = null
    try {
      prot = await orca.host.call('secrets.protection')
    } catch (err) {
      throw new Error(`无法查询系统密钥库保护状态，拒绝保存代理认证凭据：${err instanceof Error ? err.message : String(err)}`)
    }
    if (prot?.status !== 'os-keyring') {
      throw new Error(`当前系统密钥库处于未受保护状态 (${String(prot?.status || 'unknown')})，拒绝保存代理认证凭据`)
    }
    const legacyOk = await tryPurgeLegacyFallback()
    if (!legacyOk) {
      throw new Error(legacyCleanupError || '清理旧版代理明文缓存失败，拒绝启用新代理凭据')
    }
    await orca.secrets.set(PROXY_AUTH_SECRET_KEY, normalized)
    try {
      await orca.storage.delete(PROXY_SECRET_REVOKED_KEY)
    } catch (err) {
      await rollback()
      throw err
    }
    secretInvalidated = false
    deleteError = undefined
    tombstoneError = undefined
    readError = undefined
    return normalized
  }

  async function loadRawProxySecret(): Promise<string> {
    if (secretInvalidated) return ''
    const tomb = await checkRevocationTombstone()
    if (tomb !== 'clear') {
      secretInvalidated = true
      return ''
    }
    try {
      const s = await orca.secrets.get(PROXY_AUTH_SECRET_KEY)
      readError = undefined
      return s || ''
    } catch (err) {
      readError = `读取系统密钥库中的代理凭据失败: ${err instanceof Error ? err.message : String(err)}`
      orca.log(readError)
      return ''
    }
  }

  async function scrubAndSyncConfiguredProxy(rawFromSettings: string): Promise<string> {
    if (legacyPurgeFailed) {
      await tryPurgeLegacyFallback()
    }
    if (rawFromSettings && hasProxyCredentials(rawFromSettings)) {
      const safeRedacted = redactProxyUrl(rawFromSettings)
      try {
        await orca.settings.set('customProxyUrl', safeRedacted)
      } catch (err) {
        scrubError = `清理普通设置中的明文代理凭据失败: ${err instanceof Error ? err.message : String(err)}`
        proxySecurityErrorUrl = safeRedacted
        secretInvalidated = true
        orca.log(scrubError)
        effectiveCustomProxyUrl = safeRedacted
        return safeRedacted
      }
      scrubError = '检测到普通设置文件含明文代理凭据，已自动擦除并拒绝启用；请在插件受控密码框中重新录入代理凭据'
      proxySecurityErrorUrl = safeRedacted
      secretInvalidated = true
      orca.log(scrubError)
      effectiveCustomProxyUrl = safeRedacted
      return safeRedacted
    }

    const configuredRedacted = redactProxyUrl(rawFromSettings)
    if (configuredRedacted !== proxySecurityErrorUrl) {
      scrubError = undefined
      proxySecurityErrorUrl = undefined
    }
    if (tombstoneError) {
      effectiveCustomProxyUrl = configuredRedacted
      return configuredRedacted
    }
    const storedSecret = await loadRawProxySecret()
    if (tombstoneError) {
      effectiveCustomProxyUrl = configuredRedacted
      return configuredRedacted
    }
    const reconciled = reconcileSecretWithConfiguredUrl(configuredRedacted, storedSecret)
    const purgeOnReadErr = !configuredRedacted && Boolean(readError)
    if (reconciled.shouldPurgeSecret || secretInvalidated || purgeOnReadErr) {
      await tryDeleteSecretKey(false)
    }
    effectiveCustomProxyUrl = reconciled.effective
    return reconciled.effective
  }

  async function bootReconcile(
    rawSettings: Record<string, unknown> | null | undefined,
    prefsV2?: Record<string, unknown> | null
  ): Promise<string> {
    const legacyRaw = typeof rawSettings?.customProxyUrl === 'string' ? rawSettings.customProxyUrl : ''
    const tomb = await checkRevocationTombstone()
    if (tomb === 'revoked') {
      secretInvalidated = true
      await tryDeleteSecretKey(false)
    }
    // Untrusted legacy plaintext storage key is strictly purged, never migrated into keyring (ADR 0019).
    await tryPurgeLegacyFallback()
    if (legacyRaw && hasProxyCredentials(legacyRaw)) {
      return scrubAndSyncConfiguredProxy(legacyRaw)
    }
    const configured = typeof prefsV2?.customProxyUrl === 'string' ? prefsV2.customProxyUrl : legacyRaw
    return scrubAndSyncConfiguredProxy(configured)
  }

  async function preparePatch(
    patch: Partial<PowertoolsSettings>,
    currentSettings: PowertoolsSettings
  ): Promise<{
    nextEffectiveProxy: string
    sanitizedPatch: Record<string, unknown>
    commit: () => Promise<string | undefined>
    rollback: () => Promise<void>
  }> {
    let nextEffectiveProxy = effectiveCustomProxyUrl
    let deleteSecret: 'required' | 'best-effort' | undefined
    let rollback = async (): Promise<void> => {}
    const sanitizedPatch: Record<string, unknown> = { ...patch }
    delete sanitizedPatch.clearProxyAuth

    if (patch.clearProxyAuth) {
      deleteSecret = 'required'
      nextEffectiveProxy = patch.customProxyUrl === '' ? '' : redactProxyUrl(effectiveCustomProxyUrl)
      sanitizedPatch.customProxyUrl = nextEffectiveProxy
    } else if (typeof patch.customProxyUrl === 'string') {
      const rawCandidate = patch.customProxyUrl.trim()
      if (!rawCandidate) {
        deleteSecret = 'best-effort'
        nextEffectiveProxy = ''
        sanitizedPatch.customProxyUrl = ''
      } else if (hasProxyCredentials(rawCandidate)) {
        const prevEffective = effectiveCustomProxyUrl
        const prevHadSecret = !secretInvalidated && hasProxyCredentials(prevEffective)
        rollback = async () => {
          try {
            if (prevHadSecret) await orca.secrets.set(PROXY_AUTH_SECRET_KEY, prevEffective)
            else await tryDeleteSecretKey(true)
          } catch {
            secretInvalidated = true
            deleteError = '代理设置保存失败，恢复系统密钥库时出错，已拒绝加载凭据'
            orca.log(deleteError)
            await orca.storage.set(PROXY_SECRET_REVOKED_KEY, true).catch(() => undefined)
          }
          effectiveCustomProxyUrl = prevEffective
        }
        nextEffectiveProxy = await saveRawProxySecret(rawCandidate, rollback)
        sanitizedPatch.customProxyUrl = redactProxyUrl(nextEffectiveProxy)
      } else {
        const redacted = redactProxyUrl(normalizeProxyUrl(rawCandidate))
        if (!secretInvalidated && effectiveCustomProxyUrl && redactProxyUrl(effectiveCustomProxyUrl) === redacted) {
          nextEffectiveProxy = effectiveCustomProxyUrl
        } else {
          if (secretInvalidated || redacted !== redactProxyUrl(currentSettings.customProxyUrl)) deleteSecret = 'best-effort'
          nextEffectiveProxy = redacted
        }
        sanitizedPatch.customProxyUrl = redacted
      }
    }

    async function commit(): Promise<string | undefined> {
      let warning: string | undefined
      try {
        if (deleteSecret && !await tryDeleteSecretKey(deleteSecret === 'required')) warning = tombstoneError || deleteError || legacyCleanupError
        else if (!deleteSecret && legacyPurgeFailed && !await tryPurgeLegacyFallback()) warning = legacyCleanupError
      } catch (err) {
        warning = err instanceof Error ? err.message : String(err)
        orca.log(warning)
      }
      if (typeof sanitizedPatch.customProxyUrl === 'string') {
        scrubError = undefined
        proxySecurityErrorUrl = undefined
      }
      effectiveCustomProxyUrl = nextEffectiveProxy
      return warning
    }
    return { nextEffectiveProxy, sanitizedPatch, commit, rollback }
  }

  function getEffectiveProxy(): string {
    return secretInvalidated ? redactProxyUrl(effectiveCustomProxyUrl) : effectiveCustomProxyUrl
  }

  return {
    bootReconcile,
    scrubAndSyncConfiguredProxy,
    preparePatch,
    getEffectiveProxy,
    getSecurityError
  }
}
