import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { weatherCardNote } from "../lib/pure.mjs"

const parseCard = (note) => {
  const m = /^```dsh-ui\n([\s\S]*)\n```$/.exec(note)
  assert.ok(m, "dsh-ui fence shape")
  return JSON.parse(m[1])
}

test("weather text parses into a dsh-ui card", () => {
  const note = weatherCardNote(
    "长沙明天天气",
    "明天（12月27日，周日）长沙晴天，最高 11°C、最低 -1°C，降雨概率 0%，风不大。白天有太阳还行，早晚冷，出门穿厚点。",
  )
  const view = parseCard(note)
  assert.equal(view.v, 2)
  assert.equal(view.type, "stack")
  assert.match(view.title, /长沙明天/)
  assert.match(view.title, /12\/27/)
  const metrics = view.children[0].children
  const byLabel = Object.fromEntries(metrics.map((m) => [m.label, m.value]))
  assert.equal(byLabel["最高"], "11°C")
  assert.equal(byLabel["最低"], "-1°C")
  assert.equal(byLabel["天气"], "晴天")
  assert.equal(byLabel["温差"], "12°")
  assert.equal(byLabel["降雨概率"], "0%")
})

test("range-only temperatures still build a card", () => {
  const note = weatherCardNote("今天天气怎么样", "今天多云，气温 3~9°C。")
  const view = parseCard(note)
  const byLabel = Object.fromEntries(
    view.children[0].children.map((m) => [m.label, m.value]))
  assert.equal(byLabel["最高"], "9°C")
  assert.equal(byLabel["最低"], "3°C")
})

test("too few fields means no card, nothing invented", () => {
  assert.equal(weatherCardNote("明天天气", "明天天气我帮你查一下。"), "")
  assert.equal(weatherCardNote("明天天气", "查不到。"), "")
})

test("non-weather turns get no card", () => {
  assert.equal(
    weatherCardNote("画一只喜鹊", "画好了，最高 11°C、最低 -1°C。"), "")
})

test("tool diagnostic footnotes are gone from the chat path", () => {
  const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  assert.ok(!index.includes("toolDiagnosticNote"))
  assert.ok(!index.includes("dshUiSpecNote"))
})
