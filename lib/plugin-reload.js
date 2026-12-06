/**
 * 宿主插件热重载（本 fork 新增，fork-2）
 *
 * 目的：改完 `index.js` / `lib/*.js` 后不必重启 DSH。
 *
 * 原理：DSH 内置 `@deepseek-ai/dsh-hmr`，其 `reconcileProfile()` 会拿磁盘文件比对已加载模块
 * （比较范围覆盖 profile 目录与**已链接包的目标目录**），逐出变化的模块、停掉运行它们的
 * Loader entry，再由 app-boot 用当前文件重新启动。我们只需要在正确的事务里调用它一次。
 *
 * 约束：
 *   - `reconcileProfile()` 必须在 `hmr.runExclusive()` 里跑，否则会抛
 *     "HMR profile reconciliation must run inside runExclusive"。
 *   - 它会重启本插件自己的 entry，所以**必须先回完响应**再调度（延迟 delayMs），
 *     否则调用方收不到结果。
 *   - 只有宿主启用了 `hmr` 条目时才可用；未启用时返回 ok:false，由调用方提示重启进程。
 *
 * v0.16.320（fork-2 修复）：重载结果要能被调用方查到，并且**跨 entry 重启存活**。
 *   之前 `scheduleHotReload()` 立刻返回 `{ok:true, scheduled:true}`，页面固定 2.4 秒后硬刷新；
 *   若 reconcile 尚未跑完（entry 正在重启、client 图行还没恢复），页面正好在那个窗口里 boot，
 *   DSH 就会报 `web boot: 1 entry did not activate`（三份 crash-*-web-boot.log 都是这个）。
 *   现在把「调度 → 运行 → 结束/失败」记进 lastReload，同时落到系统临时目录的一份状态文件里
 *   ——因为 reconcile 会把本模块自己重载掉，纯内存状态在重启后必然丢失，轮询端就会永远看不到 done。
 *   客户端轮询 `plugin-reload-status`，等 `state === 'done'` 再刷新页面。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 状态文件：跨 entry 重启存活（系统临时目录，进程重启后会被下一次重载覆盖）。 */
const STATUS_FILE = path.join(os.tmpdir(), 'dsh-plugin-ai-drama-reload-status.json')

/** 最近一次重载的状态（内存态，进程内最快路径）。 */
const EMPTY = {
  state: 'idle',
  scheduledAt: '',
  startedAt: '',
  finishedAt: '',
  ok: null,
  error: '',
  delayMs: 0,
  pending: 0,
  restartRequired: '',
}
let lastReload = { ...EMPTY }

/** 把错误压成一行可读文本。 */
function describeError(error) {
  if (error === undefined || error === null) return ''
  if (error instanceof Error) return error.message || String(error)
  try { return String(error) } catch { return '' }
}

/** 落盘（best effort，失败不影响重载本身）。 */
function persist() {
  try { fs.writeFileSync(STATUS_FILE, JSON.stringify({ ...lastReload, pid: process.pid }), 'utf8') } catch { /* ignore */ }
}

/** 改状态并落盘。 */
function put(patch) {
  lastReload = { ...lastReload, ...patch }
  persist()
  return lastReload
}

/** 宿主是否具备热重载能力。 */
export function canHotReload(hmr) {
  return Boolean(hmr && typeof hmr.runExclusive === 'function' && typeof hmr.reconcileProfile === 'function')
}

/**
 * 读最近一次重载状态（浅拷贝，调用方改不了内部状态）。
 * 内存里还是 idle（说明本进程刚被 reconcile 重启过）时，回读状态文件——
 * 这正是「客户端轮询到 done 再刷新」能跨重启成立的原因。
 */
export function getReloadStatus() {
  if (lastReload.state !== 'idle') return { ...lastReload }
  try {
    const raw = fs.readFileSync(STATUS_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && typeof parsed.state === 'string') {
      return { ...EMPTY, ...parsed }
    }
  } catch { /* 没有状态文件就是 idle */ }
  return { ...lastReload }
}

/**
 * 调度一次「按磁盘文件重载」。
 * @param {object} hmr 宿主 `hmr` 服务（ctx.get('hmr')）
 * @param {{ delayMs?: number, onError?: (error: unknown) => void }} options
 * @returns {{ ok: boolean, scheduled?: boolean, reason?: string }}
 */
export function scheduleHotReload(hmr, options = {}) {
  if (!canHotReload(hmr)) {
    const reason = '宿主未启用 HMR（@deepseek-ai/dsh-hmr 未加载），本次改动需要重启 DSH 进程'
    lastReload = { ...EMPTY, state: 'unavailable', ok: false, error: reason, scheduledAt: new Date().toISOString() }
    persist()
    return { ok: false, reason }
  }
  const delayMs = Number.isFinite(Number(options.delayMs)) ? Math.max(0, Number(options.delayMs)) : 400
  const onError = typeof options.onError === 'function' ? options.onError : null
  lastReload = { ...EMPTY, state: 'scheduled', scheduledAt: new Date().toISOString(), delayMs }
  persist()
  setTimeout(() => {
    put({ state: 'running', startedAt: new Date().toISOString() })
    Promise.resolve()
      .then(() => hmr.runExclusive(() => hmr.reconcileProfile()))
      .then((result) => {
        // reconcileProfile 回 { warnings, pending, restartReason }。
        // pending > 0 表示有些改动模块这一轮替换不掉（要继续跑旧代码，等下一次重启），
        // 这种情况下页面可以刷新，但要如实告诉调用方「没全生效」。
        const pending = result && Array.isArray(result.pending) ? result.pending.length : 0
        const restartRequired = result && typeof result.restartReason === 'string' ? result.restartReason : ''
        put({ state: 'done', ok: true, finishedAt: new Date().toISOString(), pending, restartRequired })
      })
      .catch((error) => {
        put({ state: 'failed', ok: false, error: describeError(error), finishedAt: new Date().toISOString() })
        try { if (onError) onError(error) } catch { /* 回调异常不影响宿主 */ }
      })
  }, delayMs)
  return { ok: true, scheduled: true }
}
