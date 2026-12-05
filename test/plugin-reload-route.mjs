/**
 * fork-2：`plugin-reload` 路由的集成 smoke。
 * 用最小假 ctx 把 apply() 跑起来，抓出注册的 fetch 处理函数，直接打一发请求。
 * 只验证「路由存在 / 正确识别 hmr 服务 / 调度后回复 ok」。
 */
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const mod = await import(pathToFileURL(path.join(root, 'index.js')).href)

const handlers = new Map()
const calls = []
const fakeHmr = {
  runExclusive: (operation) => { calls.push('runExclusive'); return Promise.resolve().then(operation) },
  reconcileProfile: () => { calls.push('reconcileProfile'); return Promise.resolve({ pending: [] }) },
}

function makeCtx(services) {
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get: (name) => services[name],
    provide() {},
    effect: (fn) => { try { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} } catch { return () => {} } },
    inject(names, callback) { callback(ctx) },
    on() {},
    emit() {},
    command() { return () => {} },
    registry: new Map(),
    scope: null,
    fiber: { state: 2 },
    baseUrl: pathToFileURL(root + '/').href,
  }
  ctx.connection = {
    fetch: {
      register(registration) { handlers.set(registration.path, registration.fetch) },
    },
  }
  ctx.workspaceRegistry = { list: async () => [] }
  ctx.agents = { list: () => [] }
  return ctx
}

const ctx = makeCtx({ hmr: fakeHmr })
await mod.apply(ctx, { assetGenerationBackground: false })

const apiPath = '/api/ai-drama/'
const target = [...handlers.keys()].find((key) => key.endsWith('/plugin-reload'))
assert.ok(target, 'plugin-reload 路由未注册；已注册：' + [...handlers.keys()].slice(0, 5).join(','))

const request = new Request('http://local' + target, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-ai-drama-request': '1' },
  body: '{}',
})
const response = await handlers.get(target)(request)
assert.equal(response.status, 200)
const payload = await response.json()
assert.equal(payload.ok, true, JSON.stringify(payload))
assert.equal(payload.scheduled, true)

await new Promise((resolve) => setTimeout(resolve, 500))
assert.ok(calls.includes('runExclusive'), '没有进入 runExclusive')
assert.ok(calls.includes('reconcileProfile'), '没有调用 reconcileProfile')

// 没有 hmr 服务时必须给出可读原因，而不是抛错
const ctx2 = makeCtx({})
await mod.apply(ctx2, { assetGenerationBackground: false })
const target2 = [...handlers.keys()].find((key) => key.endsWith('/plugin-reload'))
const response2 = await handlers.get(target2)(new Request('http://local' + target2, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-ai-drama-request': '1' },
  body: '{}',
}))
const payload2 = await response2.json()
assert.equal(payload2.ok, false)
assert.match(String(payload2.error || ''), /HMR/)

console.log('plugin-reload route: 2 passed, 0 failed')
