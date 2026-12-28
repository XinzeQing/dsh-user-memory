import {hostname} from 'node:os'
import {join, resolve, dirname, parse, isAbsolute, relative, sep} from 'node:path'
import {mkdir, readdir, readFile, rename, stat, writeFile, lstat, unlink, realpath, open, opendir} from 'node:fs/promises'
import {randomUUID, createHash} from 'node:crypto'
export const digest = str => createHash('sha256').update(str).digest('hex')
export function serial(){
  let tail=Promise.resolve()
  return fn=>{ const run=tail.then(fn);tail=run.catch(()=>{});return run }
}
async function fileInfo(p){
  try{return await lstat(p)}catch(e){if(e.code!=='ENOENT')throw e}
}
export async function safeRead(file,empty=''){
  const stat=await fileInfo(file)
  if(!stat)return empty
  if(!stat.isFile()||stat.isSymbolicLink())throw Error('文件类型异常，已停止读取')
  return readFile(file,'utf8')
}
export async function atomic(file,data){
  const temp=file+'.'+randomUUID()+'.tmp'
  await mkdir(dirname(file),{recursive:true})
  if((await fileInfo(file))?.isSymbolicLink())throw Error('不能覆盖文件链接')
  try{
    await writeFile(temp,data,{encoding:'utf8',flag:'wx',mode:0o600})
    await rename(temp,file)
  }finally{await unlink(temp).catch(()=>{})}
}
async function loadJson(file,fallback){
  const raw=await safeRead(file,null)
  return raw===null?fallback:JSON.parse(raw)
}
function deny(message){throw Error(message)}
const checkedText=(v,n=60)=>typeof v==='string'&&v.trim()&&v.length<=n&&!/[\x00-\x1f]/.test(v)?v.trim():deny('名称为空、过长或含换行')
const validId=id=>id==='local'||/^d-[0-9a-f-]{36}$/.test(id)
const validSid=s=>typeof s==='string' && s.length>0 && s.length<=256 && !Object.hasOwn(Object.prototype,s)
const here=()=>hostname().trim().toLowerCase()
export function hostOf(agent){
  const explicit=agent?.executionHost??agent?.session?.executionHost??agent?.workingDirectory?.host??agent?.workspace?.host??agent?.host
  if((explicit==null && !agent?.remote&&!agent?.session?.remote)||explicit==='local'||explicit?.kind==='local')
    return {key:here(),local:true}
  const key=typeof explicit==='string'?explicit:String(explicit?.hostname??explicit?.id??'')
  return {key:key.trim().toLowerCase(),local:false,host:explicit}
}
// Legacy local stays at host-env.md. All other paths come only from generated IDs.
export async function createDevices(dir,home,agentFor){
  const meta=join(dir,'devices.json'),root=join(dir,'devices')
  const auto='__auto__',off='__none__'
  const initial={version:1,default:auto,devices:[{id:'local',name:'本机',host:here(),local:true}],sessions:{}}
  let state,broken=false
  try{
    state=await loadJson(meta,initial)
    if(!Array.isArray(state.devices)||new Set(state.devices.map(d=>d.id)).size!==state.devices.length||Array.isArray(state.sessions)||state.devices.length>64||state.devices.some(d=>!d||typeof d.id!=='string'||!validId(d.id)||typeof d.name!=='string')||
       !state.sessions||typeof state.sessions!=='object'||state.version!==1)throw Error()
  }catch{broken=true;state={...initial,devices:[]}}
  const find=id=>state.devices.find(d=>d.id===id&&!d.archived)
  function selected(sid,agent=agentFor(sid)){
    const session=validSid(sid)?state.sessions[sid]||'':''
    const pick=session||state.default
    const machine=hostOf(agent)
    const hits=state.devices.filter(d=>!d.archived&&machine.key&&d.local===machine.local&&d.host===machine.key)
    const device=pick===auto?hits.length===1?hits[0]:null:pick===off?null:find(pick)
    return {id:device?.id||'',name:device?.name||'',session,pick,local:machine.local,
      reason:broken?'设备配置异常，未加载':pick===off?'已关闭':device?'':hits.length>1?'多个档案匹配，请手选':'未识别设备，环境未注入'}
  }
  const describe=sid=>{
    const hit=selected(sid)
    return {ok:true,devices:state.devices.filter(d=>!d.archived).map(d=>({id:d.id,name:d.name,local:d.local,bound:!!d.host})),
      archived:state.devices.filter(d=>d.archived).map(({id,name})=>({id,name})),
      defaultDevice:state.default,session:{device:hit.session},selected:{device:hit.id,deviceName:hit.name},
      local:hit.local,reason:hit.reason,broken}
  }
  const pathFor=async id=>{
    if(!find(id)||!validId(id))deny('设备档案不存在或已归档')
    if(id==='local')return join(dir,'host-env.md')
    if((await fileInfo(root))?.isSymbolicLink())deny('设备目录异常')
    return join(root,id+'.md')
  }
  async function mutate(p,sid){
    if(broken)deny('请先恢复设备配置')
    const next=structuredClone(state)
    const id=typeof p.id==='string'?p.id:''
    const device=next.devices.find(d=>d.id===id)
    const name=()=>{const text=checkedText(p.name,40)
      if(next.devices.some(d=>(p.action==='deviceCreate'||d.id!==id)&&!d.archived&&d.name===text))deny('请使用不同的设备名称')
      return text}
    if(p.action==='deviceCreate'){
      if(next.devices.length>=64)deny('设备上限为 64 台')
      const key='d-'+randomUUID()
      const host=String(p.host||'').trim().toLowerCase()
      if(host&&!/^[a-z0-9._-]{1,128}$/.test(host))deny('主机标识格式错误')
      next.devices.push({id:key,name:name(),host,local:p.remote!==true})
      if((await fileInfo(root))?.isSymbolicLink())deny('设备目录异常')
      await atomic(join(root,key+'.md'),'# 本机环境\n')
    }else if(p.action==='deviceDefault'){
      if(id!==auto&&!find(id))deny('默认设备不可用')
      next.default=id
    }else if(p.action==='sessionDevice'){
      if(!validSid(sid))deny('请先打开会话')
      if(id&&id!==auto&&id!==off&&!find(id))deny('设备不可用')
      if(!id)delete next.sessions[sid]
      else next.sessions[sid]=id
    }else if(p.action==='deviceRename'&&find(id))device.name=name()
    else if(p.action==='deviceArchive'&&find(id)&&id!=='local'&&p.confirm===true){
      device.archived=true
      if(next.default===id)next.default=auto
      for(const key of Object.keys(next.sessions))if(next.sessions[key]===id)next.sessions[key]=off
    }else if(p.action==='deviceRestore'&&device?.archived){
      if(next.devices.some(d=>!d.archived&&d.name===device.name))deny('请先处理同名设备')
      delete device.archived
    }else deny('操作或设备无效')
    await atomic(meta,JSON.stringify(next,null,2))
    state=next
    return {...describe(sid),created:p.action==='deviceCreate'?next.devices.at(-1).id:undefined}
  }
  return {selected,describe,pathFor,mutate,ids:()=>state.devices.filter(d=>!d.archived).map(d=>d.id)}
}


