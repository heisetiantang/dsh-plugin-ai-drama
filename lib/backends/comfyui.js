/**
 * 阶段二 · 后端适配层：ComfyUI（本机 / 远端同一套 HTTP API）
 *
 * 设计要点（v0.16.321，2026-12-06 用户确认）：
 * - 生图/生视频从「只有 LibTV 画布」改为多后端：本机 ComfyUI、远端 ComfyUI、LibTV 三选一，可快速切换；
 * - 本机与远端是**同一份适配器**的两个实例（comfyui-local / comfyui-remote），差异只在设置里的 URL/Token；
 * - 工作流只换输入与参数、不改结构（作者自带 UI json → 用 /object_info 机械翻译成 API 格式；
 *   也支持直接存 API 格式 json）；翻译规则移植自 `超神机械师/tools/run_author_wf.py`；
 * - 图像：/prompt 提交 → /history/<id> 轮询 → /view 取回；图生视频/文生视频同链路；
 * - 本后端不扣平台积分（本地/自建 GPU），estimate 返回 0。
 *
 * 与既有后端契约对齐（asset-generate / orchestrator 复用）：
 *   available(context) / catalog(kind, options) / estimate(input)
 *   generate({name, kind, prompt, model, params, references, mode, cwd, settings, workflow, seed})
 *   nodeDetail(promptId, {cwd, settings}) → {state, urls, message, progressPercent, taskStatus}
 *   download({node, outDir, cwd, settings}) → {ok, files:[abs paths], stdout}
 *   upload({name, file, kind, cwd, settings}) → {ok, raw, name}
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

export const BACKEND_ID_LOCAL = 'comfyui-local'
export const BACKEND_ID_REMOTE = 'comfyui-remote'
export const COMFYUI_BACKEND_IDS = Object.freeze([BACKEND_ID_LOCAL, BACKEND_ID_REMOTE])
export const COMFYUI_DEFAULT_LOCAL_URL = 'http://127.0.0.1:8188'

const OBJECT_INFO_TTL_MS = 5 * 60 * 1000
const HISTORY_TIMEOUT_MS = 20 * 1000
const PROMPT_TIMEOUT_MS = 90 * 1000
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000
const UPLOAD_MAX_BYTES = 64 * 1024 * 1024
const MISSING_GRACE_MS = 120 * 1000

/** 工作流里这些类型是「连线」而不是控件（与 run_author_wf.py 的 LINK_TYPES 一致）。 */
const LINK_TYPES = new Set([
  'IMAGE', 'LATENT', 'MODEL', 'CLIP', 'VAE', 'CONDITIONING', 'MASK', 'SAMPLER', 'SIGMAS',
  'AUDIO', 'VIDEO', 'CONTROL_NET', 'CLIP_VISION', 'STYLE_MODEL', 'GUIDER', 'NOISE',
])

/** UI json 里纯注释/跳线节点：不进入 API payload。 */
const SKIP_NODE_CLASSES = new Set(['MarkdownNote', 'Note', 'Reroute', 'PrimitiveNode'])

/** 文本提示词节点：正向/负向判定按标题（与 run_author_wf.py 一致）。 */
const TEXT_NODE_CLASSES = new Set([
  'CLIPTextEncode',
  'TextEncodeQwenImageEditPlus',
  'TextEncodeQwenImage21',
  'TextEncodeHunyuanVideo',
  'T5TextEncode',
])

/** 宽高节点。 */
const SIZE_NODE_CLASSES = new Set([
  'EmptySD3LatentImage',
  'EmptyLatentImage',
  'EmptyHunyuanLatentVideo',
  'EmptyLTXVLatentVideo',
  'WanImageToVideo',
  'ImageResizeKJv2',
  'ImageResizeKJ',
  'ResizeImage',
])

/** 帧数（length）节点。 */
const VIDEO_LENGTH_NODE_CLASSES = new Set([
  'EmptyHunyuanLatentVideo',
  'EmptyLTXVLatentVideo',
  'WanImageToVideo',
  'EmptyLatentVideo',
  'EmptyMochiLatentVideo',
])

/** 采样 / 噪声节点：写 seed。 */
const SEED_NODE_CLASSES = new Set(['KSampler', 'KSamplerAdvanced', 'RandomNoise', 'SamplerCustom', 'SamplerCustomAdvanced'])

/** 输出节点：写 filename_prefix。 */
const PREFIX_NODE_CLASSES = new Set([
  'SaveImage', 'SaveVideo', 'SaveWEBM', 'SaveAnimatedWEBP', 'SaveAnimatedPNG', 'VHS_VideoCombine', 'VHS_SaveVideo',
])

/** seed 控件后面可能跟着的「生成后动作」字符串，占一个 widgets_values 位（与 run_author_wf.py 一致）。 */
const SEED_CONTROL_VALUES = new Set(['fixed', 'increment', 'decrement', 'randomize'])

/** 各任务类型的默认工作流（相对 workflowRoot；第一个存在即用）。 */
const DEFAULT_WORKFLOWS = Object.freeze({
  image: [
    '图像\\图像生成\\Qwen-Image\\Qwen-Image-2512-4步.json',
    '图像\\图像生成\\Z-Image-Turbo\\z-image_turbo.json',
    '图像\\图像生成\\SD1.5及SDXL\\文生图风格迁移.json',
  ],
  videoI2V: [
    '视频\\Wan2.2\\wan2_2_14B_I2V _4步加速.json',
    '视频\\Wan2.1\\wan2_1_14B_I2V.json',
  ],
  videoT2V: [
    '视频\\Wan2.2\\wan2_2_14B_T2V_4步加速.json',
    '视频\\Wan2.1\\wan2_1_14B_T2V.json',
  ],
})

