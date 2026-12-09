/**
 * 试点统计脚本（V7 表 9 五指标）——纯增量工具，不改任何应用代码。
 *
 * 用法：
 *   node scripts/pilot-stats.mjs 学生1.json 学生2.json ... [--start 2026-12-08] [--pre 前测.json] [--post 后测.json] [--json]
 *
 * 输入：学生从「档案 → 导出档案」得到的 JSON（不含姓名学号，一人一份）。
 * 输出：五个试点指标 + 基础量，--json 时输出机器可读结果（供材料回填）。
 *
 * 指标口径（与 V7 表 9 对齐）：
 *   1 薄弱点掌握率（主指标）：需要 --pre/--post 单元卷数据；前测正确率 <60% 的知识点记为薄弱，
 *     主指标 = 这些薄弱点后测平均正确率 − 前测平均正确率（百分点）。
 *   2 计划完成率：已到期排期中 status=done 的占比。
 *   3 归因确认率：confirmed=true 的归因记录 / 全部归因记录（每条记录对应一次 AI 提议）。
 *   4 首周留存：进班后第 4—7 天仍有作答记录的学生占比（--start 缺省时用各生首次活动日）。
 *   5 单题录入耗时：problems.captureMs 的中位数（秒）。
 *
 * 前后测文件格式：{ "points": [ { "name": "移项与合并同类项", "accuracy": 0.4 }, ... ] }
 * accuracy 支持 0~1 或 0~100（自动识别）；按知识点名匹配（去空白、忽略大小写）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DAY = 86400000
const WEAK_THRESHOLD = 0.6

const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase()
const toDate = (v) => {
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}
const pct = (x) => Math.round(x * 1000) / 10

function median(nums) {
  if (!nums.length) return null
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function startOfDay(d) {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x
}

/** 读一份导出档案，容忍缺表 */
export function readArchive(json) {
  const a = typeof json === 'string' ? JSON.parse(json) : json
  const d = a?.data || {}
  return {
    problems: Array.isArray(d.problems) ? d.problems : [],
    attributions: Array.isArray(d.attributions) ? d.attributions : [],
    knowledgePoints: Array.isArray(d.knowledgePoints) ? d.knowledgePoints : [],
    reviews: Array.isArray(d.reviews) ? d.reviews : [],
    attempts: Array.isArray(d.attempts) ? d.attempts : []
  }
}

/** 单个学生的汇总 */
export function summarizeStudent(archive, { now = new Date(), startDate = null } = {}) {
  const { problems, attributions, reviews, attempts } = archive
  const todayEnd = startOfDay(now).getTime() + DAY - 1

  const dueReviews = reviews.filter((r) => {
    const d = toDate(r.dueDate)
    return d && d.getTime() <= todayEnd
  })
  const doneReviews = dueReviews.filter((r) => r.status === 'done')

  const confirmed = attributions.filter((a) => a.confirmed === true).length

  const captureMs = problems
    .map((p) => p.captureMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)

  // 首周留存锚点：统一进班日优先，否则该生首次活动日
  const activityDates = [
    ...attempts.map((a) => toDate(a.createdAt)),
    ...problems.map((p) => toDate(p.createdAt))
  ].filter(Boolean)
  const anchor = startDate ? startOfDay(startDate) : activityDates.length ? startOfDay(new Date(Math.min(...activityDates.map((d) => d.getTime())))) : null
  let retained = false
  if (anchor) {
    const lo = anchor.getTime() + 3 * DAY // 第 4 天零点
    const hi = anchor.getTime() + 7 * DAY // 第 7 天结束
    retained = attempts.some((a) => {
      const d = toDate(a.createdAt)
      return d && d.getTime() >= lo && d.getTime() < hi
    })
  }

  return {
    problems: problems.length,
    dueReviews: dueReviews.length,
    doneReviews: doneReviews.length,
    attributions: attributions.length,
    confirmed,
    captureMs,
    attempts: attempts.length,
    retained,
    hasAnchor: !!anchor
  }
}

/** 前后测：薄弱点（前测 <60%）的后测提升 */
export function prePostGain(pre, post, { threshold = WEAK_THRESHOLD } = {}) {
  const toAcc = (v) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return null
    return n > 1 ? n / 100 : n
  }
  const preMap = new Map()
  for (const p of pre?.points || []) {
    const acc = toAcc(p.accuracy)
    if (acc != null) preMap.set(norm(p.name), acc)
  }
  const postMap = new Map()
  for (const p of post?.points || []) {
    const acc = toAcc(p.accuracy)
    if (acc != null) postMap.set(norm(p.name), acc)
  }
  const weak = [...preMap.entries()].filter(([, acc]) => acc < threshold)
  const pairs = weak
    .map(([name, preAcc]) => ({ name, pre: preAcc, post: postMap.get(name) }))
    .filter((p) => p.post != null)
  if (!pairs.length) return { weakCount: weak.length, matched: 0, preAvg: null, postAvg: null, gainPoints: null }
  const preAvg = pairs.reduce((s, p) => s + p.pre, 0) / pairs.length
  const postAvg = pairs.reduce((s, p) => s + p.post, 0) / pairs.length
  return {
    weakCount: weak.length,
    matched: pairs.length,
    preAvg: pct(preAvg),
    postAvg: pct(postAvg),
    gainPoints: Math.round((postAvg - preAvg) * 1000) / 10
  }
}

