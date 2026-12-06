// 分镜卡渲染回归：从 client.js 切出 P15 分组逻辑，用假 h() 跑一遍结构断言。
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')

const START = '      // P15：九字段剧本按 SH 归组'
const END = '      const renderRevampReading = () => {'
const startAt = source.indexOf(START)
const endAt = source.indexOf(END)
if (startAt < 0 || endAt < 0 || endAt < startAt) {
  console.error('[x] 找不到分镜卡渲染段（client.js 结构变了，请同步本测试的切分标记）')
  process.exit(1)
}
const slice = source.slice(startAt, endAt)

let passed = 0
let failed = 0
function check(name, ok, extra) {
  if (ok) { passed += 1; console.log('  ✓ ' + name) } else { failed += 1; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')) }
}

const SCRIPT = [
  '# 第001集 初生',
  '',
  '## S01 ｜ 0:00–0:54 ｜ 冷白实验室',
  '',
  '### SH01 ｜ 0:00–0:03 ｜ 3.0s ｜ 远景 · 平视 · 固定',
  '',
  '【动作】台车停在中央，输液泵屏幕亮着。',
  '',
  '【表情】看不出表情。',
  '',
  '【视线】落在天花板上。',
  '',
  '【呼吸】浅、快。',
  '',
  '【声音-对白（林维贤）】「瓦尔基里刺激大脑。」',
  '',
  '### SH02 ｜ 0:03–0:07 ｜ 4.0s ｜ 近景 · 斜俯45° · 缓推',
  '',
  '【动作】右前臂内侧留置针。',
  '',
  '【表情】眉心收紧。',
].join('\n')

function buildScene(text) {
  return {
    no: 'S01',
    blocks: text.split('\n').filter((line) => line.trim()).map((raw) => ({ raw, type: raw.startsWith('###') ? 'heading' : 'action', line: 1 })),
  }
}

const h = (tag, props, ...kids) => ({ tag, props: props || {}, kids: kids.flat(Infinity).filter((kid) => kid !== null && kid !== undefined && kid !== false) })
const ctx = {
  h,
  episodeText: SCRIPT,
  renderRevampBlock: (scene, block) => h('span', { 'data-line': String(block.line) }, block.raw),
}
const factory = new Function(
  'h', 'episodeText', 'renderRevampBlock',
  slice + '\nreturn { renderRevampBlockList, p15IsNineField }',
)
const { renderRevampBlockList, p15IsNineField } = factory(h, ctx.episodeText, ctx.renderRevampBlock)

check('识别九字段剧本', p15IsNineField() === true)

const scene = buildScene(SCRIPT)
const nodes = renderRevampBlockList(scene, 0)
const cards = nodes.filter((node) => node && node.props && node.props['data-shot-card'])
check('按 SH 切成 2 张卡', cards.length === 2, 'actual=' + cards.length)
check('第一张卡号 SH01', cards[0] && cards[0].props['data-shot-card'] === 'SH01')
check('第二张卡号 SH02', cards[1] && cards[1].props['data-shot-card'] === 'SH02')

const rowsOf = (card) => card.kids.filter((kid) => kid && kid.props && kid.props['data-shot-field']).map((kid) => kid.props['data-shot-field'])
check('SH01 字段行齐全（动作/表情/视线/呼吸/声音-对白）', JSON.stringify(rowsOf(cards[0])) === JSON.stringify(['动作', '表情', '视线', '呼吸', '声音-对白']), JSON.stringify(rowsOf(cards[0])))
check('SH02 字段行齐全（动作/表情）', JSON.stringify(rowsOf(cards[1])) === JSON.stringify(['动作', '表情']), JSON.stringify(rowsOf(cards[1])))

const headOf = (card) => card.kids[0]
check('卡片头含时间码与时长', String(JSON.stringify(headOf(cards[0]))).includes('0:00–0:03') && String(JSON.stringify(headOf(cards[0]))).includes('3.0s'))
check('卡片头含景别机位运镜', String(JSON.stringify(headOf(cards[0]))).includes('远景 · 平视 · 固定'))

// 非九字段剧本：退回逐行渲染，不产生卡片
const plainFactory = new Function('h', 'episodeText', 'renderRevampBlock', slice + '\nreturn { renderRevampBlockList }')
const plain = plainFactory(h, '## 场景 1：内景 - 当铺 - 夜\n\n林越：这钱，我三天还你。', ctx.renderRevampBlock)
const plainNodes = plain.renderRevampBlockList(buildScene('## 场景 1：内景 - 当铺 - 夜\n\n林越：这钱，我三天还你。'), 0)
check('老格式不产生卡片', plainNodes.every((node) => !(node && node.props && node.props['data-shot-card'])))
check('老格式逐行仍在', plainNodes.length === 2, 'actual=' + plainNodes.length)

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