/** 图像宽高表：Qwen-Image 原生档位，全部能被 16 整除，9:16 偏差 < 1%。 */
const IMAGE_SIZE_TABLE = Object.freeze({
  '1:1': [1328, 1328],
  '16:9': [1664, 928],
  '9:16': [928, 1664],
  '4:3': [1472, 1104],
  '3:4': [1104, 1472],
  '3:2': [1584, 1056],
  '2:3': [1056, 1584],
  '21:9': [1664, 720],
})

/** 视频宽高表：Wan 2.x 常用档位（16 的倍数）。 */
const VIDEO_SIZE_TABLE = Object.freeze({
  '16:9': [1280, 720],
  '9:16': [720, 1280],
  '1:1': [960, 960],
  '4:3': [960, 720],
  '3:4': [720, 960],
  '21:9': [1280, 544],
})

export const COMFYUI_VIDEO_FPS = 16
const VIDEO_FRAMES_MIN = 33
const VIDEO_FRAMES_MAX = 161

const CAPABILITIES = Object.freeze({
  catalog: true,
  estimateImage: true,
  estimateVideo: true,
  generate: true,
  generateImage: true,
  generateVideo: true,
  download: true,
  upload: true,
})

/* ------------------------------------------------------------------ *
 * 设置解析
 * ------------------------------------------------------------------ */

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function backendError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function normalizeBaseUrl(raw) {
  const text = String(raw == null ? '' : raw).trim().replace(/\/+$/, '')
  return text
}

export function isHttpUrl(text) {
  return /^https?:\/\/[^\s]+$/i.test(String(text || '').trim())
}

/**
 * 从 workspace settings 解析某个 ComfyUI 实例的连接配置。
 * settings.comfyui = { local:{url,token}, remote:{url,token}, workflowRoot, imageWorkflow,
 *                      videoWorkflowI2V, videoWorkflowT2V, patchSize, patchDuration }
 */
export function comfyuiConfigFor(settings, backendId = BACKEND_ID_LOCAL) {
  const isRemote = backendId === BACKEND_ID_REMOTE
  const box = settings && typeof settings.comfyui === 'object' && settings.comfyui ? settings.comfyui : {}
  const slot = box && typeof box[isRemote ? 'remote' : 'local'] === 'object' && box[isRemote ? 'remote' : 'local']
    ? box[isRemote ? 'remote' : 'local']
    : {}
  const url = normalizeBaseUrl(slot.url)
  return {
    backendId,
    baseUrl: url || (isRemote ? '' : COMFYUI_DEFAULT_LOCAL_URL),
    token: String(slot.token == null ? '' : slot.token).trim(),
    workflowRoot: String(box.workflowRoot == null ? '' : box.workflowRoot).trim(),
    imageWorkflow: String(box.imageWorkflow == null ? '' : box.imageWorkflow).trim(),
    videoWorkflowI2V: String(box.videoWorkflowI2V == null ? '' : box.videoWorkflowI2V).trim(),
    videoWorkflowT2V: String(box.videoWorkflowT2V == null ? '' : box.videoWorkflowT2V).trim(),
    patchSize: box.patchSize !== false,
    patchDuration: box.patchDuration !== false,
    maxLongSide: isRemote ? 1920 : 1280,
  }
}

function resolveRelativeWs(root, candidate) {
  const parts = String(candidate || '').split(/[\\/]+/).filter(Boolean)
  return parts.length ? path.join(root, ...parts) : ''
}

async function fileExists(file) {
  if (!file) return false
  try {
    const stat = await fs.stat(file)
    return stat.isFile()
  } catch {
    return false
  }
}

async function firstExistingWorkflow(cfg, candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue
    const abs = path.isAbsolute(candidate) ? candidate : resolveRelativeWs(cfg.workflowRoot, candidate)
    if (await fileExists(abs)) return abs
  }
  return ''
}

/**
 * 解析要跑的工作流文件：
 * - input.workflow（显式）优先；其次 settings 里按类型配置的；
 * - 视频按 mode/references 自动判定 I2V / T2V（用户「AI 根据工作流特点自动选择」）；
 * - 都没有时用内置默认工作流（取第一个存在的）。
 */
export async function resolveComfyuiWorkflowPath(cfg, options = {}) {
  const kind = options.kind === 'video' ? 'video' : 'image'
  const references = Array.isArray(options.references) ? options.references : []
  const mode = String(options.mode || '').trim()
  const wantsT2V = mode === 'text2video' || mode === 't2v'
  const videoKind = wantsT2V || !references.length ? 'videoT2V' : 'videoI2V'

  const explicit = String(options.workflow || '').trim()
  if (explicit) {
    const abs = path.isAbsolute(explicit) ? explicit : resolveRelativeWs(cfg.workflowRoot, explicit)
    if (!(await fileExists(abs))) {
      throw backendError('invalid-args', `指定的 ComfyUI 工作流不存在：${abs}${cfg.workflowRoot ? '' : '（请先在设置里填写工作流目录）'}`)
    }
    return abs
  }

  if (!cfg.workflowRoot) {
    throw backendError('invalid-args', '未配置 ComfyUI 工作流目录（设置 → 生图接口 → 工作流目录），无法自动选择工作流')
  }

  if (kind === 'image') {
    const configured = cfg.imageWorkflow
    if (configured) {
      const abs = path.isAbsolute(configured) ? configured : resolveRelativeWs(cfg.workflowRoot, configured)
      if (!(await fileExists(abs))) throw backendError('invalid-args', `图像工作流不存在：${abs}`)
      return abs
    }
    const found = await firstExistingWorkflow(cfg, DEFAULT_WORKFLOWS.image)
    if (!found) throw backendError('invalid-args', `未找到可用的图像工作流（默认路径 ${DEFAULT_WORKFLOWS.image[0]}）；请在设置里指定`)
    return found
  }

  const configuredVideo = videoKind === 'videoI2V' ? cfg.videoWorkflowI2V : cfg.videoWorkflowT2V
  if (configuredVideo) {
    const abs = path.isAbsolute(configuredVideo) ? configuredVideo : resolveRelativeWs(cfg.workflowRoot, configuredVideo)
    if (!(await fileExists(abs))) throw backendError('invalid-args', `视频工作流不存在：${abs}`)
    return abs
  }
  const foundVideo = await firstExistingWorkflow(cfg, DEFAULT_WORKFLOWS[videoKind])
  if (!foundVideo) {
    throw backendError('invalid-args', `未找到可用的视频工作流（${videoKind === 'videoI2V' ? '图生视频' : '文生视频'}）；请在设置里指定`)
  }
  return foundVideo
}

