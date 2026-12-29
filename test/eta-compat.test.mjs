import assert from "node:assert"
import fs from "node:fs"; import os from "node:os"; import path from "node:path"
import { MuseAiPlugin } from "../index.mjs"
import { bridgeInstructions, parseToolBlock, allowedTools } from "../lib/bridge.mjs"
import { extractPureTurn } from "../lib/pure.mjs"
const auth = { accountId:"a@b.c", refresh: JSON.stringify({v:1,cookies:{hatch_sess:"x"},cookieExpires:{},email:"a@b.c"}) }
const tool=(name,params={},extra={})=>({type:"function",function:{name,description:name+" 说明",parameters:{type:"object",properties:Object.fromEntries(Object.entries(params).map(([k,v])=>[k,v])),required:Object.keys(params)}},...extra})
const S={type:"string"}
const ETA=[tool("terminal",{command:S}),tool("write_file",{path:S,content:S}),tool("read_file",{path:S}),
  tool("show_image",{path:S}),tool("scheduled_tasks",{action:{type:"string",enum:["create","list"]}}),
  tool("calendar",{action:{type:"string",enum:["create","delete"]}}),
  tool("subagent",{prompt:S}),tool("mcp_abc_magpie-image__generate_image_xyz",{prompt:S}),
  tool("mcp_other_weather__get",{city:S})]
const png=(n=2000,f=7)=>new Uint8Array(n).fill(f)
async function make(replies,opts={}){
  const prompts=[]; let i=0
  const engine={setHooks(){},async chat(a,p){prompts.push(p)
    const r=replies[Math.min(i++,replies.length-1)]
    return typeof r==="string"?{text:r,sessionId:"s1"}:{sessionId:"s1",...r}}}
  const plugin=await MuseAiPlugin({},{engine,etaImageDirs:[],...opts})
  const loader=await plugin.auth.loader(async()=>auth)
  const call=async body=>{const r=await loader.fetch("https://muse.ai/v1/chat/completions",
    {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});return r.json()}
  return{call,prompts}}
const base=(tools,messages)=>({model:"muse-spark",stream:false,tools,messages})
const sys={role:"system",content:"运行载体：Eta phone_context"}
const tc=r=>r.choices[0].message.tool_calls?.[0]
const follow=(tools,msgs,prev,res)=>base(tools,[...msgs,
  {role:"assistant",content:"",tool_calls:[tc(prev)]},
  {role:"tool",tool_call_id:tc(prev).id,content:res}])

// 1 catalogue once per conversation + recursive tools excluded
{const{call,prompts}=await make(["好的【交付完成】","好的【交付完成】"])
 const m1=[sys,{role:"user",content:"帮我看下手机里的文件"}]
 let r=await call(base(ETA,m1))
 assert.ok(prompts[0].includes("工具桥说明"),"first work turn injects catalogue")
 assert.ok(!prompts[0].includes("mcp_abc_magpie"),"magpie MCP excluded")
 assert.ok(!prompts[0].includes("- subagent("),"subagent excluded")
 assert.ok(prompts[0].includes("mcp_other_weather"),"other MCP kept")
 const m2=[...m1,{role:"assistant",content:"好的"},{role:"user",content:"再看下另一个文件"}]
 r=await call(base(ETA,m2))
 assert.ok(!prompts[1].includes("可用工具（*为必填"),"second work turn must not re-inject catalogue")
 assert.ok(prompts[1].includes("提醒：你正在 Eta"),"second turn gets short reminder")
 assert.ok(prompts[1].length<prompts[0].length/2,"reminder much shorter")
 console.log("1 catalogue once ok",prompts[0].length,"->",prompts[1].length)}

