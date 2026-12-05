// 分段/VSC 视图的场次解析冒烟测试。
// client.js 是浏览器模块（顶层用到 h()/window），Node 里不能直接 import；
// 这里从产物里切出「场次解析」那一段（SCENE_RE … sceneCache）在沙盒里执行，
// 保证测的是**真正发布出去的代码**，而不是复制一份正则。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(here, '..', 'client.js')
const source = fs.readFileSync(clientPath, 'utf8')

const START = '    const SCENE_RE = '
const END_START = '\n    const sceneCache = '
const startAt = source.indexOf(START)
const endStartAt = source.indexOf(END_START)
const endLineEnd = endStartAt < 0 ? -1 : source.indexOf('\n', endStartAt + 1)
if (startAt < 0 || endStartAt < 0 || endLineEnd < 0 || endStartAt < startAt) {
  console.error('[x] 找不到场次解析段（client.js 结构变了，请同步本测试的切分标记）')
  process.exit(1)
}
const slice = source.slice(startAt, endLineEnd)
const factory = new Function(`${slice}\nreturn { parseEpisodeScenes }`)
const { parseEpisodeScenes } = factory()

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) {
    passed += 1
    console.log(`  ✓ ${name}`)
  } else {
    failed += 1
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// 1) 九字段：`## S01 ｜ 0:00–0:54 ｜ 冷白实验室`
const nine = [
  '## S01 ｜ 0:00–0:54 ｜ 冷白实验室',
  '### SH01 ｜ 0:00–0:05 ｜ 5.0s ｜ 中景 · 平视 · 固定',
  '【场景与人数】冷白实验室，两人',
  '【声音-台词】对白（韩萧）：「醒了？」｜音效：心电监护哔——',
  '---',
  '## S02 ｜ 0:54–1:20 ｜ 走廊',
  '【声音-台词】独白：「我是谁」｜对白（海拉）：「二十四号。」',
].join('\r\n')
const nineScenes = parseEpisodeScenes(nine)
check('九字段识别出 2 场', nineScenes.length === 2, `实际 ${nineScenes.length}`)
check('场次号取 S01', nineScenes[0] && nineScenes[0].no === 'S01', nineScenes[0] && nineScenes[0].no)
check('地点取第三段', nineScenes[0] && nineScenes[0].location === '冷白实验室', nineScenes[0] && nineScenes[0].location)
check('时间码取第二段', nineScenes[0] && nineScenes[0].time === '0:00–0:54', nineScenes[0] && nineScenes[0].time)
check('标记 nineField', nineScenes[0] && nineScenes[0].nineField === true)
check('说话人只认括号里的名字', nineScenes[0] && nineScenes[0].characters.join(',') === '韩萧', nineScenes[0] && nineScenes[0].characters.join(','))
check('独白不进人物表', nineScenes[1] && nineScenes[1].characters.join(',') === '海拉', nineScenes[1] && nineScenes[1].characters.join(','))
check('台次数按声音行计', nineScenes[1] && nineScenes[1].dialogueCount === 1, nineScenes[1] && String(nineScenes[1].dialogueCount))

// 2) 老格式回归：`## 场景 3：内景 - 实验室 - 夜`
const old = ['## 场景 3：内景 - 实验室 - 夜', '韩萧：这是哪。', '音效：滴滴'].join('\n')
const oldScenes = parseEpisodeScenes(old)
check('老格式仍识别', oldScenes.length === 1, `实际 ${oldScenes.length}`)
check('老格式 no 取数字', oldScenes[0] && oldScenes[0].no === '3', oldScenes[0] && oldScenes[0].no)
check('老格式 interior=true', oldScenes[0] && oldScenes[0].interior === true)
check('老格式 location/time', oldScenes[0] && oldScenes[0].location === '实验室' && oldScenes[0].time === '夜')
check('老格式说话人', oldScenes[0] && oldScenes[0].characters.join(',') === '韩萧', oldScenes[0] && oldScenes[0].characters.join(','))

// 3) 九字段场次里只认【声音】行：老式 `名字：台词` 一律不当台词
//    （本格式里的 `表演：气声…`、`姓名: 韩萧` 都是键值行，放开会造出假角色）
const mixed = ['## S01 ｜ 0:00–0:10 ｜ 实验室', '海拉：退后。', '【声音-台词】对白（林维贤）：「别动。」'].join('\n')
const mixedScenes = parseEpisodeScenes(mixed)
check('九字段只认【声音】说话人', mixedScenes[0] && mixedScenes[0].characters.join(',') === '林维贤', mixedScenes[0] && mixedScenes[0].characters.join(','))
check('九字段里老写法不计台词', mixedScenes[0] && mixedScenes[0].dialogueCount === 1, mixedScenes[0] && String(mixedScenes[0].dialogueCount))

// 4) 真实剧本（存在才算）
const ep1 = 'E:/AI漫剧/AI短剧/超神机械师/分集剧本/第001集.md'
if (fs.existsSync(ep1)) {
  const text = fs.readFileSync(ep1, 'utf8')
  const scenes = parseEpisodeScenes(text)
  const totalShots = (text.match(/^###\s*SH\d+/gm) || []).length
  check('第001集识别出 6 场', scenes.length === 6, `实际 ${scenes.length}`)
  check('每场都有场次号与地点', scenes.every((s) => s.no && s.location))
  check('人物非空且不含语气注解', scenes.every((s) => s.characters.every((n) => !['破音', '气声', '独白', '未标注'].includes(n))))
  const names = [...new Set(scenes.flatMap((s) => s.characters))]
  check('人物只落在真实角色名', names.every((n) => ['韩萧', '海拉', '林维贤'].includes(n)), names.join(','))
  check('镜头数与文本一致', totalShots === 53, String(totalShots))
} else {
  console.log('  - 跳过真实剧本用例（文件不存在）')
}

console.log(`\n结果：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
