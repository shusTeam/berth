// 后台调用的唯一入口：Orca 插件宿主遇到未处理的 Promise 拒绝会直接退出 worker，
// 所以任何不等待结果的异步调用都必须经由这里吞下并记录错误，禁止裸 `void promise`。

export type LogFn = (message: string) => void

let defaultLog: LogFn = () => undefined

export function setFireAndForgetLogger(log: LogFn): void {
  defaultLog = log
}

export function fireAndForget(label: string, task: Promise<unknown> | (() => Promise<unknown> | unknown), log: LogFn = defaultLog): void {
  let promise: Promise<unknown>
  try {
    promise = typeof task === 'function' ? Promise.resolve(task()) : task
  } catch (err) {
    log(`[${label}] 后台任务同步抛错: ${describeError(err)}`)
    return
  }
  promise.catch((err) => log(`[${label}] 后台任务失败: ${describeError(err)}`))
}

export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type RejectionListener = (reason: unknown, promise: Promise<unknown>) => void
export interface RejectionGuardProcess {
  listeners(event: 'unhandledRejection'): Function[]
  removeListener(event: 'unhandledRejection', listener: RejectionListener): unknown
  on(event: 'unhandledRejection', listener: RejectionListener): unknown
}

// Orca 宿主（plugin-host-entry.js）在加载插件前就注册了 unhandledRejection → process.exit(1)，
// 插件后注册的监听永远轮不到执行。这里在真实宿主进程内把它换成只记日志的版本，deactivate 时原样还原；
// uncaughtException 保持宿主语义不动。node --test 环境（NODE_TEST_CONTEXT）不接管，避免干扰测试运行器。
export function installUnhandledRejectionGuard(log: (message: string) => void, proc: RejectionGuardProcess = process): () => void {
  const hostListeners = proc.listeners('unhandledRejection') as RejectionListener[]
  for (const l of hostListeners) proc.removeListener('unhandledRejection', l)
  const guard: RejectionListener = (reason) => {
    try {
      log(`[unhandledRejection] 已拦截未处理的 Promise 拒绝（宿主默认会退出 worker）: ${reason instanceof Error ? reason.stack || reason.message : describeError(reason)}`)
    } catch {}
  }
  proc.on('unhandledRejection', guard)
  let restored = false
  return () => {
    if (restored) return
    restored = true
    proc.removeListener('unhandledRejection', guard)
    const current = proc.listeners('unhandledRejection')
    for (const l of hostListeners) if (!current.includes(l)) proc.on('unhandledRejection', l)
  }
}

export function shouldGuardUnhandledRejections(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.NODE_TEST_CONTEXT && env.ORCA_PT_DISABLE_REJECTION_GUARD !== '1'
}

export async function activateWithRejectionGuard(
  init: () => Promise<void>,
  cleanup: () => Promise<void>,
  restore: () => void
): Promise<void> {
  try { await init() } catch (err) {
    try { await cleanup() } catch {}
    finally { restore() }
    throw err
  }
}