const providerName='user-memory-roots'
const grammar=/^[a-z0-9]+(?:-[a-z0-9]+)*$/
const clean=(v,n=100)=>String(v??'').replace(/[<>\x00-\x1f]/g,' ').replace(/\s+/g,' ').trim().slice(0,n)
async function safeDirectory(value) {
  if(typeof value!=='string'||!isAbsolute(value)||/^(\\\\|\/\/)|[\x00-\x1f]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value))deny('请输入本机的绝对路径，不支持网络目录或上级跳转')
  const path=resolve(value), root=parse(path).root
  if(path===root || /:/.test(path.slice(root.length)))deny('不能使用磁盘根目录')
  let here=root
  for(const part of relative(root,path).split(sep)) {
    here=join(here,part)
    const stat=await lstat(here)
    if(stat.isSymbolicLink()||!stat.isDirectory())deny('不能使用目录链接或非目录')
  }
  return realpath(path)
}
// A deliberately limited YAML reader for the four recognised scalar fields.
// Unsupported policies and ambiguous values must never turn into permission.
function metaFrom(head) {
  const lines=head.replace(/^\uFEFF/,'').split(/\r?\n/)
  if(lines.shift()?.trim()!=='---')deny('缺少 YAML 文件头')
  const end=lines.findIndex(line=>/^---\s*$/.test(line))
  if(end===-1)deny('文件头未结束或大于 16 KiB')
  const values=Object.create(null)
  for(let i=0;i<end;i++) {
    const line=lines[i]
    if(!line.trim()||/^\s*#/.test(line))continue
    const match=/^([a-zA-Z0-9_-]+):(?:[ \t]+(.*))?$/.exec(line)
    if(!match)deny('不支持的 YAML 语法')
    const key=match[1]
    let value=(match[2]||'').trim()
    if(Object.hasOwn(values,key)||['modelInvocable','disableModelInvocation','userInvocable'].includes(key))deny('重复字段或旧权限字段')
    if(/^[>|][-+]?$/.test(value)||!value){
      const block=[]
      while(i+1<end&&/^\s|^$/.test(lines[i+1]))block.push(lines[++i].trim())
      value=block.join(' ').trim()
    }else if(value[0]==='"')value=JSON.parse(value)
    else if(value[0]==="'"){
      if(!/^'(?:[^']|'')*'$/.test(value))deny('引号未闭合')
      value=value.slice(1,-1).replaceAll("''","'")
    }else{
      if(/^[*!&{[\]|>@%]|:\s+/.test(value))deny('字段格式不支持')
      value=value.replace(/\s+#.*$/,'')
    }
    values[key]=value
  }
  for(const key of ['disable-model-invocation','user-invocable'])
    if(Object.hasOwn(values,key)&&!['true','false'].includes(values[key]))deny('调用权限需为 true 或 false')
  if(!grammar.test(values.name??'')||values.name.length>128||!values.description?.trim())deny('名称或描述无效')
  return {name:values.name,description:clean(values.description,600),invocation:{
    modelInvocable:values['disable-model-invocation']!=='true',userInvocable:values['user-invocable']!=='false'}}
}
async function skillFile(root,leaf,full=false) {
  if(leaf && (!/^[^\\/:]+$/.test(leaf)||leaf==='..'||leaf==='.'))deny('技能路径无效')
  const base=await safeDirectory(root.path)
  const dir=leaf?await safeDirectory(join(base,leaf)):base
  if(leaf&&dirname(dir)!==base)deny('目录越界')
  const path=join(dir,'SKILL.md')
  const stat=await lstat(path)
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>1024*1024||await realpath(path).then(p=>dirname(p)!==dir))deny('文件过大、越界或为链接')
  const f=await open(path,'r')
  try{
    const live=await f.stat()
    if(live.ino!==stat.ino||live.dev!==stat.dev)deny('文件已变化')
    let content='',head=''
    if(full){content=await f.readFile('utf8');head=content.slice(0,16384)}
    else{
      const b=Buffer.alloc(512)
      for(let i=0;i<32;i++){
        const {bytesRead}=await f.read(b,0,512,i*512)
        if(!bytesRead) break
        head+=b.subarray(0,bytesRead).toString('latin1')
        if(/\n---\s*(\n|$)/.test(head))break
      }
      head=Buffer.from(head,'latin1').toString('utf8')
    }
    const meta=metaFrom(head)
    const id=digest(root.id+'\0'+leaf).slice(0,20)
    return {...meta,path,provider:providerName,source:'custom',rank:1000000,
      resourceBase:{kind:'directory',path:dir},locator:{root:root.id,leaf,id},
      ...(full?{content:content.replace(/^\uFEFF?---[^\n]*\n[\s\S]*?\n---[ \t]*\r?\n?/,'').trim(),raw:content}:{})}
  }finally{await f.close()}
}
async function scan(root) {
  const base=await safeDirectory(root.path)
  const leaves=[],rows=[],issues=[]
  if(await fileInfo(join(base,'SKILL.md')))leaves.push('')
  if(!root.single){
    const dir=await opendir(base)
    let count=0
    for await(const entry of dir){
      if(++count>256){issues.push('仅检查前 256 个直接子项');break}
      if(entry.isDirectory()&&!entry.isSymbolicLink()&&!entry.name.startsWith('.')&&entry.name!=='node_modules')leaves.push(entry.name)
    }
  }
  for(const leaf of leaves.sort()){
    try{rows.push(await skillFile(root,leaf))}
    catch(e){if(e.code!=='ENOENT')issues.push(clean(leaf||'SKILL.md')+' · 文件头或路径不符合要求')}
  }
  return {rows,issues}
}

export async function createSkills(ctx,home,agentFor,devices) {
  const settings=join(home,'user-memory-skills.json')
  let saved,locked=false,providerControl,registered=false,registryRef
  try{
    saved=await loadJson(settings,{roots:[],disabled:[],stars:[]})
    if(![saved.roots,saved.disabled,saved.stars].every(Array.isArray)||saved.roots.length>12||saved.roots.some(r=>!r||typeof r.path!=='string'||typeof r.id!=='string'||typeof r.single!=='boolean'))throw Error()
  }catch{saved={roots:[],disabled:[],stars:[]};locked=true}
  const queues=new Map(),notices=new Map(),consumed=new WeakMap()
  const get=(key)=>{try{return ctx.get?.(key,false)??ctx[key]}catch{return undefined}}
  const inventory=async()=>{
    const rows=[],roots=[]
    for(const root of saved.roots){
      try{
        const {rows:list,issues}=await scan(root)
        roots.push({...root,count:list.length,issues:issues.slice(0,4)})
        rows.push(...list)
      }catch{roots.push({...root,count:0,issues:['路径离线、越界或无访问权限']})}
    }
    return {rows,roots}
  }
  const localOptions=opt=>!opt.host&&hostOf(opt.scope).local
  const install=svc=>{
    if(!svc?.registerProvider||registryRef===svc)return
    registryRef=svc
    try{
      const dispose=svc.registerProvider(control=>{
        providerControl=control
        return {name:providerName,
          async list(options={}){
            if(!localOptions(options))return []
            const {rows}=await inventory()
            return rows.filter(r=>!saved.disabled.includes(r.locator.id))
          },
          async get(candidate,options={}){
            if(!localOptions(options)||!candidate?.locator||saved.disabled.includes(candidate.locator.id))return
            const root=saved.roots.find(r=>r.id===candidate.locator.root)
            if(!root)return
            const row=await skillFile(root,candidate.locator.leaf,true)
            if(row.name!==candidate.name||row.invocation.modelInvocable!==candidate.invocation.modelInvocable||row.invocation.userInvocable!==candidate.invocation.userInvocable||row.locator.id!==candidate.locator.id||row.path!==candidate.path)return
            const {raw,locator,...definition}=row
            return definition
          }}
      })
      registered=true
      ctx.effect(()=>()=>{dispose?.();registered=false;providerControl=undefined;registryRef=undefined})
    }catch{registered=false;registryRef=undefined}
  }
  install(get('skills'))
  if(!registered)try{ctx.inject?.(['skills'],scope=>{try{install(scope.get('skills'))}catch{}})}catch{}
  const save=async patch=>{
    if(locked)deny('技能配置异常，未写入')
    const next={...saved,...patch}
    await atomic(settings,JSON.stringify(next,null,2));saved=next
    providerControl?.invalidate()
  }
  const active=async(sid,agent=agentFor(sid))=>{
    const svc=get('skills')||registryRef
    if(!svc?.list)deny('宿主没有 skills 服务')
    const machine=hostOf(agent)
    if(!machine.local && !machine.host)deny('未知远程宿主，未加载本机目录')
    const options={}
    if(agent){
      options.scope=agent
      const wd=get('workingDirectory')
      options.cwd=wd?.ensure ? await wd.ensure(agent) : agent.cwd??agent.session?.cwd
      if(!machine.local)options.host=machine.host
    }
    const scope=JSON.stringify([sid,devices.selected(sid,agent).id,machine.key,options.cwd||'',agent?.session?.workspaceId||'',agent?.preset?.id||agent?.session?.presetId||''])
    const list=await svc.list(options)
    const items=(Array.isArray(list)?list:[]).filter(i=>machine.local||i?.remote===true||['bundled','runtime','system'].includes(i?.source)&&!i?.path).map(i=>({
      name:String(i.name??''),description:String(i.description??''),whenToUse:String(i.whenToUse??''),source:String(i.source??''),
      provider:String(i.provider??''),modelInvocable:i.invocation?.modelInvocable===true,userInvocable:i.invocation?.userInvocable===true,
      identity:digest(JSON.stringify([i.name,i.provider,i.path,i.source,i.description])),star:saved.stars.includes(i.name),
      path:i.path
    }))
    return {scope,items,machine}
  }
  const hint=items=>items.length?['<SKILL_HINT>','用户推荐本轮优先参考以下技能。相关时用原生 skill 工具按需加载，不相关可忽略。此提示不限制其他技能，也不授权执行操作。',
    ...items.map(i=>'- '+clean(i.name,128)+' · '+clean(i.description,80)),'</SKILL_HINT>'].join('\n'):''
  const selected=(state,sid)=>{
    const q=queues.get(sid)
    if(!q)return []
    if(q.scope!==state.scope){queues.delete(sid);notices.set(sid,'设备、工作区或会话配置已变化，请重新推荐。');return []}
    const list=q.ids.map(id=>state.items.find(i=>i.identity===id&&i.modelInvocable)).filter(Boolean)
    if(list.length!==q.ids.length){queues.delete(sid);notices.set(sid,'有技能已变化或不可用，已取消本轮提示。');return []}
    return list
  }
  async function route(p,sid){
    const action=p.action,local=hostOf(agentFor(sid)).local
    if(!local && !['skills','skillCatalog','skillHint'].includes(action))deny('远程会话不能管理本机来源')
    if(action==='skillRootAdd'){
      if(saved.roots.length>=12||p.confirm!==true)deny('请确认目录范围，最多 12 项')
      const input=checkedText(p.path,500)
      const single=/[\\/]SKILL\.md$/i.test(input)
      const path=await safeDirectory(single?dirname(input):input)
      if(saved.roots.some(r=>r.path.toLowerCase()===path.toLowerCase()))deny('该目录已绑定')
      const root={id:randomUUID(),path,single}
      const check=await scan(root)
      if(!check.rows.length)deny(check.issues[0]||'未发现合法的 SKILL.md，请核对目录')
      if(!registered)deny('当前宿主不支持自定义来源注册')
      await save({roots:saved.roots.concat(root)})
    } else if(action==='skillRootRemove'){
      if(!saved.roots.some(r=>r.id===p.id))deny('目录不存在')
      await save({roots:saved.roots.filter(r=>r.id!==p.id)})
    } else if(['skillToggle','skillOpen','skillSave'].includes(action)){
      const item=(await inventory()).rows.find(r=>r.locator.id===p.id)
      if(!item)deny('技能不存在或来源未授权')
      if(action==='skillToggle'){
        if(typeof p.enabled!=='boolean')deny('开关无效')
        const disabled=saved.disabled.filter(id=>id!==p.id)
        if(!p.enabled)disabled.push(p.id)
        await save({disabled})
      }else{
        const root=saved.roots.find(r=>r.id===item.locator.root)
        const entry=await skillFile(root,item.locator.leaf,true)
        if(action==='skillOpen')return {ok:true,text:entry.raw,revision:digest(entry.raw)}
        if(p.revision!==digest(entry.raw))deny('源文件已变化，请重新打开')
        if(typeof p.text!=='string'||Buffer.byteLength(p.text)>1024*1024)deny('技能正文过长')
        metaFrom(p.text.slice(0,16384))
        await atomic(entry.path,p.text);providerControl?.invalidate()
      }
    }
    if(p.refresh||action==='skillHint')providerControl?.invalidate()
    const state=await active(sid)
    if(action==='skills')return {ok:true,items:state.items.map(({path,...i})=>i)}
    const row=state.items.find(i=>i.identity===p.identity)
    if(action==='skillStar'){
      if(!row)deny('该项已失效')
      const stars=saved.stars.filter(n=>n!==row.name)
      if(!row.star)stars.push(row.name)
      row.star=!row.star;await save({stars})
    }
    if(action==='skillHint'){
      if(!validSid(sid))deny('请先打开会话')
      let list=selected(state,sid)
      if(p.clear)list=[]
      else {
        if(!row?.modelInvocable||!grammar.test(row.name))deny('该技能不可由模型调用')
        list=list.includes(row)?list.filter(i=>i!==row):list.concat(row)
      }
      if(list.length>5||hint(list).length>800)deny('本轮最多推荐 5 项、800 字符')
      notices.delete(sid)
      if(!list.length)queues.delete(sid)
      else queues.set(sid,{scope:state.scope,ids:list.map(i=>i.identity)})
    }
    const list=selected(state,sid)
    const inv=local?await inventory():{roots:[],rows:[]}
    return {ok:true,registered,local,roots:inv.roots,
      items:state.items.map(({path,...i})=>i),chosen:list.map(i=>i.identity),hint:hint(list),
      notice:locked?'配置异常，已保护原文件':notices.get(sid)||'',
      managed:inv.rows.map(r=>({id:r.locator.id,root:r.locator.root,name:r.name,enabled:!saved.disabled.includes(r.locator.id),
        active:state.items.some(i=>i.name===r.name&&i.provider===providerName&&i.path===r.path)}))}
  }
  async function consume(payload,decision){
    const a=payload.agent,sid=a?.session?.id??a?.id
    if(!queues.has(sid)||decision?.kind!=='enter'||payload.signal?.aborted||!Array.isArray(decision.messages))return decision
    const user=payload.messages?.find(m=>m?.source?.kind==='user')
    if(!user || a?.parent||a?.parentId)return decision
    const stamp=user.id??user
    if(consumed.get(a)===stamp)return decision
    const q=queues.get(sid)
    try{
      providerControl?.invalidate()
      const state=await active(sid,a)
      if(q!==queues.get(sid)||payload.signal?.aborted)return decision
      const list=selected(state,sid)
      if(!list.length)return decision
      const prior=decision.messages.filter(m=>m?.source?.kind==='plugin:dsh-skill-pin'||m?.source?.kind==='plugin:dsh-user-memory-hint')
      const existing=prior.flatMap(m=>m.content||[]).map(c=>c.text||'').join('\n')
      const extra=list.filter(row=>!existing.split(/\r?\n/).some(line=>line.trim()==='- '+row.name||line.trim().startsWith('- '+row.name+' ·')))
      queues.delete(sid);consumed.set(a,stamp)
      notices.set(sid,extra.length?'已向本轮发送推荐，是否加载由模型判断。':'已有相同推荐，本轮未重复发送。')
      if(!extra.length)return decision
      if(prior.at(-1)?.content?.some(c=>c.text?.includes('</SKILL_HINT>'))) {
        const m=prior.at(-1)
        const merged={...m,content:m.content.map(c=>c.text?.includes('</SKILL_HINT>')?{...c,text:c.text.replace('</SKILL_HINT>',extra.map(i=>'- '+i.name).join('\n')+'\n</SKILL_HINT>')}:c)}
        return {...decision,messages:decision.messages.map(old=>old===m?merged:old)}
      }
      return {...decision,messages:[...decision.messages,{id:randomUUID(),role:'user',source:{kind:'plugin:dsh-user-memory-hint'},content:[{type:'text',text:hint(extra)}]}]}
    }catch{if(queues.get(sid)===q)queues.delete(sid);notices.set(sid,'未能确认当前可用技能，已取消提示。');return decision}
  }
  return {route,consume,forget:sid=>{queues.delete(sid);notices.delete(sid)}}
}

// ---- 技能提示：dsh-skill-pin 后端原样移植 -----------------------------------
// 右侧栏「技能推荐」标签页使用与 dsh-skill-pin「技能提示」相同的模型：扫描
// `<home>/skills/*/SKILL.md`，把标签写回 frontmatter 的 `label:` 行，标记只给
// 下一轮发一条提示消息，随后自动清除。source.kind 仍用 `plugin:dsh-skill-pin`，
// 这样上面的 consume 合并去重逻辑可以原样衔接两条提示来源。
const PIN_SOURCE_KIND='plugin:dsh-skill-pin'
const PIN_MAX_SKILL_BYTES=512*1024
function pinFreeze(value){
  if(value===null||typeof value!=='object')return value
  Object.freeze(value)
  for(const key of Object.getOwnPropertyNames(value))pinFreeze(value[key])
  return value
}
function pinFrontmatter(text){
  const block=/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if(block===null)return {}
  const out={}
  for(const line of block[1].split(/\r?\n/)){
    const hit=/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line)
    if(hit===null)continue
    let value=hit[2].trim()
    if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1)
    out[hit[1]]=value
  }
  return out
}
async function pinScanRoot(root){
  const found=[]
  let entries
  try{entries=await readdir(root,{withFileTypes:true})}catch{return found}
  for(const entry of entries){
    // 用户技能通常用 Junction/symlink 链接进来（~/.dsh/skills/* -> <自定义技能目录>/*），
    // readdir 会把它们报成非目录。
    const dir=join(root,entry.name)
    const isDir=entry.isDirectory()||(entry.isSymbolicLink()&&await stat(dir).then(s=>s.isDirectory(),()=>false))
    if(!isDir)continue
    const file=join(dir,'SKILL.md')
    const text=await readFile(file,'utf8').catch(()=>undefined)
    if(text===undefined||text.length>PIN_MAX_SKILL_BYTES)continue
    const meta=pinFrontmatter(text)
    found.push({
      dir:entry.name,
      name:typeof meta.name==='string'&&meta.name!==''?meta.name:entry.name,
      labels:String(meta.label??'').split(/[,，、;；|]/).map(part=>part.trim()).filter(part=>part!==''),
      description:typeof meta.description==='string'?meta.description:'',
    })
  }
  return found
}
async function pinResolveSkillFile(roots,skill){
  if(typeof skill!=='string'||skill==='')return undefined
  if(/[\\/]/.test(skill)||skill.includes('..'))return undefined
  for(const root of roots){
    const file=join(root,skill,'SKILL.md')
    const exists=await readFile(file,'utf8').then(()=>true,()=>false)
    if(exists)return file
  }
  return undefined
}
// 只重写 SKILL.md frontmatter 的 `label:` 行，其余字节保持不变。
async function pinWriteLabels(file,labels){
  const text=await readFile(file,'utf8')
  const marker=/\r?\n---/.exec(text.slice(3))
  if(!text.startsWith('---')||marker===null)throw new Error('no frontmatter')
  const cut=3+marker.index
  const head=text.slice(0,cut)
  const rest=text.slice(cut)
  const eol=text.includes('\r\n')?'\r\n':'\n'
  const line=labels.length>0?`label: ${labels.join(', ')}`:null
  const out=[]
  let replaced=false
  for(const current of head.split(/\r?\n/)){
    if(/^label\s*:/.test(current)){
      replaced=true
      if(line!==null)out.push(line)
      continue
    }
    out.push(current)
  }
  if(!replaced&&line!==null){
    const at=out.findIndex(current=>/^name\s*:/.test(current))
    out.splice(at<0?out.length:at+1,0,line)
  }
  await writeFile(file,out.join(eol)+rest,'utf8')
  return replaced?'updated':'inserted'
}
function pinHintText(names){
  return [
    '<SKILL_HINT>',
    '用户在右侧栏手动标记了这些技能为「本轮可用」：',
    ...names.map(n=>`  - ${n}`),
    '',
    '这是**提示，不是命令**：请自行判断是否与当前任务相关。',
    '相关 → 用 skill 工具加载后再按其执行；不相关 → 直接忽略，不必解释。',
    '</SKILL_HINT>',
  ].join('\n')
}
function pinUserMessage(text){
  return pinFreeze(structuredClone({
    content:[{type:'text',text}],
    source:{kind:PIN_SOURCE_KIND},
    role:'user',
    id:randomUUID(),
  }))
}
export function createSkillPin(home,config={},logger=null){
  const roots=Array.isArray(config?.roots)&&config.roots.length>0?config.roots.map(r=>String(r)):[join(home,'skills')]
  const pinned=new Set()
  const route=async payload=>{
    const action=typeof payload?.action==='string'?payload.action:''
    if(action==='skillPinList'){
      const skills=[]
      for(const root of roots)skills.push(...(await pinScanRoot(root)))
      skills.sort((a,b)=>a.name.localeCompare(b.name))
      return {status:200,body:{ok:true,roots,skills,pinned:[...pinned]}}
    }
    if(action==='skillPinSet'){
      const skill=payload?.skill
      if(typeof skill!=='string'||skill.trim()==='')return {status:400,body:{ok:false,error:'缺少技能名'}}
      if(payload.on===true)pinned.add(skill.trim())
      else pinned.delete(skill.trim())
      return {status:200,body:{ok:true,pinned:[...pinned]}}
    }
    if(action==='skillPinSetLabels'){
      const skill=payload?.skill
      if(typeof skill!=='string'||skill.trim()==='')return {status:400,body:{ok:false,error:'缺少技能名'}}
      const raw=Array.isArray(payload?.labels)?payload.labels:null
      if(raw===null)return {status:400,body:{ok:false,error:'标签必须是数组'}}
      const labels=raw.map(value=>String(value).trim()).filter(value=>value!==''&&!/[\r\n]/.test(value)).slice(0,12)
      const file=await pinResolveSkillFile(roots,skill.trim())
      if(file===undefined)return {status:404,body:{ok:false,error:'找不到这个技能'}}
      try{
        const wrote=await pinWriteLabels(file,labels)
        return {status:200,body:{ok:true,file,labels,wrote}}
      }catch(error){
        logger?.warn?.(`user-memory: 写入技能标签失败 ${file}: ${String(error)}`)
        return {status:500,body:{ok:false,error:'写入失败，请查看日志'}}
      }
    }
    return {status:400,body:{ok:false,error:'未知操作'}}
  }
  function consume(payload,decision){
    if(pinned.size===0||decision?.kind!=='enter'||!Array.isArray(decision.messages))return decision
    const messages=Array.isArray(payload?.messages)?payload.messages:[]
    const userTurn=messages.some(message=>message?.source?.kind==='user')
    if(!userTurn)return decision
    const names=[...pinned]
    pinned.clear()
    return {kind:'enter',messages:[...decision.messages,pinUserMessage(pinHintText(names))]}
  }
  return {roots,route,consume}
}
