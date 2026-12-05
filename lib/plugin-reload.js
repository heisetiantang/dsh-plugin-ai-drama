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
 */

/** 宿主是否具备热重载能力。 */
export function canHotReload(hmr) {
  return Boolean(hmr && typeof hmr.runExclusive === 'function' && typeof hmr.reconcileProfile === 'function')
}

/**
 * 调度一次「按磁盘文件重载」。
 * @param {object} hmr 宿主 `hmr` 服务（ctx.get('hmr')）
 * @param {{ delayMs?: number, onError?: (error: unknown) => void }} options
 * @returns {{ ok: boolean, scheduled?: boolean, reason?: string }}
 */
export function scheduleHotReload(hmr, options = {}) {
  if (!canHotReload(hmr)) {
    return { ok: false, reason: '宿主未启用 HMR（@deepseek-ai/dsh-hmr 未加载），本次改动需要重启 DSH 进程' }
  }
  const delayMs = Number.isFinite(Number(options.delayMs)) ? Math.max(0, Number(options.delayMs)) : 400
  const onError = typeof options.onError === 'function' ? options.onError : null
  setTimeout(() => {
    Promise.resolve()
      .then(() => hmr.runExclusive(() => hmr.reconcileProfile()))
      .catch((error) => {
        try { if (onError) onError(error) } catch { /* 回调异常不影响宿主 */ }
      })
  }, delayMs)
  return { ok: true, scheduled: true }
}
