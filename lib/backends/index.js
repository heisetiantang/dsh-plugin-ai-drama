/**
 * 阶段二 · 后端注册表（FR-G01）
 *
 * 适配层只暴露统一接口，业务代码不认具体平台：
 *   available(ctx)  → 可用性与能力位
 *   catalog(kind)   → 模型目录（后端能力范围内）
 *   estimate(input) → 成本预估（拿不到就如实说不，不猜价）
 *
 * 后端清单（v0.16.321 起生图/生视频可多选）：
 *   - libtv（priority 1）：LibTV 官方 CLI 画布通道（生图 + 生视频 + 画布绑定）；
 *   - neowow（priority 2）：NeoWoW CLI（仅目录/画布，不实现生成）；
 *   - comfyui-local（priority 10）：本机 ComfyUI HTTP API（生图 + 生视频，不扣积分）；
 *   - comfyui-remote（priority 11）：远端 ComfyUI HTTP API（同一份适配器，URL/Token 不同）。
 */
import { createLibtvBackend, BACKEND_ID as LIBTV_ID } from './libtv.js'
import { createNeowowBackend, BACKEND_ID as NEOWOW_ID } from './neowow.js'
import { createComfyuiBackend, COMFYUI_BACKEND_IDS, BACKEND_ID_LOCAL as COMFYUI_LOCAL_ID } from './comfyui.js'

export { LIBTV_ID, NEOWOW_ID, COMFYUI_BACKEND_IDS, COMFYUI_LOCAL_ID }

export function createBackendRegistry(config = {}) {
  const backends = [
    createLibtvBackend(config.libtv || {}),
    createNeowowBackend(config.neowow || {}),
    createComfyuiBackend({ id: 'comfyui-local', label: 'ComfyUI（本机）', priority: 10, local: true }),
    createComfyuiBackend({ id: 'comfyui-remote', label: 'ComfyUI（远端）', priority: 11, local: false }),
  ]

  function list() {
    return backends.slice().sort((a, b) => a.priority - b.priority)
  }

  function get(id) {
    return backends.find((b) => b.id === id)
  }

  /**
   * 并行探测各后端；返回按优先级排序的结果，并标出当前应当使用的后端。
   * context 可携带 { settings }（ComfyUI 需要 workspace 设置里的地址/Token），
   * 也可携带 { toolNames }（CLI 后端探测用）。
   */
  async function probe(context = {}) {
    const ordered = list()
    const values = await Promise.all(ordered.map(async (backend) => {
      try {
        return await backend.available(context)
      } catch (error) {
        return { ok: false, reason: 'probe-failed', detail: error instanceof Error ? error.message : String(error) }
      }
    }))
    const results = ordered.map((backend, index) => ({
      id: backend.id,
      label: backend.label,
      kind: backend.kind,
      priority: backend.priority,
      endpoint: (values[index] && values[index].endpoint) || backend.endpoint || null,
      ...values[index],
    }))
    const active = results.find((r) => r.ok) || null
    return {
      backends: results,
      activeBackend: active ? active.id : null,
      degraded: !results[0].ok,
      note: active
        ? active.id === LIBTV_ID
          ? '主选后端可用'
          : `主选（LibTV）不可用，已落到 ${active.label || active.id}`
        : '所有后端都不可用：LibTV 未配置、neowow 未登录、ComfyUI 地址未填或服务未启动',
    }
  }

  return { list, get, probe, ids: backends.map((b) => b.id) }
}
