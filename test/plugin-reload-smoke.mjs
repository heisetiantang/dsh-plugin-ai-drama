/**
 * fork-2：宿主插件热重载的调度逻辑测试。
 * 只验证「什么时候算可用 / 是否进 runExclusive 事务 / 错误怎么吞」，不触碰真实宿主。
 */
import assert from 'node:assert/strict'

import { canHotReload, getReloadStatus, scheduleHotReload } from '../lib/plugin-reload.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 1. 没有 hmr 服务 → 不可用，且给出原因
assert.equal(canHotReload(undefined), false)
assert.equal(canHotReload({}), false)
const missing = scheduleHotReload(undefined)
assert.equal(missing.ok, false)
assert.match(missing.reason, /HMR/)

// 2. 服务不完整（缺 reconcileProfile）→ 不可用
assert.equal(canHotReload({ runExclusive: () => {} }), false)

// 3. 正常调度：一定要在 runExclusive 里调 reconcileProfile
{
  const calls = []
  let insideExclusive = false
  const hmr = {
    runExclusive(operation) {
      calls.push('runExclusive')
      insideExclusive = true
      return Promise.resolve().then(operation).finally(() => { insideExclusive = false })
    },
    reconcileProfile() {
      calls.push(insideExclusive ? 'reconcileProfile:inside' : 'reconcileProfile:outside')
      return Promise.resolve({ pending: [] })
    },
  }
  const outcome = scheduleHotReload(hmr, { delayMs: 0 })
  assert.deepEqual(outcome, { ok: true, scheduled: true })
  await wait(20)
  assert.deepEqual(calls, ['runExclusive', 'reconcileProfile:inside'])
}

// 4. 自定义延迟确实生效（先回响应再重载）
{
  const stamps = []
  const started = Date.now()
  const hmr = {
    runExclusive: (operation) => Promise.resolve().then(operation),
    reconcileProfile: () => { stamps.push(Date.now() - started); return Promise.resolve() },
  }
  scheduleHotReload(hmr, { delayMs: 60 })
  await wait(10)
  assert.equal(stamps.length, 0, '延迟未到就不该重载')
  await wait(120)
  assert.equal(stamps.length, 1, '延迟到点应重载一次')
  assert.ok(stamps[0] >= 50, `延迟过短：${stamps[0]}ms`)
}

// 5. 重载抛错交给 onError，不产生未处理的 rejection
{
  const seen = []
  const hmr = {
    runExclusive: () => Promise.reject(new Error('boom')),
    reconcileProfile: () => Promise.resolve(),
  }
  scheduleHotReload(hmr, { delayMs: 0, onError: (error) => seen.push(String(error && error.message)) })
  await wait(20)
  assert.deepEqual(seen, ['boom'])
}

// 6. onError 自己抛错也不能冒泡（避免宿主进程级 unhandledRejection）
{
  const hmr = {
    runExclusive: () => Promise.reject(new Error('again')),
    reconcileProfile: () => Promise.resolve(),
  }
  scheduleHotReload(hmr, { delayMs: 0, onError: () => { throw new Error('listener') } })
  await wait(20)
}

// 7. 成功一次后，状态要能被查到（客户端靠它决定何时刷新页面）
{
  const hmr = {
    runExclusive: (operation) => Promise.resolve().then(operation),
    reconcileProfile: () => Promise.resolve({ pending: [] }),
  }
  scheduleHotReload(hmr, { delayMs: 0 })
  assert.equal(getReloadStatus().state, 'scheduled', '调度后应立刻可见 scheduled')
  await wait(30)
  const status = getReloadStatus()
  assert.equal(status.state, 'done')
  assert.equal(status.ok, true)
  assert.ok(status.finishedAt, 'done 状态要带 finishedAt')
}

// 8. 关键：reconcile 会重载本模块自己。新模块实例（内存态 idle）必须能从落盘状态里
//    读到上一轮的 done，否则客户端轮询会永远停在 idle、最后超时刷新。
{
  const fresh = await import('../lib/plugin-reload.js?restart=' + Date.now())
  assert.equal(fresh.getReloadStatus().state, 'done', '重启后的新实例应回读 done')
  assert.equal(fresh.getReloadStatus().ok, true)
}

// 9. 失败后状态要落 failed，并带一行错误文本（面板据此不刷新页面）
{
  const hmr = {
    runExclusive: () => Promise.reject(new Error('entry restart failed')),
    reconcileProfile: () => Promise.resolve(),
  }
  scheduleHotReload(hmr, { delayMs: 0 })
  await wait(30)
  const status = getReloadStatus()
  assert.equal(status.state, 'failed')
  assert.equal(status.ok, false)
  assert.match(status.error, /entry restart failed/)
}

// 10. 宿主没有 HMR 时，状态标 unavailable，且错误文本包含 HMR
{
  scheduleHotReload(undefined)
  const status = getReloadStatus()
  assert.equal(status.state, 'unavailable')
  assert.equal(status.ok, false)
  assert.match(status.error, /HMR/)
}

console.log('plugin-reload: 10 passed, 0 failed')
