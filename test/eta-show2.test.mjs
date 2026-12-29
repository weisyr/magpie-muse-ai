import assert from "node:assert"
import { MuseAiPlugin } from "../index.mjs"
import { bridgeInstructions, detectClient } from "../lib/bridge.mjs"
const auth = { accountId:"a@b.c", refresh: JSON.stringify({v:1,cookies:{hatch_sess:"x"},cookieExpires:{},email:"a@b.c"}) }
const tool=(name,params={})=>({type:"function",function:{name,description:name,parameters:{type:"object",properties:Object.fromEntries(Object.keys(params).map(k=>[k,{type:"string"}])),required:Object.keys(params)}}})
const ETA=[tool("terminal",{command:""}),tool("write_file",{path:"",content:""}),tool("read_image",{path:""}),tool("show_image",{path:""}),tool("generate_image",{prompt:""}),tool("read_file",{path:""})]
const OLD=ETA.filter(t=>t.function.name!=="show_image")
const NOWRITE=ETA.filter(t=>t.function.name!=="write_file")
const png=(n=2000,f=7)=>new Uint8Array(n).fill(f)
async function make(media,opts={}){const prompts=[];const engine={setHooks(){},async chat(a,p){prompts.push(p);return{text:"画好了，一只猫。",media,sessionId:"s1"}}}
 const plugin=await MuseAiPlugin({},{engine,etaImageDirs:[],...opts});const loader=await plugin.auth.loader(async()=>auth)
 const call=async body=>{const r=await loader.fetch("https://muse.ai/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});return r.json()}
 return{call,prompts}}
const base=(tools,messages)=>({model:"muse-spark",stream:false,tools,messages})
const user=[{role:"system",content:"运行载体：Eta phone_context"},{role:"user",content:"画一只猫"}]
const tc=r=>r.choices[0].message.tool_calls?.[0]; const args=r=>JSON.parse(tc(r).function.arguments)
const follow=(tools,prev,res)=>base(tools,[...user,{role:"assistant",content:"",tool_calls:[tc(prev)]},{role:"tool",tool_call_id:tc(prev).id,content:res}])
const writeOk=JSON.stringify({ok:true,tool:"write_file",path:"/data/data/io.github.mangi.eta/files/terminal-user/workspace/.muse-img-cat-1.png.b64",bytes_written:2668})

// 1 happy: write_file -> terminal decode (no viewer) -> show_image
{const{call,prompts}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}])
 let r=await call(base(ETA,user)); assert.equal(tc(r).function.name,"write_file"); assert.equal(args(r).append,false)
 assert.ok(!JSON.stringify(r).includes("不能显示")); assert.ok(!prompts[0].includes("工具桥说明"))
 r=await call(follow(ETA,r,writeOk)); assert.equal(tc(r).function.name,"terminal")
 assert.ok(args(r).command.includes("base64 -d")); assert.ok(!args(r).command.includes("am start"))
 assert.ok(args(r).command.includes("/data/data/io.github.mangi.eta"),"decode uses resolved tmp path")
 r=await call(follow(ETA,r,JSON.stringify({ok:true,stdout:"saved:/storage/emulated/0/Pictures/magpie/cat-1.png"})))
 assert.equal(tc(r).function.name,"show_image"); assert.equal(args(r).path,"/storage/emulated/0/Pictures/magpie/cat-1.png")
 r=await call(follow(ETA,r,JSON.stringify({ok:true,tool:"show_image",user_visible:true})))
 assert.ok(!r.choices[0].message.content.includes("图片已显示在对话里"), "success footnote must be gone"); console.log("1 write->decode->show ok")}
// 2 old Eta no show_image: write->decode+open
{const{call,prompts}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}])
 let r=await call(base(OLD,user)); assert.equal(tc(r).function.name,"write_file")
 assert.ok(prompts[0].includes("必须调用 generate_image"))
 r=await call(follow(OLD,r,writeOk)); assert.ok(args(r).command.includes("am start"))
 r=await call(follow(OLD,r,"saved:/storage/emulated/0/Download/magpie/cat-1.png\nopened:ok"))
 assert.ok(!r.choices[0].message.content.includes("并打开查看"), "success footnote must be gone"); console.log("2 old eta ok")}
// 3 show fails
{const{call}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}])
 let r=await call(base(ETA,user)); r=await call(follow(ETA,r,writeOk))
 r=await call(follow(ETA,r,"saved:/storage/emulated/0/Download/magpie/cat-1.png"))
 r=await call(follow(ETA,r,JSON.stringify({ok:false,code:"IMAGE_UNSUPPORTED"})))
 assert.ok(r.choices[0].message.content.includes("展示失败，已存到手机")); console.log("3 show fail ok")}