// 2 dangerous guard: natural phrasing passes, unrelated blocked, continuation judged on original words
{const fence='```eta-tool\n{"tool":"scheduled_tasks","args":{"action":"create"}}\n```'
 const{call}=await make([fence])
 let r=await call(base(ETA,[sys,{role:"user",content:"每天早上提醒我喝水"}]))
 assert.equal(tc(r)?.function.name,"scheduled_tasks","natural phrasing allowed")
 const{call:call2}=await make([fence])
 r=await call2(base(ETA,[sys,{role:"user",content:"帮我看下手机里的文件"}]))
 assert.ok(!tc(r),"unrelated words must not execute scheduled_tasks")
 const read='```eta-tool\n{"tool":"read_file","args":{"path":"/x"}}\n```'
 const{call:call3}=await make([read,fence])
 const msgs=[sys,{role:"user",content:"每天早上提醒我喝水，先看下文件"}]
 r=await call3(base(ETA,msgs)); assert.equal(tc(r)?.function.name,"read_file")
 r=await call3(follow(ETA,msgs,r,JSON.stringify({ok:true,content:"x"})))
 assert.equal(tc(r)?.function.name,"scheduled_tasks","continuation uses original words")
 console.log("2 dangerous guard ok")}

// 3 enum validation
{const fence='```eta-tool\n{"tool":"calendar","args":{"action":"bogus"}}\n```'
 const{call}=await make([fence])
 const r=await call(base(ETA,[sys,{role:"user",content:"删除明天的日程"}]))
 assert.ok(!tc(r),"invalid enum not executed"); console.log("3 enum validation ok")}

// 4 no terminal: direct + show_image still works; direct refused -> honest note, no tool call
{const dir=fs.mkdtempSync(path.join(os.tmpdir(),"eta1314-"))
 const tools=ETA.filter(t=>!["terminal","write_file"].includes(t.function.name))
 const{call}=await make([{text:"画好了。",media:[{kind:"image",mime:"image/png",filename:"cat.png",data:png()}]}],{etaImageDirs:[dir]})
 let r=await call(base(tools,[sys,{role:"user",content:"画一只猫"}]))
 assert.equal(tc(r)?.function.name,"show_image","no terminal still shows")
 const blocker=path.join(os.tmpdir(),"eta1314-blocker"); fs.writeFileSync(blocker,"x")
 const{call:call2}=await make([{text:"画好了。",media:[{kind:"image",mime:"image/png",filename:"cat.png",data:png()}]}],
   {etaImageDirs:[path.join(blocker,"magpie")]})
 r=await call2(base(tools,[sys,{role:"user",content:"画一只猫"}]))
 assert.ok(!tc(r)); assert.ok(r.choices[0].message.content.includes("没能存到手机"))
 fs.rmSync(dir,{recursive:true,force:true}); fs.rmSync(blocker,{force:true})
 console.log("4 no-terminal delivery ok")}

// 5 oversize image with direct save: shown from disk, no 未传回 lie
{const dir=fs.mkdtempSync(path.join(os.tmpdir(),"eta1314-"))
 const{call}=await make([{text:"画好了。",media:[{kind:"image",mime:"image/png",filename:"big.png",data:png(2500000,3)}]}],{etaImageDirs:[dir]})
 const r=await call(base(ETA,[sys,{role:"user",content:"画一张大图"}]))
 assert.equal(tc(r)?.function.name,"show_image")
 assert.ok(!JSON.stringify(r).includes("未传回"))
 fs.rmSync(dir,{recursive:true,force:true}); console.log("5 oversize direct ok")}

// 6 file artifact: saved to disk, summary path, no base64 in text
{const dir=fs.mkdtempSync(path.join(os.tmpdir(),"eta1314-"))
 const{call}=await make([{text:"打包好了。",media:[{kind:"file",mime:"application/zip",filename:"pack.zip",data:png(5000,4)}]}],{etaImageDirs:[dir]})
 const r=await call(base(ETA,[sys,{role:"user",content:"把文件打包给我"}]))
 assert.ok(!tc(r),"file needs no tool call when direct-saved")
 const text=r.choices[0].message.content
 assert.ok(text.includes("文件已存到手机")&&text.includes("pack.zip"),text)
 assert.ok(!text.includes("data:application"),"no base64 download link")
 assert.ok(fs.readdirSync(dir).some(f=>f.endsWith("pack.zip")))
 fs.rmSync(dir,{recursive:true,force:true}); console.log("6 file delivery ok")}