/* ------------------------------------------------------------------ *
 * HTTP 基础设施
 * ------------------------------------------------------------------ */

function authHeaders(cfg) {
  return cfg && cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}
}

async function requestText(cfg, pathname, options = {}) {
  const url = `${cfg.baseUrl}${pathname}`
  const controller = new AbortController()
  const timeoutMs = Number(options.timeoutMs) || 30_000
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetch(url, {
      method: options.method || 'GET',
      headers: { ...authHeaders(cfg), ...(options.headers || {}) },
      body: options.body,
      signal: controller.signal,
    })
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')
    const wrapped = backendError(aborted ? 'timeout' : 'network', aborted ? `ComfyUI 请求超时（${timeoutMs}ms）：${pathname}` : `ComfyUI 连接失败（${cfg.baseUrl}）：${errorMessage(error)}`)
    throw wrapped
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw backendError(response.status >= 500 ? 'upstream-unavailable' : 'invalid-args', `ComfyUI HTTP ${response.status}：${pathname}${text ? ` ${String(text).slice(0, 300)}` : ''}`)
  }
  if (options.raw) return Buffer.from(await response.arrayBuffer())
  return response.text()
}

async function requestJson(cfg, pathname, options = {}) {
  const text = await requestText(cfg, pathname, options)
  try {
    return JSON.parse(text)
  } catch {
    throw backendError('upstream-unavailable', `ComfyUI 返回了非 JSON 响应（${pathname}）：${String(text).slice(0, 200)}`)
  }
}

/* ------------------------------------------------------------------ *
 * /object_info 缓存 + UI json → API 格式翻译
 * ------------------------------------------------------------------ */

const objectInfoCache = new Map()

async function getObjectInfo(cfg, options = {}) {
  const cacheKey = `${cfg.baseUrl}|${cfg.token ? cfg.token.slice(0, 12) : ''}`
  const cached = objectInfoCache.get(cacheKey)
  if (!options.refresh && cached && Date.now() - cached.at < OBJECT_INFO_TTL_MS) return cached.data
  const data = await requestJson(cfg, '/object_info', { timeoutMs: Number(options.timeoutMs) || 25_000 })
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw backendError('upstream-unavailable', 'ComfyUI /object_info 返回格式异常')
  objectInfoCache.set(cacheKey, { at: Date.now(), data })
  return data
}

function widgetNamesOf(objectInfo, classType) {
  const info = objectInfo ? objectInfo[classType] : null
  const input = info && info.input && typeof info.input === 'object' ? info.input : null
  if (!input) return null
  const names = []
  for (const group of ['required', 'optional']) {
    const spec = input[group]
    if (!spec || typeof spec !== 'object') continue
    for (const [name, rawSpec] of Object.entries(spec)) {
      const first = Array.isArray(rawSpec) ? rawSpec[0] : undefined
      // COMBO：spec[0] 是候选值数组；其余非连线类型（INT/FLOAT/STRING/BOOLEAN）都是控件。
      if (Array.isArray(first)) { names.push(name); continue }
      if (typeof first === 'string' && LINK_TYPES.has(first)) continue
      names.push(name)
    }
  }
  return names
}

/**
 * UI json（ComfyUI 前端保存的格式）→ API 格式。
 * 规则与 run_author_wf.py 的 ui_to_api 对齐：控件按 /object_info 顺序填；连线穿透 Reroute；
 * 指向 PrimitiveNode/MarkdownNote 的输入跳过（保留控件默认值）；其余连线写成 [源节点id, 槽位]。
 */
