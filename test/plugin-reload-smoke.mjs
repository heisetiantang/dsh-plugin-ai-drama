/**
 * fork-2：宿主插件热重载的调度逻辑测试。
 * 只验证「什么时候算可用 / 是否进 runExclusive 事务 / 错误怎么吞」，不触碰真实宿主。
 */
import assert from 'node:assert/strict'

import { canHotReload, scheduleHotReload } from '../lib/plugin-reload.js'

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

console.log('plugin-reload: 6 passed, 0 failed')