/** 多份档案汇总成 V7 表 9 指标 */
export function computePilotStats(archives, { now = new Date(), startDate = null, pre = null, post = null } = {}) {
  const students = archives.map((a) => summarizeStudent(a, { now, startDate }))
  const n = students.length
  const sum = (f) => students.reduce((s, x) => s + f(x), 0)

  const dueTotal = sum((s) => s.dueReviews)
  const doneTotal = sum((s) => s.doneReviews)
  const attrTotal = sum((s) => s.attributions)
  const confirmedTotal = sum((s) => s.confirmed)
  const allCapture = students.flatMap((s) => s.captureMs)
  const withAnchor = students.filter((s) => s.hasAnchor)
  const medianMs = median(allCapture)

  return {
    students: n,
    totalProblems: sum((s) => s.problems),
    totalAttempts: sum((s) => s.attempts),
    completionRate: dueTotal ? pct(doneTotal / dueTotal) : null,
    attributionConfirmRate: attrTotal ? pct(confirmedTotal / attrTotal) : null,
    firstWeekRetention: withAnchor.length ? pct(students.filter((s) => s.retained).length / withAnchor.length) : null,
    captureMedianSeconds: medianMs != null ? Math.round(medianMs / 100) / 10 : null,
    captureSampleSize: allCapture.length,
    struggleGain: pre && post ? prePostGain(pre, post) : null
  }
}

// ---- CLI ----
function parseArgs(argv) {
  const files = []
  const opts = { now: new Date(), startDate: null, pre: null, post: null, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--start') opts.startDate = new Date(argv[++i] + 'T00:00:00')
    else if (a === '--pre') opts.pre = JSON.parse(readFileSync(argv[++i], 'utf8'))
    else if (a === '--post') opts.post = JSON.parse(readFileSync(argv[++i], 'utf8'))
    else if (a === '--json') opts.json = true
    else files.push(a)
  }
  return { files, opts }
}

function main() {
  const { files, opts } = parseArgs(process.argv.slice(2))
  if (!files.length) {
    console.log('用法: node scripts/pilot-stats.mjs 学生1.json 学生2.json ... [--start 2026-12-08] [--pre 前测.json --post 后测.json] [--json]')
    process.exit(1)
  }
  const archives = files.map((f) => readArchive(readFileSync(f, 'utf8')))
  const stats = computePilotStats(archives, opts)
  if (opts.json) {
    console.log(JSON.stringify(stats, null, 2))
    return
  }
  console.log('===== 错程试点统计（V7 表 9）=====')
  console.log(`学生数: ${stats.students}    录题总数: ${stats.totalProblems}    作答总数: ${stats.totalAttempts}`)
  console.log(`计划完成率: ${stats.completionRate != null ? stats.completionRate + '%' : '无到期排期'}`)
  console.log(`归因确认率: ${stats.attributionConfirmRate != null ? stats.attributionConfirmRate + '%' : '无归因记录'}`)
  console.log(`首周留存(第4-7天): ${stats.firstWeekRetention != null ? stats.firstWeekRetention + '%' : '无活动锚点'}`)
  console.log(`单题录入耗时中位数: ${stats.captureMedianSeconds != null ? stats.captureMedianSeconds + ' 秒' : '无 captureMs 数据'}（样本 ${stats.captureSampleSize}）`)
  if (stats.struggleGain) {
    const g = stats.struggleGain
    console.log(`薄弱点掌握率(主指标): 前测标记薄弱 ${g.weakCount} 个，前后测匹配 ${g.matched} 个`)
    if (g.gainPoints != null) console.log(`  薄弱点正确率: 前测 ${g.preAvg}% → 后测 ${g.postAvg}%，提升 ${g.gainPoints} 个百分点`)
    else console.log('  后测缺对应知识点数据，无法计算提升')
  } else {
    console.log('薄弱点掌握率: 未提供 --pre/--post 单元卷数据（主指标需前后测）')
  }
}

// 直接运行时才执行 CLI（被 import 测试时不跑）
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main()
}
