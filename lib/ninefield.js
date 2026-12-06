/**
 * 九字段剧本适配层（本地 fork 新增，非上游代码）
 *
 * 目的：让「### SHnn ｜ 起–止 ｜ 秒数 ｜ 景别 · 机位 · 运镜」+「【动作】…【引擎】」这种
 * 分镜式剧本，也能被插件的台词/场次解析识别；老格式（角色：台词 + ## 场景：）不受影响。
 *
 * 只做纯函数解析，不读盘、不写盘、不抛业务错误。
 */

/** 镜标题：### SH02 ｜ 0:02–0:07 ｜ 5.0s ｜ 中景 · 斜俯 45° · 固定 */
const SHOT_HEAD = /^###\s*((?:SH|S)\d+)\s*｜\s*([^｜]+?)\s*｜\s*([\d.]+)\s*s\s*｜\s*(.+?)\s*$/
/** 场标题：## S01 ｜ 0:00–0:54 ｜ 两分四十五秒（54s / 12 镜） */
const SCENE_HEAD = /^##\s*(S\d+)\s*｜\s*([^｜]*)\s*｜\s*(.+?)\s*$/
/** 字段标题：【动作】 / 【声音】… */
const FIELD_HEAD = /^【([^】]{1,12})】\s*(.*)$/
/** 声音分段：对白：广播「…」 / 独白（第 3 句）：「…」 / 音效：… */
const SOUND_SEG = /^(对白|独白|旁白|画外音|音效|系统音|广播|字幕)\s*(?:[（(]([^）)]*)[）)])?\s*[：:]\s*([\s\S]*)$/
/** 说话人前置：海拉（画外，声音低、平）：「…」 */
const NAME_SEG = /^([\u4e00-\u9fa5A-Za-z0-9_·]{1,12})\s*(?:[（(]([^）)]*)[）)])?\s*[：:]\s*([\s\S]*)$/
/** 名字（注解）「台词」，如 广播（女声，画外）「…」 */
const NAMED_QUOTE = /^([\u4e00-\u9fa5A-Za-z0-9_·]{1,12})\s*(?:[（(]([^）)]*)[）)])?\s*[「“]([\s\S]*)[」”]\s*$/
/** 「名字：台词」 */
const NAMED_COLON = /^([\u4e00-\u9fa5A-Za-z0-9_·]{1,12})\s*[：:]\s*([\s\S]+)$/
/** 段首的舞台提示：（停 0.8s） */
const LEADING_NOTE = /^[（(][^）)]*[）)]\s*/

/** 不是人名、只是发声方式的修饰词 */
const NOT_A_NAME = new Set([
  '画外', '画外音', '男声', '女声', '电话', '电话男声', '电话那头', '远处', '近处', '屋内', '屋外',
  '轻声', '很轻', '轻', '小声', '大声', '压低', '侧脸', '正面', '背身', '近景', '远景',
  '声音', '语速', '拖长', '无起伏', '不带情绪', '沙哑', '像砂纸', '低', '粗', '慢', '平', '沙',
])

/** 不是人物卡的“系统说话人”，一致性检查与台词汇总里按类处理 */
export const SYSTEM_SPEAKERS = new Set(['广播', '系统', '面板', '旁白', '独白', '音效', '字幕', '画外音'])

const VOICE_KINDS = new Set(['对白', '独白', '旁白', '画外音', '广播', '系统音'])

/** 文本是否是九字段剧本（出现任意一个 `### SHnn ｜` 镜标题即判定） */
export function isNineField(text) {
  return /^###\s*(?:SH|S)\d+\s*｜/m.test(String(text || ''))
}

function cleanInline(value) {
  return String(value || '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 剥掉场标题里的元信息括号：「两分四十五秒（54s / 12 镜）」→「两分四十五秒」 */
function stripMeta(value) {
  return cleanInline(value)
    .replace(/\s*[（(][^）)]*(?:\d|镜|秒|s|分)[^）)]*[）)]\s*$/, '')
    .trim()
}

/**
 * 从括号注解里认人：只认项目人物卡名（knownNames）。
 * 没有卡名时**不猜**——注解里大量是表演提示（破音 / 气声 / 语速拖长 / 一句一停），
 * 按长度猜会把它们当成人名，宁可标（未标注）再由人补卡。
 */
function speakerFromNote(note, knownNames) {
  const text = String(note || '').trim()
  if (!text) return ''
  if (!Array.isArray(knownNames) || !knownNames.length) return ''
  const tokens = text.split(/[，,、·]/).map((s) => s.trim()).filter(Boolean)
  for (const token of tokens) {
    if (knownNames.includes(token)) return token
  }
  for (const name of knownNames) {
    if (name && text.includes(name)) return name
  }
  return ''
}