// 7 svg extension
{const{call}=await make([{text:"画好了。",media:[{kind:"image",mime:"image/svg+xml",filename:"icon.svg",
   data:new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>")}]}])
 const r=await call(base(ETA,[sys,{role:"user",content:"画个图标"}]))
 const args=JSON.parse(tc(r).function.arguments)
 assert.ok(args.path.endsWith(".svg.b64"),args.path); console.log("7 svg ext ok")}

// 8 successful terminal result containing 失败 is not a failure
{const tools=ETA.filter(t=>t.function.name!=="write_file")
 const{call}=await make([{text:"画好了。",media:[{kind:"image",mime:"image/png",filename:"cat.png",data:png()}]}])
 const msgs=[sys,{role:"user",content:"画一只猫"}]
 let r=await call(base(tools,msgs)); assert.equal(tc(r)?.function.name,"terminal")
 r=await call(follow(tools,msgs,r,JSON.stringify({ok:true,exit_code:0,
   stdout:"失败重试后 saved:/storage/emulated/0/Pictures/Magpie/cat-1.png"})))
 assert.equal(tc(r)?.function.name,"show_image"); console.log("8 result parsing ok")}

// 9 fence with nested ``` in args
{const text='```eta-tool\n{"tool":"terminal","args":{"command":"echo ```hi```"}}\n```'
 const parsed=parseToolBlock(text,"eta",[{name:"terminal"}])
 assert.equal(parsed?.tool,"terminal"); assert.ok(parsed.args.command.includes("```hi```"))
 console.log("9 nested fence ok")}

// 10 param types in catalogue
{const txt=bridgeInstructions([{name:"calendar",description:"日历",params:[
   {name:"action",required:true,enum:["create","delete"]},
   {name:"events",type:"array",itemType:"object"},
   {name:"opts",type:"object",keys:["tz","remind"]}]}],"eta")
 assert.ok(txt.includes("events:array<object>"),txt.slice(0,400))
 assert.ok(txt.includes("opts:object{tz,remind}"))
 console.log("10 param types ok")}

// 11 attachment degrade: 5 images -> 4 refs + note, no throw
{const img={type:"image_url",image_url:{url:"data:image/png;base64,"+Buffer.from(png(100)).toString("base64")}}
 const turn=extractPureTurn([{role:"user",content:[{type:"text",text:"看这些图"},img,img,img,img,img]}],"eta")
 assert.equal(turn.refs.length,4); assert.ok(turn.prompt.includes("未发送"))
 console.log("11 attachment degrade ok")}

// 12 boxed footnotes gone in DSH + Eta; media-missing note gone
{const dir=fs.mkdtempSync(path.join(os.tmpdir(),"eta1315-"))
 const{call}=await make([{text:"画好了。",media:[{kind:"image",mime:"image/png",filename:"cat.png",data:png()}]}],
   {mediaDirs:{image:dir,video:dir,file:dir}})
 let r=await call(base([tool("write",{file_path:S,content:S}),tool("present",{files:{type:"array"}})],
   [{role:"system",content:"DSH Go"},{role:"user",content:"画一只猫"}]))
 assert.ok(!JSON.stringify(r).includes("（已存到"),"DSH saved-path footnote gone")
 const{call:call2}=await make([{text:"分析完了，图片交付没问题。",media:[],mediaMissing:true}])
 r=await call2(base(ETA,[sys,{role:"user",content:"看下图片交付有什么问题"}]))
 assert.ok(!r.choices[0].message.content.includes("没能从对话记录里取到产物"),"Eta media-missing note gone")
 const{call:call3}=await make([{text:"分析完了。",media:[],mediaMissing:true}])
 r=await call3(base([tool("write",{file_path:S,content:S}),tool("present",{files:{type:"array"}})],
   [{role:"system",content:"DSH Go"},{role:"user",content:"看下图片交付"}]))
 assert.ok(!JSON.stringify(r).includes("没能从对话记录里取到产物"),"DSH media-missing note gone")
 fs.rmSync(dir,{recursive:true,force:true}); console.log("12 footnotes gone ok")}
console.log("1314 ALL PASS")
