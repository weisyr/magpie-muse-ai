import assert from "node:assert"
import { MuseAiPlugin } from "../index.mjs"
import { bridgeInstructions, detectClient } from "../lib/bridge.mjs"

const auth = { accountId: "a@b.c", refresh: JSON.stringify({ v:1, cookies:{hatch_sess:"x"}, cookieExpires:{}, email:"a@b.c" }) }
const tool = (name, params={}) => ({ type:"function", function:{ name, description:name+" desc",
  parameters:{ type:"object", properties:Object.fromEntries(Object.keys(params).map(k=>[k,{type:"string"}])), required:Object.keys(params) } } })
const ETA_TOOLS = [tool("terminal",{command:""}), tool("read_image",{path:""}), tool("show_image",{path:""}), tool("generate_image",{prompt:""}), tool("read_file",{path:""})]
const OLD_TOOLS = ETA_TOOLS.filter(t=>t.function.name!=="show_image")
const png = (n=2000, fill=7) => new Uint8Array(n).fill(fill)

async function makePlugin(media) {
  const prompts = []
  const engine = { setHooks(){}, async chat(account, prompt){ prompts.push(prompt)
    return { text:"画好了，一只猫。", media, sessionId:"s1" } } }
  const plugin = await MuseAiPlugin({}, { engine, etaImageDirs: [] })
  const loader = await plugin.auth.loader(async()=>auth)
  const call = async (body) => {
    const res = await loader.fetch("https://muse.ai/v1/chat/completions",
      { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify(body) })
    return res.json()
  }
  return { call, prompts }
}
const base = (tools, messages) => ({ model:"muse-spark", stream:false, tools, messages })
const userMsg = [{role:"system",content:"运行载体：Eta phone_context"}, {role:"user",content:"画一只猫"}]
const tcOf = (r) => r.choices[0].message.tool_calls?.[0]
const argsOf = (r) => JSON.parse(tcOf(r).function.arguments)
const follow = (tools, prev, resultContent) => base(tools, [...userMsg,
  {role:"assistant", content:"", tool_calls:[tcOf(prev)]},
  {role:"tool", tool_call_id: tcOf(prev).id, content: resultContent}])