// 4 two images
{const{call}=await make([{kind:"image",mime:"image/png",filename:"a.png",data:png(1500,1)},{kind:"image",mime:"image/jpeg",filename:"b.jpg",data:png(1500,2)}])
 let r=await call(base(ETA,user));const seq=[]
 for(let i=0;i<6;i++){seq.push(tc(r).function.name)
   const res=tc(r).function.name==="write_file"?writeOk:tc(r).function.name==="terminal"?`saved:/storage/emulated/0/Download/magpie/${i}.png`:JSON.stringify({ok:true})
   r=await call(follow(ETA,r,res))}
 assert.deepEqual(seq,["write_file","terminal","show_image","write_file","terminal","show_image"])
 assert.ok(!r.choices[0].message.content.includes("图片已显示"), "success footnote must be gone");console.log("4 two images ok")}
// 5 video: write->decode+open, no show
{const{call}=await make([{kind:"video",mime:"video/mp4",filename:"v.mp4",data:png(3000,3)}])
 let r=await call(base(ETA,[{role:"system",content:"运行载体：Eta"},{role:"user",content:"生成视频"}]))
 assert.equal(tc(r).function.name,"write_file"); r=await call(follow(ETA,r,writeOk))
 assert.ok(args(r).command.includes("am start")); r=await call(follow(ETA,r,"saved:/storage/emulated/0/Download/magpie/v-1.mp4\nopened:ok"))
 assert.equal(r.choices[0].finish_reason,"stop");console.log("5 video ok")}
// 6 instructions/detect
{const declared=ETA.map(t=>({name:t.function.name,description:"d",params:[{name:"path",required:true}]}))
 const txt=bridgeInstructions(declared,"eta"); assert.ok(txt.includes("show_image 显示在 Eta 对话里")); assert.ok(!txt.includes("必须调用 generate_image"))
 assert.equal(detectClient([{name:"terminal"},{name:"show_image"}],[]),"eta");console.log("6 instructions ok")}
// 7 screenshot-size image ~540KB: 2 writes + decode + show = 4 tools (was 23)
{const{call}=await make([{kind:"image",mime:"image/png",filename:"magpie.png",data:png(540000,9)}])
 let r=await call(base(ETA,user));const seq=[];let appends=[]
 for(let i=0;i<4;i++){seq.push(tc(r).function.name); if(tc(r).function.name==="write_file")appends.push(args(r).append)
   const res=tc(r).function.name==="write_file"?writeOk:tc(r).function.name==="terminal"?"saved:/storage/emulated/0/Download/magpie/m-1.png":JSON.stringify({ok:true})
   r=await call(follow(ETA,r,res))}
 assert.deepEqual(seq,["write_file","write_file","terminal","show_image"]); assert.deepEqual(appends,[false,true])
 console.log("7 540KB image = 4 tools ok")}
// 8 write_file fails -> terminal chunk fallback -> show
{const{call}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png(60000,5)}])
 let r=await call(base(ETA,user)); assert.equal(tc(r).function.name,"write_file")
 r=await call(follow(ETA,r,JSON.stringify({ok:false,error:"content too large"})))
 assert.equal(tc(r).function.name,"terminal"); assert.ok(args(r).command.includes("chunk:1/"))
 let steps=0; while(tc(r)?.function.name==="terminal"&&steps++<10){
   const done=args(r).command.includes("base64 -d")
   r=await call(follow(ETA,r,done?"saved:/storage/emulated/0/Download/magpie/cat-1.png":"chunk ok"))}
 assert.equal(tc(r).function.name,"show_image")
 r=await call(follow(ETA,r,JSON.stringify({ok:true})))
 assert.ok(!r.choices[0].message.content.includes("大块写入失败，已改分片存图"), "success footnote must be gone");console.log("8 write fallback ok")}
// 9 no write_file declared -> terminal chunks as before
{const{call}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}])
 let r=await call(base(NOWRITE,user)); assert.equal(tc(r).function.name,"terminal")
 r=await call(follow(NOWRITE,r,"saved:/storage/emulated/0/Download/magpie/cat-1.png"))
 assert.equal(tc(r).function.name,"show_image");console.log("9 no write_file ok")}
console.log("ALL PASS")
// 10 direct write success: only show_image, file really on disk
{const fs=await import("node:fs");const os=await import("node:os");const path=await import("node:path")
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"eta-direct-"))
 const{call}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png(540000,9)}],{etaImageDirs:[dir]})
 let r=await call(base(ETA,user)); assert.equal(tc(r).function.name,"show_image")
 assert.ok(args(r).path.startsWith(dir)); assert.equal(fs.statSync(args(r).path).size,540000)
 r=await call(follow(ETA,r,JSON.stringify({ok:true,tool:"show_image",user_visible:true})))
 assert.ok(!r.choices[0].message.content.includes("图片已显示在对话里"), "success footnote must be gone")
 assert.ok(!r.choices[0].message.content.includes("直写展示没走通"))
 fs.rmSync(dir,{recursive:true,force:true});console.log("10 direct write = 1 tool ok")}