export function translateWorkflow(workflow, objectInfo) {
  if (!workflow || typeof workflow !== 'object') throw backendError('invalid-args', '工作流 json 不是对象')
  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : null
  if (!nodes) {
    // 已是 API 格式（{ "3": {class_type, inputs} }）
    const clone = JSON.parse(JSON.stringify(workflow))
    const hasClassType = Object.values(clone).some((node) => node && typeof node === 'object' && typeof node.class_type === 'string')
    if (!hasClassType) throw backendError('invalid-args', '无法识别工作流格式（既不是 UI json 也不是 API json）')
    return { api: clone, titles: {}, format: 'api', warnings: [] }
  }

  const nodeById = new Map()
  for (const node of nodes) {
    if (node && node.id != null) nodeById.set(String(node.id), node)
  }
  const linkById = new Map()
  for (const link of Array.isArray(workflow.links) ? workflow.links : []) {
    if (Array.isArray(link) && link.length >= 5) linkById.set(String(link[0]), link)
  }

  const warnings = []
  const titles = {}
  const api = {}

  const followSource = (link) => {
    let current = link
    for (let hop = 0; hop < 8; hop += 1) {
      const source = current ? nodeById.get(String(current[1])) : null
      if (!source) return null
      if (source.class_type === 'Reroute') {
        const rerouteInput = Array.isArray(source.inputs) ? source.inputs.find((slot) => slot && slot.link != null) : null
        if (!rerouteInput) return null
        current = linkById.get(String(rerouteInput.link))
        continue
      }
      return { source, slot: current[2] }
    }
    return null
  }

  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const classType = typeof node.class_type === 'string' ? node.class_type : ''
    if (!classType) continue
    if (SKIP_NODE_CLASSES.has(classType)) continue
    const id = String(node.id)
    const names = widgetNamesOf(objectInfo, classType)
    const inputs = {}
    if (names) {
      const values = Array.isArray(node.widgets_values) ? node.widgets_values : []
      let cursor = 0
      for (const name of names) {
        if (cursor >= values.length) break
        inputs[name] = values[cursor]
        cursor += 1
        if ((name === 'seed' || name === 'noise_seed') && cursor < values.length &&
          typeof values[cursor] === 'string' && SEED_CONTROL_VALUES.has(values[cursor])) {
          cursor += 1
        }
      }
    } else {
      warnings.push(`节点 ${id}（${classType}）在 /object_info 里不存在，已跳过其控件参数`)
    }
    // 连线覆盖控件默认值
    if (Array.isArray(node.inputs)) {
      for (const slot of node.inputs) {
        if (!slot || typeof slot !== 'object' || slot.link == null) continue
        const link = linkById.get(String(slot.link))
        if (!link) continue
        const resolved = followSource(link)
        if (!resolved) continue
        if (SKIP_NODE_CLASSES.has(resolved.source.class_type)) continue
        if (typeof slot.name === 'string') inputs[slot.name] = [String(resolved.source.id), resolved.slot]
      }
    }
    api[id] = { class_type: classType, inputs }
    if (typeof node.title === 'string' && node.title.trim()) titles[id] = node.title.trim().toLowerCase()
  }

  if (!Object.keys(api).length) warnings.push('工作流翻译后没有任何节点')
  return { api, titles, format: 'ui', warnings }
}

/* ------------------------------------------------------------------ *
 * 参数补丁：提示词 / 尺寸 / 帧数 / seed / 前缀 / 参考图
 * ------------------------------------------------------------------ */

function snap16(value) {
  const num = Math.round(Number(value) / 16) * 16
  return Number.isFinite(num) && num >= 64 ? num : 64
}

function parseSize(raw) {
  const text = String(raw == null ? '' : raw).trim()
  const match = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(text)
  if (!match) return null
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 64 || height < 64) return null
  return { width, height }
}

function nearestRatioKey(table, raw) {
  const text = String(raw == null ? '' : raw).trim().toLowerCase()
  if (!text) return ''
  if (table[text]) return text
  if (text === 'adaptive' || text === 'auto' || text === 'smart') return ''
  const match = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/.exec(text)
  if (!match) return ''
  const target = Number(match[1]) / Number(match[2])
  if (!Number.isFinite(target) || target <= 0) return ''
  let bestKey = ''
  let bestDeviation = Infinity
  for (const key of Object.keys(table)) {
    const [w, h] = table[key]
    const deviation = Math.abs(w / h - target) / target
    if (deviation < bestDeviation) { bestDeviation = deviation; bestKey = key }
  }
  return bestKey
}

export function pickImageSize(params, cfg) {
  if (cfg && cfg.patchSize === false) return {}
  const box = params && typeof params === 'object' ? params : {}
  const explicit = parseSize(box.size)
  if (explicit) return { width: snap16(explicit.width), height: snap16(explicit.height) }
  const key = nearestRatioKey(IMAGE_SIZE_TABLE, box.ratio || box.aspect_ratio) || '9:16'
  const dims = IMAGE_SIZE_TABLE[key] || IMAGE_SIZE_TABLE['9:16']
  return { width: dims[0], height: dims[1] }
}

export function pickVideoSize(params, cfg) {
  if (cfg && cfg.patchSize === false) return {}
  const box = params && typeof params === 'object' ? params : {}
  const maxLongSide = Number(cfg && cfg.maxLongSide) > 0 ? Number(cfg.maxLongSide) : 1280
  const resolution = String(box.resolution || '').trim()
  const shortSide = resolution === '480p' ? 480 : resolution === '1080p' ? 1080 : 720
  const key = nearestRatioKey(VIDEO_SIZE_TABLE, box.ratio || box.aspect_ratio) || '16:9'
  const dims = VIDEO_SIZE_TABLE[key] || VIDEO_SIZE_TABLE['16:9']
  const baseShort = Math.min(dims[0], dims[1])
  const scale = shortSide / baseShort
  let width = snap16(dims[0] * scale)
  let height = snap16(dims[1] * scale)
  const longSide = Math.max(width, height)
  if (longSide > maxLongSide) {
    const shrink = maxLongSide / longSide
    width = snap16(width * shrink)
    height = snap16(height * shrink)
  }
  return { width, height }
}

export function pickFrameCount(params, cfg) {
  if (cfg && cfg.patchDuration === false) return null
  const box = params && typeof params === 'object' ? params : {}
  const duration = Number(box.duration)
  if (!Number.isFinite(duration) || duration <= 0) return null
  let frames = 1 + Math.round((Math.round(duration * COMFYUI_VIDEO_FPS) - 1) / 4) * 4
  if (frames < VIDEO_FRAMES_MIN) frames = VIDEO_FRAMES_MIN
  if (frames > VIDEO_FRAMES_MAX) frames = VIDEO_FRAMES_MAX
  return frames
}

function sanitizeFilenamePart(raw, fallback) {
  const text = String(raw == null ? '' : raw).replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').trim()
  return text.slice(0, 60) || fallback
}