function kindFallbackSpeaker(kind) {
  if (kind === '独白') return '（独白）'
  if (kind === '旁白') return '（旁白）'
  if (kind === '画外音') return '（画外）'
  if (kind === '广播') return '广播'
  if (kind === '系统音') return '系统'
  return '（未标注）'
}

/** 把一段声音文本拆成「段」：同一行用 ｜/／ 分隔，跨行时下一行继续挂在上一段 */
function segmentSound(payload) {
  const entries = []
  for (const rawLine of String(payload || '').split(/\r?\n/)) {
    const parts = rawLine.split(/[｜|]|／(?=[\u4e00-\u9fa5A-Za-z0-9_·]{1,12}\s*(?:[（(：:]))/)
    for (const raw of parts) {
      const seg = cleanInline(raw).replace(/^[—\-－–]+\s*/, '')
      if (!seg) continue
      if (SOUND_EMPTY.test(seg)) continue
      const kindMatch = seg.match(SOUND_SEG)
      const nameMatch = kindMatch ? null : seg.match(NAME_SEG)
      if (kindMatch) {
        entries.push({ kind: kindMatch[1], note: (kindMatch[2] || '').trim(), pieces: [kindMatch[3] || ''] })
      } else if (nameMatch) {
        entries.push({
          kind: '对白',
          note: `${nameMatch[1]}${nameMatch[2] ? `，${nameMatch[2]}` : ''}`,
          pieces: [nameMatch[3] || ''],
        })
      } else if (entries.length) {
        entries[entries.length - 1].pieces.push(seg)
      }
    }
  }
  return entries
}

/** 「对白 —」这类空占位 */
const SOUND_EMPTY = /^(对白|独白|旁白|画外音|音效|系统音|广播|字幕)\s*(?:[（(][^）)]*[）)])?\s*[—\-－–]+\s*$/
/** 引号里的台词 */
const QUOTED = /[「“]([^「」“”]*)[」”]/g
/** 引号前缀：广播 / 广播（女声，画外） / （停 0.8s） */
const QUOTE_PREFIX = /^(.*?)[「“]/

function resolveName(prefix, note, knownNames) {
  const raw = cleanInline(prefix).replace(LEADING_NOTE, '').replace(/[：:]\s*$/, '').trim()
  if (raw) {
    const fromRaw = speakerFromNote(raw, knownNames)
    if (fromRaw) return fromRaw
    const head = raw.match(/^([\u4e00-\u9fa5A-Za-z0-9_·]{1,12})\s*(?:[（(][^）)]*[）)])?$/)
    if (head) return head[1]
  }
  return speakerFromNote(note, knownNames)
}

function expandEntry(entry, shot, knownNames) {
  const kind = entry.kind
  if (!VOICE_KINDS.has(kind)) return [] // 音效/字幕不进台词表（音效由分镜 sfx 汇总）
  const joined = cleanInline(entry.pieces.filter(Boolean).join(' ')).replace(/^[—\-－–]+\s*/, '')
  if (!joined) return []

  const utterances = [...joined.matchAll(QUOTED)].map((m) => cleanInline(m[1])).filter(Boolean)
  const prefixMatch = joined.match(QUOTE_PREFIX)
  const prefix = prefixMatch ? prefixMatch[1] : ''
  const speakerResolved = resolveName(prefix, entry.note, knownNames) || kindFallbackSpeaker(kind)

  if (utterances.length) {
    return utterances.map((text) => ({
      shotNumber: shot.shotNumber,
      scene: shot.scene,
      kind,
      note: entry.note,
      speaker: speakerResolved,
      text,
    }))
  }

  let text = joined.replace(LEADING_NOTE, '').trim()
  let speaker = speakerResolved
  const colon = text.match(NAMED_COLON)
  if (colon) {
    speaker = resolveName(colon[1], entry.note, knownNames) || speaker
    text = colon[2].trim()
  }
  if (!text) return []
  return [{
    shotNumber: shot.shotNumber,
    scene: shot.scene,
    kind,
    note: entry.note,
    speaker: speaker || kindFallbackSpeaker(kind),
    text,
  }]
}

function parseSound(payload, shot, knownNames) {
  return segmentSound(payload).flatMap((entry) => expandEntry(entry, shot, knownNames))
}

/**
 * 解析九字段剧本。
 * @param {string} text 剧本正文
 * @param {{knownNames?: string[]}} [options] knownNames 传项目人物卡名，用于从注解里认人
 * @returns {{scenes: Array, shots: Array, dialogue: Array, shotCount: number, sceneCount: number}}
 */
