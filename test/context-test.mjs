// Isolated integration of devices, approvals, and next-turn suggestions.
// Optional UMEM_REGISTRY points at a local test bundle exposing Context and SkillRegistry.
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createRequire} from 'node:module'
import {apply} from '../index.js'
const home=mkdtempSync(join(tmpdir(),'umem-qa-'))
const dir=join(home,'memory')
process.env.DSH_HOME=home
const fixture=readFileSync(new URL('./selftest.mjs',import.meta.url),'utf8')
const make=Function(fixture.slice(fixture.indexOf('function makeCtx'),fixture.indexOf('const settle'))+';return makeCtx()')
const a={session:{id:'desk'}},b={session:{id:'mobile'}},c={session:{id:'remote'},remote:true}
for(const agent of [a,b,c])agent.ctx={inject:(_,fn)=>{fn({systemPrompt:{section(){}}});return {dispose(){}}}}
function registry(){
  if(process.env.UMEM_REGISTRY){
    const {Context,SkillRegistry}=createRequire(import.meta.url)(process.env.UMEM_REGISTRY)
    return new SkillRegistry(new Context())
  }
  let provider
  return {registerProvider(fn){provider=fn({invalidate(){}});return ()=>{}},
    async list(opt){return provider.list(opt)},
    async get(name,opt){const row=(await provider.list(opt)).find(i=>i.name===name);if(row)return provider.get(row,opt)}}
}
async function start(){
  const {ctx,box}=make()
  ctx.agents={list:()=>[a,b,c]};box.skills=registry()
  await apply(ctx,{dir})
  const api=async(action,args={},agent=a)=>(await box.route.fetch({json:async()=>({action,...args,sessionId:agent.session.id})})).json()
  const call=async(...args)=>{const result=await api(...args);assert.equal(result.ok,true,args[0]+' '+result.error);return result}
  const suggest=(text,file='profile.md',agent=a)=>box.tools.find(t=>t.name==='memory_suggest').execute({file,text},{agent})
  const read=agent=>box.tools.find(t=>t.name==='memory_read').execute({file:'host-env.md',section:'tools'},{agent})
  const text=agent=>box.captured.text({agent})
  const turn=(agent,id,kind='user',messages=[])=>box.preStep({agent,messages:[{id,source:{kind}}]},async()=>({kind:'enter',messages}))
  return {box,api,call,suggest,read,text,turn,dispose:()=>box.disposers.forEach(fn=>fn?.())}
}
mkdirSync(dir)
const profile=join(dir,'profile.md'),env=join(dir,'host-env.md')
const old='# 画像\r\n\r\n- 只读样本\r\n',legacy='# 环境\n- tools 甲设备\n\n## tools\n- 甲详情\n'
writeFileSync(profile,old);writeFileSync(env,legacy)
let t
try{
  t=await start()
  const {api,call,box,suggest,text,read,turn}=t
  assert.equal((await call('load')).approval,'manual')
  assert.equal((await suggest('待核查')).status,'pending')
  assert.equal(readFileSync(profile,'utf8'),old)
  assert(!existsSync(join(dir,'devices.json')))
  assert(text(a).includes('甲设备')&&!text(c).includes('甲设备'))
  const id=(await call('deviceCreate',{name:'外出设备'})).created
  assert.equal((await call('load',{editDevice:id})).editing,id)
  await call('sessionDevice',{id},b)
  const data='# 环境\n- tools 乙设备\n\n## tools\n- 乙详情\n'
  await call('save',{file:'host-env.md',deviceId:id,content:data},b)
  const renamed=await call('deviceRename',{id,name:'随行本'},b)
  assert.deepEqual(renamed.selected,{device:id,deviceName:'随行本'})
  assert.equal((await api('deviceRename',{id,name:'本机'},b)).ok,false)
  assert(text(a).includes('甲设备')&&!text(a).includes('乙设备')&&text(b).includes('乙设备')&&!text(b).includes('甲设备'))
  assert.equal((await call('preview',{},b)).text,text(b))
  assert((await read(b)).text.includes('乙详情')&&!(await read(b)).text.includes('甲详情'))
  assert(!(await read(c)).text.includes('甲详情'))
  assert.equal((await api('save',{file:'host-env.md',deviceId:id,content:'错误'})).ok,false)
  await call('setTier',{file:'host-env.md',tier:'index'})
  const preview=await call('preview',{},b)
  assert(!preview.text.includes('乙设备')&&preview.index.includes('乙设备')&&!preview.index.includes('甲设备'))
  await call('setTier',{file:'host-env.md',tier:'always'})
  console.log('PASS 设备隔离、稳定 ID、详情、预览与层级')
  await call('setApproval',{mode:'auto'})
  const written=await suggest('新偏好')
  assert.equal(written.status,'written')
  assert(readFileSync(profile,'utf8').includes('新偏好')&&text(a).includes('新偏好'))
  assert.equal((await suggest('新偏好')).status,'pending')
  assert.equal((await suggest('无设备','host-env.md',c)).status,'pending')
  await call('undoAuto',{id:written.id})
  assert.equal(readFileSync(profile,'utf8'),old)
  const pair=await Promise.all([suggest('第一条'),suggest('第二条')])
  assert(pair.every(i=>i.status==='written')&&text(a).includes('第一条')&&text(a).includes('第二条'))
  assert.equal((await api('undoAuto',{id:pair[0].id})).ok,false)
  assert.equal((await suggest('乙新增','host-env.md',b)).status,'written')
  assert(text(b).includes('乙新增')&&!text(a).includes('乙新增'))
  assert.equal(readFileSync(env,'utf8'),legacy)
  console.log('PASS 首装人工、当次写盘和刷新、重复与并发、撤回保护')
  const root=join(home,'skills')
  for(const name of ['demo-one','demo-two','restricted']){
    mkdirSync(join(root,name),{recursive:true})
    writeFileSync(join(root,name,'SKILL.md'),'---\nname: '+name+'\ndescription: 样例\n'+(name==='restricted'?'disable-model-invocation: true\n':'')+'---\nPRIVATE BODY')
  }
  assert.equal((await api('skillRootAdd',{path:root})).ok,false)
  const catalog=await call('skillRootAdd',{path:root,confirm:true})
  assert.equal(catalog.items.length,3)
  const key=name=>catalog.items.find(i=>i.name===name).identity
  const pick=name=>({identity:key(name)})
  assert.equal((await api('skillHint',pick('restricted'))).ok,false)
  assert.equal((await api('skillCatalog',{},c)).ok,false)
  const one=await call('skillHint',pick('demo-one'))
  const both=await call('skillHint',pick('demo-two'))
  assert.equal(both.chosen.length,2)
  assert(!JSON.stringify(catalog).includes('PRIVATE BODY')&&!both.hint.includes('PRIVATE BODY'))
  assert.equal((await box.skills.get('demo-one',{scope:a})).content,'PRIVATE BODY')
  assert.equal((await turn(b,'other')).messages.length,0)
  assert.equal((await turn(a,'tool','tool')).messages.length,0)
  assert.equal((await turn(a,'first')).messages[0].content[0].text,both.hint)
  assert.equal((await turn(a,'second')).messages.length,0)
  await call('skillHint',pick('demo-one'))
  const oldHint={source:{kind:'plugin:dsh-skill-pin'},content:[{type:'text',text:'<SKILL_HINT>\n- demo-one\n</SKILL_HINT>'}]}
  assert.deepEqual((await turn(a,'third','user',[oldHint])).messages,[oldHint])
  await call('skillHint',pick('demo-two'))
  await call('sessionDevice',{id:'__none__'})
  assert.equal((await turn(a,'fourth')).messages.length,0)
  await call('sessionDevice',{id:''})
  const skill=catalog.managed.find(i=>i.name==='demo-one').id
  const opened=await call('skillOpen',{id:skill})
  await call('skillSave',{id:skill,revision:opened.revision,text:opened.text+' changed'})
  assert.equal((await api('skillSave',{id:skill,revision:opened.revision,text:opened.text})).ok,false)
  await call('skillToggle',{id:skill,enabled:false})
  assert.equal(await box.skills.get('demo-one',{scope:a}),undefined)
  await call('skillRootRemove',{id:catalog.roots[0].id})
  assert(existsSync(join(root,'demo-one','SKILL.md')))
  console.log('PASS Skill 注册、权限、一次提示、旧提示去重、正文按需加载、编辑与解绑')
  // 技能提示（dsh-skill-pin 后端移植）：扫描 SKILL.md、写回 label 行、只注入一次。
  const pinDir=join(home,'skills','demo-pin')
  mkdirSync(pinDir,{recursive:true})
  const pinFile=join(pinDir,'SKILL.md')
  writeFileSync(pinFile,'---\r\nname: demo-pin\r\ndescription: demo pin skill\r\nlabel: 硬件, 555\r\n---\r\n\r\nbody\r\n')
  const pinList=await call('skillPinList')
  assert(pinList.skills.some(s=>s.name==='demo-pin'&&s.labels.join('|')==='硬件|555'))
  const saved=await call('skillPinSetLabels',{skill:'demo-pin',labels:['嵌入式','调试']})
  assert.equal(saved.wrote,'updated')
  assert(readFileSync(pinFile,'utf8').includes('label: 嵌入式, 调试'))
  assert.deepEqual((await call('skillPinList')).skills.find(s=>s.name==='demo-pin').labels,['嵌入式','调试'])
  await api('skillPinSetLabels',{skill:'demo-pin',labels:'x'})
  assert.equal((await api('skillPinSetLabels',{skill:'demo-pin',labels:'x'})).ok,false)
  assert.equal((await api('skillPinSetLabels',{skill:'nope',labels:[]})).ok,false)
  const pinSet=await call('skillPinSet',{skill:'demo-pin',on:true})
  assert.deepEqual(pinSet.pinned,['demo-pin'])
  assert.equal((await turn(a,'pin-tool','tool')).messages.length,0)
  const pinnedTurn=await turn(a,'pin-user','user')
  assert.equal(pinnedTurn.messages.length,1)
  assert.equal(pinnedTurn.messages[0].source.kind,'plugin:dsh-skill-pin')
  assert(pinnedTurn.messages[0].content[0].text.includes('demo-pin')&&pinnedTurn.messages[0].content[0].text.includes('<SKILL_HINT>'))
  assert.equal((await turn(a,'pin-again','user')).messages.length,0)
  await call('skillPinSet',{skill:'demo-pin',on:false})
  console.log('PASS 技能提示：扫描、写回标签、只注入一次')
  t.dispose();t=await start()
  assert.equal((await t.call('load')).approval,'auto')
  assert(t.text(b).includes('乙新增'))
  assert.equal((await t.call('deviceLoad',{},b)).selected.deviceName,'随行本')
  await t.call('deviceArchive',{id,confirm:true})
  assert(!t.text(b).includes('乙设备')&&!t.text(b).includes('甲设备'))
  await t.call('deviceRestore',{id})
  assert.equal(readFileSync(env,'utf8'),legacy)
  console.log('PASS 重载、归档、保留原数据')
}finally{t?.dispose();rmSync(home,{recursive:true,force:true})}