export function buildOutputPrefix(cwd, name, kind) {
  const project = sanitizeFilenamePart(cwd ? path.basename(cwd) : '', 'aidrama')
  const task = sanitizeFilenamePart(name, kind === 'video' ? 'video' : 'image')
  return `aidrama/${project}/${task}`
}

/**
 * 把任务参数写进已翻译的 API payload；返回命中计数（用于判断工作流是否可跑）。
 */
export function patchWorkflow(api, titles, patch) {
  const hits = { image: 0, prompt: 0, negativePrompt: 0, seed: 0, size: 0, length: 0, prefix: 0 }
  const textNodes = []
  for (const [id, node] of Object.entries(api || {})) {
    if (!node || typeof node !== 'object') continue
    const classType = String(node.class_type || '')
    if (!node.inputs || typeof node.inputs !== 'object') node.inputs = {}
    const inputs = node.inputs
    if (patch.imageName && (classType === 'LoadImage' || classType === 'LoadImageMask')) {
      inputs.image = patch.imageName
      hits.image += 1
    }
    if (patch.prefix && PREFIX_NODE_CLASSES.has(classType)) {
      inputs.filename_prefix = patch.prefix
      hits.prefix += 1
    }
    if (SEED_NODE_CLASSES.has(classType) && Number.isInteger(patch.seed)) {
      if ('seed' in inputs) inputs.seed = patch.seed
      if ('noise_seed' in inputs) inputs.noise_seed = patch.seed
      hits.seed += 1
    }
    if (SIZE_NODE_CLASSES.has(classType)) {
      if (Number.isInteger(patch.width) && 'width' in inputs) { inputs.width = patch.width; hits.size += 1 }
      if (Number.isInteger(patch.height) && 'height' in inputs) { inputs.height = patch.height; hits.size += 1 }
    }
    if (VIDEO_LENGTH_NODE_CLASSES.has(classType) && Number.isInteger(patch.length) && 'length' in inputs) {
      inputs.length = patch.length
      hits.length += 1
    }
    if (TEXT_NODE_CLASSES.has(classType)) {
      textNodes.push({ id, inputs, title: String((titles && titles[id]) || '').toLowerCase() })
    }
  }
  // 正/负判定与 run_author_wf.py 一致：标题含 negative/负 的跳过；第一个或标题含 positive 的写入。
  let index = 0
  for (const node of textNodes) {
    const negative = node.title.includes('egative') || node.title.includes('负')
    if (negative) { index += 1; continue }
    if (index === 0 || node.title.includes('ositive')) {
      const key = 'prompt' in node.inputs ? 'prompt' : 'text'
      if (typeof patch.prompt === 'string' && patch.prompt.trim()) {
        node.inputs[key] = patch.prompt
        hits.prompt += 1
      }
    }
    index += 1
  }
  if (typeof patch.negativePrompt === 'string' && patch.negativePrompt.trim()) {
    for (const node of textNodes) {
      const negative = node.title.includes('egative') || node.title.includes('负')
      if (!negative) continue
      const key = 'prompt' in node.inputs ? 'prompt' : 'text'
      node.inputs[key] = patch.negativePrompt
      hits.negativePrompt += 1
    }
  }
  return hits
}

/* ------------------------------------------------------------------ *
 * 提交 / 历史 / 输出
 * ------------------------------------------------------------------ */

function describeNodeErrors(nodeErrors) {
  const parts = []
  for (const [nodeId, detail] of Object.entries(nodeErrors || {})) {
    const label = detail && detail.class_type ? `${nodeId}:${detail.class_type}` : String(nodeId)
    const rows = detail && Array.isArray(detail.errors) ? detail.errors : []
    const text = rows.map((row) => `${row && row.message ? row.message : ''}${row && row.details ? `（${row.details}）` : ''}`).join('；')
    parts.push(`${label} ${text || '参数错误'}`)
    if (parts.join('；').length > 400) break
  }
  return parts.join('；').slice(0, 400)
}

async function submitPrompt(cfg, api) {
  const body = JSON.stringify({ prompt: api, client_id: `aidrama-${crypto.randomUUID()}` })
  const text = await requestText(cfg, '/prompt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    timeoutMs: PROMPT_TIMEOUT_MS,
  })
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw backendError('upstream-unavailable', `ComfyUI 提交返回无法解析：${String(text).slice(0, 200)}`)
  }
  if (data && data.node_errors && Object.keys(data.node_errors).length) {
    throw backendError('invalid-args', `ComfyUI 工作流校验失败：${describeNodeErrors(data.node_errors)}`)
  }
  if (data && data.error) {
    throw backendError('upstream-unavailable', `ComfyUI 提交失败：${(data.error && (data.error.message || data.error.type)) || '未知错误'}`)
  }
  const promptId = data && (data.prompt_id || data.promptId)
  if (!promptId) throw backendError('upstream-unavailable', 'ComfyUI 未返回 prompt_id')
  return String(promptId)
}

function collectOutputs(entry) {
  const outputs = entry && entry.outputs && typeof entry.outputs === 'object' ? entry.outputs : {}
  const items = []
  for (const nodeOutput of Object.values(outputs)) {
    if (!nodeOutput || typeof nodeOutput !== 'object') continue
    for (const key of ['images', 'gifs', 'videos', 'audio']) {
      const list = nodeOutput[key]
      if (!Array.isArray(list)) continue
      for (const item of list) {
        if (!item || typeof item !== 'object' || !item.filename) continue
        const type = String(item.type || 'output')
        if (type === 'temp') continue
        items.push({ filename: String(item.filename), subfolder: String(item.subfolder || ''), type })
      }
    }
  }
  return items
}

function viewQuery(item) {
  const params = new URLSearchParams({ filename: item.filename, subfolder: item.subfolder || '', type: item.type || 'output' })
  return `/view?${params.toString()}`
}

