import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readArchive, summarizeStudent, prePostGain, computePilotStats } from '../scripts/pilot-stats.mjs'

const DAY = 86400000
const NOW = new Date('2026-12-15T12:00:00')
const iso = (d) => new Date(d).toISOString()

function makeArchive({ captureMs = [10000, 20000], due = 4, done = 3, attr = 2, confirmed = 1, attemptDays = [0, 4] } = {}) {
  const start = new Date('2026-12-08T09:00:00').getTime()
  return {
    schemaVersion: 2,
    data: {
      problems: captureMs.map((ms, i) => ({ id: i + 1, createdAt: start + i * 1000, captureMs: ms, status: 'active' })),
      attributions: Array.from({ length: attr }, (_, i) => ({ id: i + 1, problemId: i + 1, confirmed: i < confirmed })),
      knowledgePoints: [],
      reviews: Array.from({ length: due }, (_, i) => ({
        id: i + 1, problemId: 1, dueDate: iso(start + i * DAY), status: i < done ? 'done' : 'pending'
      })),
      attempts: attemptDays.map((d, i) => ({ id: i + 1, reviewId: 1, correct: i % 2 === 0, createdAt: iso(start + d * DAY) }))
    }
  }
}

test('readArchive：容忍缺表与非法输入', () => {
  const a = readArchive('{"data":{"problems":[{"id":1}]}}')
  assert.equal(a.problems.length, 1)
  assert.deepEqual(a.attempts, [])
  assert.deepEqual(readArchive({}).problems, [])
})

test('summarizeStudent：到期排期/确认数/耗时/留存锚点', () => {
  const s = summarizeStudent(readArchive(makeArchive()), { now: NOW, startDate: new Date('2026-12-08T00:00:00') })
  assert.equal(s.problems, 2)
  assert.equal(s.dueReviews, 4) // 12.8~12.11 都早于 12.15
  assert.equal(s.doneReviews, 3)
  assert.equal(s.attributions, 2)
  assert.equal(s.confirmed, 1)
  assert.deepEqual(s.captureMs, [10000, 20000])
  assert.equal(s.retained, true) // attemptDays=[0,4] → 12.12 落在第4-7天窗口
})

test('首周留存：第 4-7 天窗口判定', () => {
  // 锚点 12.8，窗口 12.11 零点 ~ 12.15 零点（第4~7天）
  const start = new Date('2026-12-08T00:00:00')
  const inWindow = readArchive(makeArchive({ attemptDays: [3] })) // 12.11 → 第4天 ✓
  const outWindow = readArchive(makeArchive({ attemptDays: [1] })) // 12.9 → 第2天 ✗
  assert.equal(summarizeStudent(inWindow, { now: NOW, startDate: start }).retained, true)
  assert.equal(summarizeStudent(outWindow, { now: NOW, startDate: start }).retained, false)
})

test('prePostGain：只统计前测薄弱(<60%)且后测有数据的点', () => {
  const pre = { points: [
    { name: '移项', accuracy: 0.4 },
    { name: '去括号', accuracy: 0.5 },
    { name: '平方差公式', accuracy: 0.9 } // 不薄弱，不计
  ] }
  const post = { points: [
    { name: '移项', accuracy: 0.8 },
    { name: '去括号', accuracy: 70 }, // 0~100 自动识别
    { name: '平方差公式', accuracy: 0.95 }
  ] }
  const g = prePostGain(pre, post)
  assert.equal(g.weakCount, 2)
  assert.equal(g.matched, 2)
  assert.equal(g.preAvg, 45)
  assert.equal(g.postAvg, 75)
  assert.equal(g.gainPoints, 30)
})

test('prePostGain：后测缺数据时不硬算', () => {
  const g = prePostGain({ points: [{ name: '移项', accuracy: 0.3 }] }, { points: [] })
  assert.equal(g.weakCount, 1)
  assert.equal(g.matched, 0)
  assert.equal(g.gainPoints, null)
})

test('computePilotStats：多学生汇总五指标', () => {
  const a1 = makeArchive({ captureMs: [10000, 20000], due: 4, done: 3, attr: 2, confirmed: 1, attemptDays: [0, 4] })
  const a2 = makeArchive({ captureMs: [30000], due: 2, done: 2, attr: 1, confirmed: 1, attemptDays: [0] })
  const stats = computePilotStats([readArchive(a1), readArchive(a2)], {
    now: NOW,
    startDate: new Date('2026-12-08T00:00:00'),
    pre: { points: [{ name: '移项', accuracy: 0.4 }] },
    post: { points: [{ name: '移项', accuracy: 0.8 }] }
  })
  assert.equal(stats.students, 2)
  assert.equal(stats.totalProblems, 3)
  assert.equal(stats.completionRate, 83.3) // 5/6
  assert.equal(stats.attributionConfirmRate, 66.7) // 2/3
  assert.equal(stats.firstWeekRetention, 50) // 只有 a1 在第4-7天有作答
  assert.equal(stats.captureMedianSeconds, 20) // [10,20,30] 中位 20
  assert.equal(stats.struggleGain.gainPoints, 40)
})

test('computePilotStats：空数据不崩、给 null', () => {
  const stats = computePilotStats([readArchive({})], { now: NOW })
  assert.equal(stats.students, 1)
  assert.equal(stats.completionRate, null)
  assert.equal(stats.attributionConfirmRate, null)
  assert.equal(stats.captureMedianSeconds, null)
  assert.equal(stats.struggleGain, null)
})
