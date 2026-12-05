/**
 * 九字段剧本适配层冒烟测试（本地 fork 新增）
 *
 * 覆盖：格式识别、场次/镜数、台词抽取（含占位、跨行、注解认人、系统语音）、
 *       老格式零回归、与 store.getDialogue / parseScenes 的接线。
 *
 * 运行：node test/ninefield-smoke.mjs
 */
import assert from 'node:assert/strict'
import { isNineField, parseNineField, nineFieldScenes, nineFieldSpeakers } from '../lib/ninefield.js'
import { parseEpisodeDoc } from '../lib/asset-extract.js'
import * as store from '../lib/store.js'

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    console.log(`  FAIL ${name}`)
    console.log(`       ${error && error.message}`)
    process.exitCode = 1
  }
}

const EP = `# 第001集 测试

## S01 ｜ 0:00–0:10 ｜ 开场（10s / 3 镜）

### SH01 ｜ 0:00–0:02 ｜ 2.0s ｜ 字卡 · 全黑

【动作】无
【声音】对白 — ｜ 独白 — ｜ 音效：风声
【引擎】后期

### SH02 ｜ 0:02–0:07 ｜ 5.0s ｜ 中景 · 固定

【动作】他坐着。
【声音】对白（海拉）：「你是谁？」｜ 独白（第 1 句）：「她来了。」
【引擎】本地 H3

### SH03 ｜ 0:07–0:10 ｜ 3.0s ｜ 近景 · 固定

【动作】广播响起。
【声音】对白：广播「开始注入。」｜ 音效：泵声
【引擎】云端
`

const LEGACY = `## 场景：内景-实验室-夜

韩萧：这是老格式。
海拉：也是老格式。
`

test('识别九字段 / 不误判老格式', () => {
  assert.equal(isNineField(EP), true)
  assert.equal(isNineField(LEGACY), false)
})

test('场次与镜数', () => {
  const r = parseNineField(EP)
  assert.equal(r.sceneCount, 1)
  assert.equal(r.shotCount, 3)
  assert.equal(r.scenes[0].label, '开场')
})

test('台词抽取：空占位被跳过，引号被剥掉', () => {
  const r = parseNineField(EP)
  assert.equal(r.dialogue.length, 3) // SH02 两条 + SH03 一条
  assert.deepEqual(r.dialogue.map((d) => d.text), ['你是谁？', '她来了。', '开始注入。'])
})

test('说话人：注解认人、独白归类、系统语音保留', () => {
  const r = parseNineField(EP, { knownNames: ['海拉', '韩萧'] })
  const speakers = r.dialogue.map((d) => d.speaker)
  assert.deepEqual(speakers, ['海拉', '（独白）', '广播'])
})

test('给不出卡名时不瞎猜语气词', () => {
  const r = parseNineField(EP.replace('对白（海拉）', '对白（破音）'), { knownNames: ['海拉'] })
  assert.equal(r.dialogue[0].speaker, '（未标注）')
})

test('场次视图兼容 parseScenes 形状，且剥掉元信息括号', () => {
  const list = nineFieldScenes(EP)
  assert.equal(list.length, 1)
  assert.equal(list[0].label, '开场')
  assert.equal(list[0].interior, true)
  assert.deepEqual(list[0].shots, ['SH01', 'SH02', 'SH03'])
})

test('说话人集合跳过系统语音与（独白）', () => {
  const names = nineFieldSpeakers(EP, { knownNames: ['海拉'] })
  assert.deepEqual([...names], ['海拉'])
})

test('老格式走原解析：场次与台词不回归', () => {
  const scenes = store.parseScenes(LEGACY)
  assert.equal(scenes.length, 1)
  assert.equal(scenes[0].location, '实验室')
  assert.deepEqual(scenes[0].characters.sort(), ['海拉', '韩萧'].sort())
})

/* ---------- 资产候选提取（asset-extract） ---------- */

const PANEL = `## 场景：内景-实验室-夜

姓名：韩萧
模板：NPC
总等级：1
阶位：F（凡人）
韩萧：这是真台词。
`

test('资产提取：面板键值行不算角色', () => {
  const r = parseEpisodeDoc(PANEL, { order: 1 })
  assert.deepEqual(r.characters.map((c) => c.name), ['韩萧'])
})

test('资产提取：九字段只出真人说话人，场景/道具不瞎猜', () => {
  const r = parseEpisodeDoc(EP, { order: 1, knownNames: ['海拉', '韩萧'] })
  assert.deepEqual(r.characters.map((c) => c.name), ['海拉'])
  assert.equal(r.scenes.length, 0)
  assert.equal(r.props.length, 0)
})

test('资产提取：九字段没卡名时不把语气注解当人名', () => {
  const text = `### SH01 ｜ 0:00–0:05 ｜ 5.0s ｜ 近景 · 固定

【声音】对白（破音）：「二十四号……活过来了！」
`
  const r = parseEpisodeDoc(text, { order: 1 })
  assert.equal(r.characters.length, 0)
})

console.log(`\n${passed} passed${process.exitCode ? ' / 有失败' : ', 0 failed'}`)