async function queueState(cfg, promptId) {
  const data = await requestJson(cfg, '/queue', { timeoutMs: 10_000 })
  const running = Array.isArray(data && data.queue_running) ? data.queue_running : []
  const pending = Array.isArray(data && data.queue_pending) ? data.queue_pending : []
  const ids = []
  for (const row of [...running, ...pending]) {
    if (Array.isArray(row) && row[1]) ids.push(String(row[1]))
    else if (row && row.prompt_id) ids.push(String(row.prompt_id))
  }
  return ids.includes(String(promptId))
}

function sidecarPath(cwd, promptId) {
  if (!cwd) return ''
  return path.join(cwd, '.aidrama', 'comfyui-queue', `${sanitizeFilenamePart(promptId, 'task')}.json`)
}

async function writeQueueSidecar(cwd, record) {
  const file = sidecarPath(cwd, record && record.promptId)
  if (!file) return
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  } catch {
    /* 旁路状态写失败不影响主链路 */
  }
}

async function readQueueSidecar(cwd, promptId) {
  const file = sidecarPath(cwd, promptId)
  if (!file) return null
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function updateQueueSidecar(cwd, promptId, patch) {
  const current = (await readQueueSidecar(cwd, promptId)) || null
  if (!current) return null
  const next = { ...current, ...patch }
  await writeQueueSidecar(cwd, next)
  return next
}

async function uniqueOutputPath(outDir, filename) {
  const base = path.basename(String(filename || 'comfyui-output'))
  const ext = path.extname(base)
  const stem = base.slice(0, base.length - ext.length)
  for (let index = 0; index < 1000; index += 1) {
    const candidate = index === 0 ? base : `${stem}-${index}${ext}`
    const abs = path.join(outDir, candidate)
    try {
      await fs.access(abs)
    } catch {
      return abs
    }
  }
  return path.join(outDir, `${stem}-${Date.now()}${ext}`)
}

/* ------------------------------------------------------------------ *
 * 图片上传（参考图 / 首帧）
 * ------------------------------------------------------------------ */

async function uploadImageFile(cfg, filePath) {
  let stat
  try {
    stat = await fs.stat(filePath)
  } catch {
    throw backendError('invalid-args', `参考图不存在：${filePath}`)
  }
  if (!stat.isFile() || stat.size <= 0) throw backendError('invalid-args', `参考图不可用：${filePath}`)
  if (stat.size > UPLOAD_MAX_BYTES) throw backendError('invalid-args', `参考图超过 64MB：${filePath}`)
  const buffer = await fs.readFile(filePath)
  const form = new FormData()
  form.append('image', new Blob([buffer]), path.basename(filePath))
  form.append('overwrite', 'true')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)
  let response
  try {
    response = await fetch(`${cfg.baseUrl}/upload/image`, { method: 'POST', headers: authHeaders(cfg), body: form, signal: controller.signal })
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')
    throw backendError(aborted ? 'timeout' : 'network', `ComfyUI 上传参考图失败：${errorMessage(error)}`)
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw backendError('upstream-unavailable', `ComfyUI 上传参考图 HTTP ${response.status}${text ? ` ${String(text).slice(0, 200)}` : ''}`)
  }
  let data = null
  try { data = await response.json() } catch { data = null }
  const name = data && (data.name || data.filename)
  if (!name) throw backendError('upstream-unavailable', 'ComfyUI 上传参考图未返回文件名')
  return String(name)
}

function normalizeReferencePaths(references) {
  if (!Array.isArray(references)) return []
  const out = []
  for (const item of references) {
    if (!item) continue
    if (typeof item === 'string') { out.push(item); continue }
    if (typeof item === 'object') {
      const candidate = item.path || item.file || item.absPath || item.absolutePath || ''
      if (typeof candidate === 'string' && candidate) out.push(candidate)
    }
  }
  return out.filter((item) => path.isAbsolute(item))
}

/* ------------------------------------------------------------------ *
 * 工作流目录列举（供设置面板手动更换默认工作流）
 * ------------------------------------------------------------------ */

const WORKFLOW_LIST_MAX = 800

/**
 * 递归列出工作流目录下的 .json（相对路径用 / 分隔，前端直接当 relPath 用）。
 * 只读；目录不存在时抛错由调用方兜底。
 */
export async function listWorkflowFiles(workflowRoot, options = {}) {
  const root = String(workflowRoot == null ? '' : workflowRoot).trim()
  if (!root) throw backendError('invalid-args', '工作流目录为空')
  const maxDepth = Number.isFinite(Number(options.maxDepth)) ? Number(options.maxDepth) : 4
  const out = []
  const walk = async (dir, depth, prefix) => {
    if (out.length >= WORKFLOW_LIST_MAX) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      if (depth === 0) throw backendError('not-found', `工作流目录不可读：${dir}`)
      return
    }
    for (const entry of entries) {
      if (out.length >= WORKFLOW_LIST_MAX) return
      const name = String(entry.name || '')
      if (!name || name.startsWith('.')) continue
      const abs = path.join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      if (entry.isDirectory()) {
        if (depth < maxDepth) await walk(abs, depth + 1, rel)
        continue
      }
      if (!entry.isFile() || !/\.json$/i.test(name)) continue
      let size = 0
      try { size = (await fs.stat(abs)).size } catch { size = 0 }
      if (!size || size > 4 * 1024 * 1024) continue
      out.push({ relPath: rel, name, size })
    }
  }
  await walk(root, 0, '')
  out.sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-Hans-CN'))
  return out
}

/* ------------------------------------------------------------------ *
 * 后端实例
 * ------------------------------------------------------------------ */

/**
 * @param {{id?:string,label?:string,priority?:number,local?:boolean}} options
 */