// 11 direct write refused -> write_file route
{const fs=await import("node:fs");const os=await import("node:os");const path=await import("node:path")
 const blocker=path.join(os.tmpdir(),"eta-blocker-file");fs.writeFileSync(blocker,"x")
 const{call}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}],{etaImageDirs:[path.join(blocker,"magpie")]})
 let r=await call(base(ETA,user)); assert.equal(tc(r).function.name,"write_file")
 r=await call(follow(ETA,r,writeOk)); assert.equal(tc(r).function.name,"terminal")
 r=await call(follow(ETA,r,"saved:/storage/emulated/0/Download/magpie/cat-1.png"))
 assert.equal(tc(r).function.name,"show_image")
 r=await call(follow(ETA,r,JSON.stringify({ok:true})))
 assert.ok(!r.choices[0].message.content.includes("直写展示没走通，已改工具写入"), "success footnote must be gone")
 fs.rmSync(blocker,{force:true});console.log("11 direct refused fallback ok")}
// 12 direct saved but show_image cannot read -> redo via write_file
{const fs=await import("node:fs");const os=await import("node:os");const path=await import("node:path")
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"eta-direct-"))
 const{call}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}],{etaImageDirs:[dir]})
 let r=await call(base(ETA,user)); assert.equal(tc(r).function.name,"show_image")
 r=await call(follow(ETA,r,JSON.stringify({ok:false,code:"IMAGE_ACCESS_DENIED"})))
 assert.equal(tc(r).function.name,"write_file")
 r=await call(follow(ETA,r,writeOk)); r=await call(follow(ETA,r,"saved:/storage/emulated/0/Download/magpie/cat-2.png"))
 assert.equal(tc(r).function.name,"show_image")
 r=await call(follow(ETA,r,JSON.stringify({ok:true})))
 assert.ok(!r.choices[0].message.content.includes("图片已显示在对话里"), "success footnote must be gone")
 assert.ok(!r.choices[0].message.content.includes("直写展示没走通"), "success footnote must be gone")
 fs.rmSync(dir,{recursive:true,force:true});console.log("12 direct show fail fallback ok")}
// 13 direct video: one terminal open call only
{const fs=await import("node:fs");const os=await import("node:os");const path=await import("node:path")
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"eta-direct-"))
 const{call}=await make([{kind:"video",mime:"video/mp4",filename:"v.mp4",data:png(3000,3)}],{etaImageDirs:[dir]})
 let r=await call(base(ETA,[{role:"system",content:"运行载体：Eta"},{role:"user",content:"生成视频"}]))
 assert.equal(tc(r).function.name,"terminal"); assert.ok(args(r).command.includes("am start")); assert.ok(!args(r).command.includes("base64"))
 r=await call(follow(ETA,r,"opened:ok")); assert.equal(r.choices[0].finish_reason,"stop")
 assert.ok(!r.choices[0].message.content.includes("并打开查看"), "success footnote must be gone")
 fs.rmSync(dir,{recursive:true,force:true});console.log("13 direct video ok")}
console.log("DIRECT ALL PASS")
// 14 unified shared dirs across agents
{const fs=await import("node:fs");const os=await import("node:os");const path=await import("node:path")
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"eta-shared-"))
 const imgDir=path.join(root,"Pictures","Magpie"),vidDir=path.join(root,"Movies","Magpie")
 const mediaDirs={image:imgDir,video:vidDir}
 // DSH image -> Pictures/Magpie + note
 {const{call}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}],{mediaDirs})
  const r=await call(base([{function:{name:"write"}},{function:{name:"present"}}],
    [{role:"system",content:"DSH Go"},{role:"user",content:"画一只猫"}]))
  const text=JSON.stringify(r.choices[0].message.content)
  assert.ok(text.includes(imgDir),text.slice(0,300)); assert.equal(fs.readdirSync(imgDir).length,1)}
 // Operit video -> Movies/Magpie + note
 {const{call}=await make([{kind:"video",mime:"video/mp4",filename:"v.mp4",data:png(3000,5)}],{mediaDirs})
  const r=await call(base([{function:{name:"execute_shell"}}],
    [{role:"system",content:"Operit com.operit"},{role:"user",content:"生成视频"}]))
  const text=JSON.stringify(r.choices[0].message.content)
  assert.ok(text.includes(vidDir),text.slice(0,300)); assert.equal(fs.readdirSync(vidDir).length,1)}
 // Eta decode command targets unified dirs (image + video)
 {const{call}=await make([{kind:"image",mime:"image/png",filename:"cat.png",data:png()}])
  let r=await call(base(ETA,user)); r=await call(follow(ETA,r,writeOk))
  assert.ok(args(r).command.includes("for d in '/storage/emulated/0/Pictures/Magpie'"),args(r).command.slice(0,200))}
 {const{call}=await make([{kind:"video",mime:"video/mp4",filename:"v.mp4",data:png(3000,3)}])
  let r=await call(base(ETA,[{role:"system",content:"运行载体：Eta"},{role:"user",content:"生成视频"}]))
  r=await call(follow(ETA,r,writeOk))
  assert.ok(args(r).command.includes("for d in '/storage/emulated/0/Movies/Magpie'"),args(r).command.slice(0,200))}
 fs.rmSync(root,{recursive:true,force:true});console.log("14 unified shared dirs ok")}
console.log("PATHS ALL PASS")