export function parseNineField(text, options = {}) {
  const knownNames = Array.isArray(options.knownNames) ? options.knownNames.filter(Boolean) : []
  const lines = String(text || '').split(/\r?\n/)
  const scenes = []
  const shots = []
  let scene = null
  let shot = null
  let current = null

  const closeField = () => {
    if (!shot || !current) {
      current = null
      return
    }
    const value = current.buf.join('\n').trim()
    if (value) shot.fields[current.name] = value
    current = null
  }

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    const sceneMatch = line.match(SCENE_HEAD)
    if (sceneMatch) {
      closeField()
      scene = {
        id: sceneMatch[1],
        timeRange: sceneMatch[2].trim(),
        labelRaw: cleanInline(sceneMatch[3]),
        label: stripMeta(sceneMatch[3]) || sceneMatch[1],
        shots: [],
      }
      scenes.push(scene)
      shot = null
      continue
    }
    const shotMatch = line.match(SHOT_HEAD)
    if (shotMatch) {
      closeField()
      shot = {
        shotNumber: shotMatch[1],
        timeRange: shotMatch[2].trim(),
        durationSec: Number(shotMatch[3]),
        spec: cleanInline(shotMatch[4]),
        scene: scene ? scene.label : '',
        fields: {},
      }
      shots.push(shot)
      if (scene) scene.shots.push(shot.shotNumber)
      continue
    }
    const fieldMatch = line.match(FIELD_HEAD)
    if (fieldMatch && shot) {
      closeField()
      current = { name: fieldMatch[1].trim(), buf: fieldMatch[2] ? [fieldMatch[2]] : [] }
      continue
    }
    if (current) current.buf.push(line)
  }
  closeField()

  const dialogue = []
  for (const item of shots) {
    const sound = item.fields['声音']
    if (!sound) continue
    dialogue.push(...parseSound(sound, item, knownNames))
  }

  return { scenes, shots, dialogue, shotCount: shots.length, sceneCount: scenes.length }
}

/** 剧本开头「## §3 场次表」：场次号 → 地点/时间码（场名只当标题，地点以表为准） */
export function parseSceneTable(text) {
  const map = new Map()
  let header = null
  for (const raw of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line.startsWith('|')) { header = null; continue }
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.replace(/<br\s*\/?>/gi, ' ').trim())
    if (!header) {
      if (cells.some((cell) => /^场次?$/.test(cell)) && cells.some((cell) => cell.indexOf('地点') >= 0)) header = cells
      continue
    }
    const no = String(cells[0] || '').replace(/[*\s]/g, '')
    if (!/^S\d+$/i.test(no)) continue
    const pick = (re) => {
      const index = header.findIndex((cell) => re.test(cell))
      return index >= 0 ? String(cells[index] || '').trim() : ''
    }
    map.set(no.toUpperCase(), { location: pick(/地点/), time: pick(/^时间/), duration: pick(/^时长/), shots: pick(/镜数/), line: pick(/一句话/) })
  }
  return map
}

/** 场次视图，兼容 store.parseScenes 的返回形状（slug/interior/location/time/characters） */
export function nineFieldScenes(text, options = {}) {
  const { scenes, dialogue } = parseNineField(text, options)
  const table = parseSceneTable(text)
  const byScene = new Map()
  for (const row of dialogue) {
    if (!byScene.has(row.scene)) byScene.set(row.scene, new Set())
    if (row.speaker && !/^（/.test(row.speaker) && !SYSTEM_SPEAKERS.has(row.speaker)) {
      byScene.get(row.scene).add(row.speaker)
    }
  }
  return scenes.map((item) => {
    // 场标题第三段常带「（54s / 12 镜）」这类元信息，剥掉才算场名
    const label = item.label || item.id
    const row = table.get(String(item.id).toUpperCase()) || null
    const place = (row && row.location) || ''
    return {
      slug: `${item.id} ｜ ${item.timeRange} ｜ ${label}`,
      sceneId: item.id,
      label,
      place,
      timeRange: item.timeRange,
      // 九字段剧本不写「内景/外景」标记：场名/地点里带「外」才判外景，其余按内景
      interior: !/外/.test(place || label),
      location: place || label,
      time: item.timeRange,
      shots: item.shots,
      characters: [...(byScene.get(item.label) || [])],
    }
  })
}

/** 只收集“真人物”的说话人（跳过（独白）（旁白）与系统语音） */
export function nineFieldSpeakers(text, options = {}) {
  const { dialogue } = parseNineField(text, options)
  const names = new Set()
  for (const row of dialogue) {
    if (!row.speaker) continue
    if (/^（/.test(row.speaker)) continue
    if (SYSTEM_SPEAKERS.has(row.speaker)) continue
    names.add(row.speaker)
  }
  return names
}