export function createComfyuiBackend(options = {}) {
  const local = options.local !== false && options.id !== BACKEND_ID_REMOTE
  const id = options.id || (local ? BACKEND_ID_LOCAL : BACKEND_ID_REMOTE)
  const label = options.label || (local ? 'ComfyUI（本机）' : 'ComfyUI（远端）')
  const priority = Number.isFinite(options.priority) ? options.priority : local ? 10 : 11

  return {
    id,
    kind: 'http',
    label,
    priority,
    local,
    supportsRatioParams: true,
    capabilities: CAPABILITIES,

    async available(context = {}) {
      const settings = context && context.settings ? context.settings : null
      const cfg = comfyuiConfigFor(settings, id)
      if (!cfg.baseUrl) {
        return { ok: false, reason: 'not-configured', detail: `${label} 未配置服务地址`, capabilities: CAPABILITIES }
      }
      const started = Date.now()
      try {
        const stats = await requestJson(cfg, '/system_stats', { timeoutMs: 4000 })
        const version = stats && stats.system && stats.system.comfyui_version ? String(stats.system.comfyui_version) : ''
        const devices = stats && Array.isArray(stats.devices) ? stats.devices : []
        const deviceName = devices[0] && devices[0].name ? String(devices[0].name) : ''
        return {
          ok: true,
          endpoint: cfg.baseUrl,
          latencyMs: Date.now() - started,
          detail: `已连接 ComfyUI${version ? ` ${version}` : ''}${deviceName ? ` · ${deviceName}` : ''}`,
          capabilities: CAPABILITIES,
        }
      } catch (error) {
        return {
          ok: false,
          reason: error && error.code === 'timeout' ? 'timeout' : 'unreachable',
          endpoint: cfg.baseUrl,
          detail: `${label} 连接失败：${errorMessage(error)}`,
          capabilities: CAPABILITIES,
        }
      }
    },

    async catalog(kind = 'image', catalogOptions = {}) {
      const cfg = comfyuiConfigFor(catalogOptions && catalogOptions.settings, id)
      if (!cfg.baseUrl) throw backendError('backend-unavailable', `${label} 未配置服务地址`)
      const objectInfo = await getObjectInfo(cfg, {
        refresh: Boolean(catalogOptions && catalogOptions.refresh),
        timeoutMs: 25_000,
      })
      const wanted = ['ckpt_name', 'unet_name', 'gguf_name', 'model_name']
      const models = []
      const seen = new Set()
      for (const [classType, spec] of Object.entries(objectInfo)) {
        const input = spec && spec.input && typeof spec.input === 'object' ? spec.input : null
        if (!input) continue
        for (const group of ['required', 'optional']) {
          const row = input[group]
          if (!row || typeof row !== 'object') continue
          for (const [name, rawSpec] of Object.entries(row)) {
            if (!wanted.includes(name)) continue
            const first = Array.isArray(rawSpec) ? rawSpec[0] : null
            if (!Array.isArray(first)) continue
            for (const value of first) {
              if (typeof value !== 'string' || !value || seen.has(value)) continue
              seen.add(value)
              models.push({ name: value, id: value, kind, source: classType })
            }
          }
        }
      }
      return { ok: true, backend: id, kind, models, endpoint: cfg.baseUrl }
    },

    async estimate(input = {}) {
      const count = Number(input && input.count) > 0 ? Number(input.count) : 1
      return { ok: true, points: 0, total: 0, count, currency: 'local', detail: `${label} 使用本机/自建 GPU，不扣平台积分` }
    },

    async generate(input = {}) {
      const cfg = comfyuiConfigFor(input.settings, id)
      if (!cfg.baseUrl) throw backendError('backend-unavailable', `${label} 未配置服务地址（设置 → 生图接口）`)
      const kind = String(input.kind || 'image').trim().toLowerCase() === 'video' ? 'video' : 'image'
      const references = normalizeReferencePaths(input.references)
      const wfPath = await resolveComfyuiWorkflowPath(cfg, {
        kind,
        references,
        mode: input.mode,
        workflow: input.workflow,
      })
      const objectInfo = await getObjectInfo(cfg, { timeoutMs: 25_000 })
      let raw
      try {
        raw = JSON.parse(await fs.readFile(wfPath, 'utf8'))
      } catch (error) {
        throw backendError('invalid-args', `读取工作流失败：${wfPath}（${errorMessage(error)}）`)
      }
      const translated = translateWorkflow(raw, objectInfo)
      if (!Object.keys(translated.api).length) {
        throw backendError('invalid-args', `工作流没有可执行节点：${path.basename(wfPath)}${translated.warnings.length ? `（${translated.warnings.join('；')}）` : ''}`)
      }

      let imageName = ''
      if (references.length) imageName = await uploadImageFile(cfg, references[0])

      const dims = kind === 'video' ? pickVideoSize(input.params, cfg) : pickImageSize(input.params, cfg)
      const frames = kind === 'video' ? pickFrameCount(input.params, cfg) : null
      const seed = Number.isInteger(input.seed) ? input.seed : crypto.randomInt(0, 2 ** 31 - 1)
      const prefix = buildOutputPrefix(input.cwd, input.name, kind)

      const hits = patchWorkflow(translated.api, translated.titles, {
        imageName,
        prompt: typeof input.prompt === 'string' ? input.prompt : '',
        negativePrompt: typeof input.negativePrompt === 'string' ? input.negativePrompt : '',
        seed,
        width: dims.width,
        height: dims.height,
        length: frames,
        prefix,
      })
      if (typeof input.prompt === 'string' && input.prompt.trim() && !hits.prompt) {
        throw backendError('invalid-args', `ComfyUI 工作流里没有找到正向提示词节点（${path.basename(wfPath)}）`)
      }

      const promptId = await submitPrompt(cfg, translated.api)
      const record = {
        promptId,
        backend: id,
        endpoint: cfg.baseUrl,
        kind,
        workflow: wfPath,
        width: dims.width || null,
        height: dims.height || null,
        frames: frames || null,
        seed,
        createdAt: new Date().toISOString(),
      }
      await writeQueueSidecar(input.cwd, record)

      const mode = kind === 'video' ? (references.length ? 'image2video' : 'text2video') : 'image'
      return {
        ok: true,
        node: promptId,
        promptId,
        mode,
        effectiveMode: mode,
        referenceCount: references.length,
        raw: {
          promptId,
          nodeKey: promptId,
          id: promptId,
          workflow: wfPath,
          workflowFormat: translated.format,
          hits,
          seed,
          width: dims.width || null,
          height: dims.height || null,
          frames: frames || null,
          warnings: translated.warnings,
        },
      }
    },

    async nodeDetail(node, options = {}) {
      const cfg = comfyuiConfigFor(options.settings, id)
      if (!cfg.baseUrl) return { state: 'unknown', message: `${label} 未配置服务地址` }
      const promptId = String(node == null ? '' : node).trim()
      if (!promptId) return { state: 'missing', message: '缺少 ComfyUI 任务 id' }

      let entry = null
      try {
        const history = await requestJson(cfg, `/history/${encodeURIComponent(promptId)}`, { timeoutMs: HISTORY_TIMEOUT_MS })
        entry = history && history[promptId] ? history[promptId] : null
      } catch (error) {
        return { state: 'unknown', message: `ComfyUI 查询失败：${errorMessage(error)}` }
      }

      if (entry) {
        const status = entry.status && typeof entry.status === 'object' ? entry.status : {}
        const statusStr = String(status.status_str || '').toLowerCase()
        const outputs = collectOutputs(entry)
        if (statusStr === 'error') {
          return { state: 'failed', message: 'ComfyUI 执行失败（查看 ComfyUI 控制台日志）', taskStatus: 'error' }
        }
        const completed = status.completed === true || statusStr === 'success'
        if (completed && outputs.length) {
          return {
            state: 'done',
            urls: outputs.map((item) => `${cfg.baseUrl}${viewQuery(item)}`),
            outputs,
            taskStatus: 'success',
            detail: { width: null, height: null },
          }
        }
        if (completed) return { state: 'failed', message: 'ComfyUI 任务完成但没有输出文件（检查 SaveImage/VHS_VideoCombine 节点）', taskStatus: 'success' }
        return { state: 'pending', message: 'ComfyUI 执行中', taskStatus: statusStr || 'running' }
      }

      let queued = false
      try {
        queued = await queueState(cfg, promptId)
      } catch {
        return { state: 'pending', message: 'ComfyUI 队列查询失败，继续等待' }
      }
      if (queued) return { state: 'pending', message: 'ComfyUI 队列中', taskStatus: 'queued' }

      // 历史/队列都查不到：可能是 ComfyUI 重启或历史被清空；给一个宽限期再判失败。
      const sidecar = await readQueueSidecar(options.cwd, promptId)
      if (sidecar) {
        const firstMissingAt = sidecar.firstMissingAt ? Number(sidecar.firstMissingAt) : 0
        if (!firstMissingAt) {
          await updateQueueSidecar(options.cwd, promptId, { firstMissingAt: Date.now() }).catch(() => null)
          return { state: 'pending', message: 'ComfyUI 历史暂未就绪，继续等待' }
        }
        if (Date.now() - firstMissingAt < MISSING_GRACE_MS) {
          return { state: 'pending', message: 'ComfyUI 历史暂未就绪，继续等待' }
        }
      }
      return { state: 'missing', message: 'ComfyUI 任务不存在（可能已重启或历史被清空）' }
    },

    async download(input = {}) {
      const cfg = comfyuiConfigFor(input.settings, id)
      if (!cfg.baseUrl) throw backendError('backend-unavailable', `${label} 未配置服务地址`)
      const promptId = String(input.node == null ? '' : input.node).trim()
      if (!promptId) throw backendError('invalid-args', '缺少 ComfyUI 任务 id')
      let entry = null
      try {
        const history = await requestJson(cfg, `/history/${encodeURIComponent(promptId)}`, { timeoutMs: HISTORY_TIMEOUT_MS })
        entry = history && history[promptId] ? history[promptId] : null
      } catch (error) {
        throw backendError('upstream-unavailable', `ComfyUI 查询产物失败：${errorMessage(error)}`)
      }
      if (!entry) throw backendError('not-found', `ComfyUI 历史里没有该任务：${promptId}`)
      const outputs = collectOutputs(entry)
      if (!outputs.length) throw backendError('not-found', 'ComfyUI 任务没有输出文件')
      const outDir = String(input.outDir || '')
      if (!outDir) throw backendError('invalid-args', '缺少下载目录 outDir')
      await fs.mkdir(outDir, { recursive: true })
      const files = []
      for (const item of outputs) {
        const buffer = await requestText(cfg, viewQuery(item), { raw: true, timeoutMs: DOWNLOAD_TIMEOUT_MS })
        if (!buffer || !buffer.length) continue
        const target = await uniqueOutputPath(outDir, item.filename)
        await fs.writeFile(target, buffer)
        files.push(target)
      }
      return { ok: true, files, stdout: '', promptId }
    },

    async upload(input = {}) {
      const cfg = comfyuiConfigFor(input.settings, id)
      if (!cfg.baseUrl) throw backendError('backend-unavailable', `${label} 未配置服务地址`)
      if (!input.file) throw backendError('invalid-args', '缺少参考图 file')
      const name = await uploadImageFile(cfg, String(input.file))
      return { ok: true, raw: { name }, name, node: name, nodeKey: name }
    },
  }
}