// 1. Eta v4.0.4: save (no viewer open) -> show_image with real saved path -> final
{
  const {call, prompts} = await makePlugin([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}])
  const r1 = await call(base(ETA_TOOLS, userMsg))
  assert.equal(tcOf(r1).function.name, "terminal")
  assert.ok(!argsOf(r1).command.includes("am start"), "show_image path must not open viewer")
  assert.ok(!JSON.stringify(r1).includes("不能显示"), "stale cannot-display note")
  assert.ok(!prompts[0].includes("工具桥说明"), "drawing must not inject catalogue when show_image present")
  const r2 = await call(follow(ETA_TOOLS, r1, JSON.stringify({ok:true,tool:"terminal",stdout:"saved:/storage/emulated/0/Pictures/magpie/cat-1.png"})))
  assert.equal(tcOf(r2).function.name, "show_image")
  assert.equal(argsOf(r2).path, "/storage/emulated/0/Pictures/magpie/cat-1.png")
  const r3 = await call(follow(ETA_TOOLS, r2, JSON.stringify({ok:true,tool:"show_image",count:1,user_visible:true})))
  assert.equal(r3.choices[0].finish_reason, "stop")
  assert.ok(!r3.choices[0].message.content.includes("图片已显示在对话里"), "success footnote must be gone")
  console.log("1 show_image happy path ok")
}
// 2. Old Eta (no show_image): save+open, generate_image forcing stays
{
  const {call, prompts} = await makePlugin([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}])
  const r1 = await call(base(OLD_TOOLS, userMsg))
  assert.equal(tcOf(r1).function.name, "terminal")
  assert.ok(argsOf(r1).command.includes("am start"), "old Eta keeps viewer open")
  assert.ok(prompts[0].includes("必须调用 generate_image"), "old Eta keeps generate_image route")
  const r2 = await call(follow(OLD_TOOLS, r1, "saved:/storage/emulated/0/Download/magpie/cat-1.png\nopened:ok"))
  assert.ok(!r2.choices[0].message.content.includes("并打开查看"), "success footnote must be gone")
  console.log("2 old Eta fallback ok")
}
// 3. show_image fails: reply + saved note survive
{
  const {call} = await makePlugin([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}])
  const r1 = await call(base(ETA_TOOLS, userMsg))
  const r2 = await call(follow(ETA_TOOLS, r1, "saved:/storage/emulated/0/Download/magpie/cat-1.png\nopened:ok"))
  const r3 = await call(follow(ETA_TOOLS, r2, JSON.stringify({ok:false,code:"IMAGE_UNSUPPORTED",message:"x"})))
  assert.ok(!r3.choices[0].message.content.includes("画好了"), "final summary must not duplicate reply text")
  assert.ok(r3.choices[0].message.content.includes("展示失败，已存到手机"))
  console.log("3 show failure ok")
}
// 4. Two images: save/show/save/show
{
  const {call} = await makePlugin([
    {kind:"image",mime:"image/png",filename:"a.png",data:png(1500,1)},
    {kind:"image",mime:"image/jpeg",filename:"b.jpg",data:png(1500,2)}])
  let r = await call(base(ETA_TOOLS, userMsg)); const seq=[tcOf(r).function.name]
  r = await call(follow(ETA_TOOLS, r, "saved:/storage/emulated/0/Download/magpie/a-1.png")); seq.push(tcOf(r).function.name)
  r = await call(follow(ETA_TOOLS, r, JSON.stringify({ok:true}))); seq.push(tcOf(r).function.name)
  r = await call(follow(ETA_TOOLS, r, "saved:/storage/emulated/0/Download/magpie/b-1.jpg")); seq.push(tcOf(r).function.name)
  r = await call(follow(ETA_TOOLS, r, JSON.stringify({ok:true})))
  assert.deepEqual(seq, ["terminal","show_image","terminal","show_image"])
  assert.ok(!r.choices[0].message.content.includes("a-1.png"), "no saved paths in final summary")
  console.log("4 two images ok")
}
// 5. Video with show_image: viewer open kept, no show_image call
{
  const {call} = await makePlugin([{kind:"video",mime:"video/mp4",filename:"v.mp4",data:png(3000,3)}])
  const r1 = await call(base(ETA_TOOLS, [{role:"system",content:"运行载体：Eta"}, {role:"user",content:"生成视频"}]))
  assert.ok(argsOf(r1).command.includes("am start"))
  const r2 = await call(follow(ETA_TOOLS, r1, "saved:/storage/emulated/0/Download/magpie/v-1.mp4"))
  assert.equal(r2.choices[0].finish_reason, "stop")
  console.log("5 video ok")
}
// 6. bridge instructions + detection
{
  const declared = ETA_TOOLS.map(t=>({name:t.function.name, description:"d", params:[{name:"path",required:true}]}))
  const txt = bridgeInstructions(declared, "eta")
  assert.ok(txt.includes("show_image 显示在 Eta 对话里"))
  assert.ok(txt.includes("只在用户明确指定用 Eta 生图时"))
  assert.ok(!txt.includes("必须调用 generate_image"))
  assert.equal(detectClient([{name:"terminal"},{name:"show_image"}], []), "eta")
  console.log("6 instructions/detect ok")
}
console.log("ALL PASS")
// 7. Large image chunked save then show
{
  const {call} = await makePlugin([{kind:"image",mime:"image/png",filename:"big.png",data:png(60000,9)}])
  let r = await call(base(ETA_TOOLS, userMsg)); let steps=0
  while (tcOf(r)?.function.name === "terminal" && steps++ < 10) {
    const cmd = argsOf(r).command
    const saved = cmd.includes("saved:") || cmd.includes("base64 -d")
    r = await call(follow(ETA_TOOLS, r, saved ? "saved:/storage/emulated/0/Download/magpie/big-1.png" : "chunk ok"))
  }
  assert.equal(tcOf(r).function.name, "show_image", "after chunks, show_image")
  console.log("7 chunked large image ok, terminal steps:", steps)
}
