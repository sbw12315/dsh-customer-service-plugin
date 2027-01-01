#!/usr/bin/env node
/**
 * Amazon buyer-message connector for the Yanosaku QR platform, using the
 * existing Ziniao store-browser adapter.
 *
 * Reads Seller Central buyer/seller messages with the calibrated page scripts
 * from lib/platforms/amazon.js, pushes normalized snapshots to the platform,
 * and handles platform commands:
 *   - sync: read the current "needs reply" inbox;
 *   - sync_history: read fi=all history in a date window;
 *   - fill_reply: open the original conversation and fill the reply box ONLY.
 *     It never clicks Send. A human reviews and sends in the Ziniao window.
 *
 * Ziniao credentials and CLI session stay on this machine.
 */
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createAmazonAdapter,caseIdFromUrl,normalizeReviewBody,parseMessageDate,INBOX_URL} from '../lib/platforms/amazon.js';
import {lastJsonObject} from '../lib/proc.js';

const DEFAULT_POLL_MS=5000;
const DEFAULT_HEARTBEAT_MS=60000;
const KNOWN_RUNNER='C:\\Users\\EDY\\AppData\\Roaming\\npm\\node_modules\\@ziniao-open\\cli\\scripts\\run.js';

export function resolveRunner(){
 const candidates=[process.env.ZINIAO_RUNNER,process.env.ZINIAO_CLI&&/\.js$/i.test(process.env.ZINIAO_CLI)?process.env.ZINIAO_CLI:null,KNOWN_RUNNER].filter(Boolean);
 return candidates.find(candidate=>existsSync(candidate))||'';
}
export function parseArgs(argv){
 const out={};
 for(let i=0;i<argv.length;i++){
  const key=argv[i];if(!key.startsWith('--'))continue;
  const name=key.slice(2),next=argv[i+1];
  if(next===undefined||next.startsWith('--'))out[name]=true;else{out[name]=next;i++}
 }
 return out;
}
export function parseAllowStoreIds(value){
 return [...new Set(String(value||'').split(',').map(item=>item.trim()).filter(Boolean))];
}
/** Keep only the explicitly allowed stores; an empty allowlist means all mapped stores. */
export function filterByAllowList(items,keyFn,allowList){
 if(!Array.isArray(allowList)||allowList.length===0)return items;
 const allowed=new Set(allowList.map(String));
 return (items||[]).filter(item=>allowed.has(String(keyFn(item))));
}
export function connectorConfig(argv=process.argv.slice(2)){
 const args=parseArgs(argv);
 return {
 platform:String(args.platform||process.env.KEFU_PLATFORM_URL||'https://yanosaku-admin.pages.dev').replace(/\/+$/,''),
  token:String(args.token||process.env.KEFU_PLATFORM_TOKEN||process.env.ZINIAO_CONNECTOR_TOKEN||'').trim(),
  runner:resolveRunner(),
  session:String(args.session||process.env.ZINIAO_SESSION||'').trim(),
  allowStoreIds:parseAllowStoreIds(args['allow-store-ids']||process.env.ZINIAO_ALLOW_STORE_IDS||''),
  pollMs:Math.max(1000,Number(args['poll-ms']||process.env.ZINIAO_CONNECTOR_POLL_MS||DEFAULT_POLL_MS)),
  heartbeatMs:Math.max(5000,Number(args['heartbeat-ms']||process.env.ZINIAO_CONNECTOR_HEARTBEAT_MS||DEFAULT_HEARTBEAT_MS)),
  maxPerStore:Math.max(1,Number(args['max-per-store']||process.env.ZINIAO_CONNECTOR_MAX||50)),
  maxHistory:Math.max(1,Number(args['max-history']||process.env.ZINIAO_CONNECTOR_HISTORY_MAX||50)),
  autoSyncMs:Math.max(0,Number(args['auto-sync-ms']??process.env.ZINIAO_AUTO_SYNC_MS??process.env.AMAZON_AUTO_SYNC_MS??300000)),
  closeAfterSync:args['keep-open']?false:false,
  once:Boolean(args.once),
 };
}
function runProcess(config,args,{timeoutMs=180000}={}){
 return new Promise((resolve,reject)=>{
  const useRunner=config.runner&&config.runner.endsWith('.js');
  const command=useRunner?process.execPath:(config.runner||process.env.ZINIAO_CLI||'ziniao-cli');
  const argv=useRunner?[config.runner,...args]:args;
  const child=spawn(command,argv,{windowsHide:true,stdio:['ignore','pipe','pipe'],shell:process.platform==='win32'&&!useRunner&&/\.(cmd|bat)$/i.test(command)});
  let stdout='',stderr='';
  const timer=setTimeout(()=>{try{child.kill()}catch{};reject(new Error('ziniao-cli timeout'))},timeoutMs);
  child.stdout.on('data',chunk=>{stdout+=chunk});
  child.stderr.on('data',chunk=>{stderr+=chunk});
  child.on('error',error=>{clearTimeout(timer);reject(new Error('ziniao-cli unavailable: '+error.message))});
  child.on('close',code=>{
   clearTimeout(timer);
   let parsed=null;
   try{parsed=lastJsonObject(stdout)||lastJsonObject(stderr)||JSON.parse(stdout)}catch{}
   if(!parsed){reject(new Error(code?((stderr||stdout).trim().slice(0,500)||('ziniao-cli exit '+code)):'ziniao-cli returned no JSON'));return}
   resolve({parsed,stdout,stderr,code});
  });
 });
}
function unwrap(json){if(!json||typeof json!=='object')return null;if(json.ok===false)return null;return Object.prototype.hasOwnProperty.call(json,'data')?json.data:json}
export function makeZiniaoClient(config,logger=console){
 let session=config.session||'';
 const withSession=args=>session?['--session',session,...args]:args;
 async function startSession(){
  if(session)return session;
  const {parsed}=await runProcess(config,['session','start','--agent','amazon-connector','--model','other','--summary','Amazon 买家消息连接器'],{timeoutMs:60000});
  session=String(parsed?.data?.cli_session_id||'');
  if(!session)throw new Error('无法创建紫鸟 CLI 任务会话');
  return session;
 }
 async function call(args,opts={}){
  try{
   let {parsed,stdout,stderr}=await runProcess(config,withSession(args),{timeoutMs:opts.timeoutMs||120000});
   if(parsed?.ok===false&&parsed?.error?.reasonCode==='CLI_SESSION_REQUIRED'){
    await startSession();
    ({parsed,stdout,stderr}=await runProcess(config,withSession(args),{timeoutMs:opts.timeoutMs||120000}));
   }
   const ok=parsed?.ok!==false;
   return {ok,code:ok?0:1,data:unwrap(parsed),raw:parsed,stdout,stderr,error:ok?null:(parsed?.error||{message:(stderr||stdout||'').trim().slice(0,400)}),durationMs:0};
  }catch(error){
   return {ok:false,code:null,data:null,raw:null,stdout:'',stderr:'',error:{kind:'process',message:error.message||String(error)},durationMs:0};
  }
 }
 return {
  async callOrThrow(args,opts={}){
   const result=await call(args,opts);
   if(!result.ok){const error=new Error(`${opts.what||args.join(' ')} 失败：${result.error?.message||'紫鸟CLI 执行失败'}`);error.kind=result.error?.kind||'error';throw error}
   return result.data;
  },
  call,
  get session(){return session},
  async ensureSession(){return startSession()},
 };
}
export function shaId(value){return createHash('sha256').update(String(value)).digest('hex')}
export function attachmentMime(name){
 const ext=String(name||'').toLowerCase().split('.').pop();
 return ({png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',pdf:'application/pdf'})[ext]||'';
}
/**
 * Pure normalized thread builder for one Ziniao conversation. Message IDs are
 * deterministic hashes of conversation + direction + time + body, since the
 * seller page does not expose per-message IDs.
 */
export function buildZiniaoThread({store,item,thread}){
 const caseId=String(caseIdFromUrl(thread?.url||'')||item?.caseId||'').trim();
 const buyer=String(thread?.buyer||item?.buyer||'').trim();
 const orderId=String(thread?.orderId||item?.orderId||'').trim();
 const externalThreadId=caseId||`buyer:${buyer}:${orderId}`;
 const messages=[];
 for(const [index,raw] of (Array.isArray(thread?.messages)?thread.messages:[]).entries()){
  const role=raw?.dir==='in'?'buyer':'seller';
  const parsedDate=parseMessageDate(raw?.dateRaw||raw?.date||'',new Date());
  const dateIso=parsedDate?.iso||'1970-01-01T00:00:00.000Z';
  const body=normalizeReviewBody(raw?.body||'').trim();
  const attachments=(Array.isArray(raw?.attachments)?raw.attachments:[]).map((a)=>{
   const name=String(a?.name||'附件').replace(/\s+/g,' ').trim().slice(0,200)||'附件';
   const path=String(a?.path||'').trim();
   return {name,type:attachmentMime(name),size:0,external_attachment_id:path?'ziniao:'+shaId(name+'|'+path).slice(0,24):'',_download_path:path};
  });
  if(!attachments.length&&raw?.hasAttachment)attachments.push({name:'附件',type:'',size:0,external_attachment_id:'',_download_path:''});
  if(!body&&!attachments.length)continue;
  const parts=[externalThreadId,role,dateIso,body,index];
  if(attachments.length)parts.push(attachments.map(a=>a.external_attachment_id||a.name).join(','));
  const externalMessageId='ziniao:'+shaId(parts.join('|')).slice(0,48);
  messages.push({
   external_message_id:externalMessageId,
   role,
   author_name:role==='buyer'?(buyer||'Amazon 买家'):'客服',
   body_text:body,
   sent_at:dateIso,
   in_reply_to:'',
   references:[],
   attachments,
   source_meta:{zcase:caseId,dir:String(raw?.dir||''),rawDate:String(raw?.dateRaw||raw?.date||'')},
  });
 }
 if(!messages.some(m=>m.role==='buyer'))return null;
 messages.sort((a,b)=>String(a.sent_at).localeCompare(String(b.sent_at))||String(a.external_message_id).localeCompare(String(b.external_message_id)));
 return {
  external_thread_id:externalThreadId,
  buyer_name:buyer||'Amazon 买家',
  buyer_alias:'',
  order_id:orderId,
  subject:String(item?.subject||thread?.topic||thread?.subject||'Amazon buyer message').trim()||'Amazon buyer message',
  language:'',
  messages,
 };
}
export async function platformFetch(config,path,options={}){
 const response=await fetch(config.platform+path,{...options,headers:{'content-type':'application/json',authorization:'Bearer '+config.token,...(options.headers||{})},signal:AbortSignal.timeout(Number(process.env.ZINIAO_CONNECTOR_HTTP_TIMEOUT_MS)||120000)});
 const data=await response.json().catch(()=>({}));
 if(!response.ok)throw new Error(data.error||('平台接口失败 HTTP '+response.status));
 return data;
}
async function platformDownloadAttachment(config,attachmentId){
 const response=await fetch(config.platform+'/api/internal/amazon/attachments/'+encodeURIComponent(attachmentId),{headers:{authorization:'Bearer '+config.token},signal:AbortSignal.timeout(Number(process.env.ZINIAO_CONNECTOR_HTTP_TIMEOUT_MS)||120000)});
 if(!response.ok){const data=await response.json().catch(()=>({}));throw new Error(data.error||('下载回复图片失败 HTTP '+response.status))}
 return Buffer.from(await response.arrayBuffer());
}
const ATTACHMENT_EXT={ 'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp','image/gif':'.gif' };
function dateKey(date){return date.toISOString().slice(0,10)}
const navigateRetryable=/Bridge 返回超时|NAVIGATION_NETWORK_ERROR|ERR_ABORTED|TARGET_NOT_IN_RAW_LIST|PAGE_TARGET_NOT_FOUND/i;
/**
 * The CLI's page-visit can time out waiting for the browser bridge even though
 * the SPA has in fact reached the inbox. In that case wait for the calibrated
 * list script to succeed instead of failing the whole store sync.
 */
export async function ensureInbox(adapter,store,{logger=console,sleepMs=5000,attempts=10,goInbox}={}){
 // A previous read may have left the inbox list visible; reuse it instead of
 // spending another minute on a navigation that is known to time out.
 try{const current=await adapter.listConversations(store);if(current?.items?.length)return true}catch{}
 if(typeof goInbox==='function'){
  // The calibrated page-visit waits for networkidle and may never return on
  // this SPA. A same-tab location assignment reaches the inbox and returns.
  try{await goInbox(store)}catch(error){logger.warn?.('打开收件箱失败：'+String(error?.message||error).slice(0,180))}
 }else{
  try{await adapter.prepare(store);return true}catch(error){
   const message=String(error?.message||error);
   if(!navigateRetryable.test(message))throw error;
   logger.warn?.('收件箱导航未正常返回，改以页面可读取为准：'+message.slice(0,180));
  }
 }
 let lastError=null;
 for(let attempt=1;attempt<=attempts;attempt++){
  await new Promise(resolve=>setTimeout(resolve,sleepMs));
  try{const list=await adapter.listConversations(store);if(list&&Array.isArray(list.items)&&list.items.length>0)return true}catch(error){lastError=error}
 }
 // An inbox can legitimately be empty; the list container proves navigation
 // succeeded even when there is no conversation row to return.
 try{if(await adapter.waitForInbox(store))return true}catch(error){lastError=error||lastError}
 throw lastError||new Error('收件箱未在等待时间内就绪');
}
/** Wait until the progressively rendered inbox list stops growing. */
export async function stabilizeInboxList(adapter,store,initial,{delayMs=1500,rounds=8}={}){
 let list=initial;
 for(let round=0;round<rounds;round++){
  await new Promise(resolve=>setTimeout(resolve,delayMs));
  let next;
  try{next=await adapter.listConversations(store)}catch{continue}
  if(!next||!Array.isArray(next.items))continue;
  if(next.items.length===list.items.length)return next;
  list=next;
 }
 return list;
}
const itemKey=item=>item?.orderId?`o:${item.orderId}|${item.buyer||''}`:`b:${item?.buyer||''}|s:${item?.subject||''}`;
const ZINIAO_IMAGE_TYPES=new Set(['image/png','image/jpeg','image/webp','image/gif']);
const MAX_ZINIAO_IMAGE_BYTES=8*1024*1024;
const ATTACHMENT_RETENTION_MS=90*86400000;
const uploadedZiniaoImages=new Map();
export function withinAttachmentRetention(sentAt,nowMs=Date.now()){
 const time=Date.parse(sentAt||'');
 return Number.isFinite(time)&&time>=nowMs-ATTACHMENT_RETENTION_MS;
}
async function attachZiniaoImages({adapter,store,source,config,thread}){
 let uploaded=0,failed=0;
 for(const message of thread.messages){
  // Retention is based on the message date, not the sync date: older
  // conversations keep their text metadata but never upload image bytes.
  const withinRetention=withinAttachmentRetention(message.sent_at);
  for(const attachment of message.attachments||[]){
   const pagePath=String(attachment._download_path||'');
   if(!pagePath)continue;
   if(message.role!=='buyer'||!withinRetention||!ZINIAO_IMAGE_TYPES.has(String(attachment.type||'').toLowerCase())){delete attachment._download_path;continue}
   const cacheKey=message.external_message_id+'\u0000'+(attachment.external_attachment_id||attachment.name);
   const cached=uploadedZiniaoImages.get(cacheKey);
   if(cached){Object.assign(attachment,cached);delete attachment._download_path;continue}
   try{
    const data=await adapter.readAttachment(store,pagePath,{maxBytes:MAX_ZINIAO_IMAGE_BYTES});
    const bytes=Buffer.from(String(data.base64||''),'base64');
    if(!bytes.length||bytes.length>MAX_ZINIAO_IMAGE_BYTES)throw new Error('图片大小不合法');
    const externalAttachmentId=attachment.external_attachment_id||('ziniao:'+shaId(attachment.name+'|'+pagePath).slice(0,24));
    const query=new URLSearchParams({store_id:source.store_id,source_kind:'ziniao',external_thread_id:thread.external_thread_id,external_message_id:message.external_message_id,external_attachment_id:externalAttachmentId,name:attachment.name||'image',content_type:attachment.type||'',inline:'0',message_at:message.sent_at});
    const response=await fetch(config.platform+'/api/internal/amazon/attachments?'+query.toString(),{method:'POST',headers:{authorization:'Bearer '+config.token,'content-type':'application/octet-stream'},body:bytes,signal:AbortSignal.timeout(120000)});
    const result=await response.json().catch(()=>({}));
    if(!response.ok||!result?.attachment?.id)throw new Error(result?.error||('平台图片上传失败 HTTP '+response.status));
    attachment.attachment_id=result.attachment.id;attachment.name=result.attachment.name||attachment.name;attachment.type=result.attachment.type||attachment.type;attachment.size=Number(result.attachment.size)||bytes.length;
    uploadedZiniaoImages.set(cacheKey,{attachment_id:attachment.attachment_id,name:attachment.name,type:attachment.type,size:attachment.size});
    uploaded+=1;
   }catch(error){failed+=1;console.error('紫鸟图片上传失败：'+String(error?.message||error).slice(0,160))}
   finally{delete attachment._download_path}
  }
  for(const attachment of message.attachments||[])delete attachment._download_path;
 }
 return {uploaded,failed};
}
export async function syncStore({adapter,store,source,mode,rangeDays,config,trigger,goBack,goInbox}){
 const started_at=new Date().toISOString();let targets=[],truncated=false;
 const threads=[];let unparsed=0,imagesUploaded=0,imageErrors=0;const errors=[];
 let activeThreadIds=null;
 const readOne=async item=>{
  try{
   const thread=mode==='history'?await adapter.readReviewConversation(store,item):await adapter.readConversation(store,item);
   const normalized=buildZiniaoThread({store,item,thread});
   if(normalized){const images=await attachZiniaoImages({adapter,store,source,config,thread:normalized});imagesUploaded+=images.uploaded;imageErrors+=images.failed;threads.push(normalized)}else unparsed+=1;
  }catch(error){unparsed+=1;errors.push(String(error?.message||error).slice(0,160))}
 };
 if(mode==='history'){
  const now=new Date();const to=dateKey(now);const from=Number(rangeDays)>0?dateKey(new Date(now.getTime()-Number(rangeDays)*86400000)):'';
  await adapter.prepareReviewSource(store,{from,to});
  const list=await adapter.listReviewConversations(store,{from,to,max:config.maxHistory});
  targets=list.items||[];truncated=list.truncated===true;
  for(const item of targets)await readOne(item);
 }else{
  await ensureInbox(adapter,store,{goInbox});
  let list=await stabilizeInboxList(adapter,store,await adapter.listConversations(store));
  // Indices refer to the current DOM. Amazon may re-render or remove rows
  // after a conversation is opened, so remember the initial rows by content
  // and re-read the list after each conversation instead of trusting indices.
  const initialCount=(list.items||[]).length;
  const wanted=new Set((list.items||[]).slice(0,config.maxPerStore).map(itemKey));
  const seen=new Set();
  for(let guard=0;guard<wanted.size+1;guard++){
   const item=(list.items||[]).find(candidate=>wanted.has(itemKey(candidate))&&!seen.has(itemKey(candidate)));
   if(!item)break;
   seen.add(itemKey(item));targets.push(item);
   await readOne(item);
   if(seen.size>=wanted.size)break;
   let refreshed=null;
   try{const probe=await adapter.listConversations(store);if(probe?.items?.length)refreshed=await stabilizeInboxList(adapter,store,probe)}catch{}
   if(!refreshed){
    if(typeof goBack==='function'){try{await goBack(store)}catch(error){errors.push('返回列表失败：'+String(error?.message||error).slice(0,120))}}
    for(let attempt=1;attempt<=12&&!refreshed;attempt++){
     await new Promise(resolve=>setTimeout(resolve,1000));
     try{const probe=await adapter.listConversations(store);if(probe?.items?.length)refreshed=await stabilizeInboxList(adapter,store,probe)}catch{}
    }
   }
   if(!refreshed)break;
   list=refreshed;
  }
  if(errors.length===0&&unparsed===0&&targets.length===threads.length&&seen.size>=wanted.size&&initialCount<=config.maxPerStore)activeThreadIds=threads.map(thread=>thread.external_thread_id);
  // Leave the store browser on the inbox for the next sync instead of on the
  // last opened conversation.
  if(targets.length&&typeof goBack==='function'){
   try{const probe=await adapter.listConversations(store);if(!probe?.items?.length)await goBack(store)}catch{}
  }
 }
 if(config.closeAfterSync){try{await adapter.closeStore(store)}catch{}}
 const finished_at=new Date().toISOString();
 const runId=randomUUID();
 await platformFetch(config,'/api/internal/amazon/ingest',{method:'POST',body:JSON.stringify({
  run:{run_id:runId,store_id:source.store_id,source_kind:'ziniao',trigger:trigger||'manual',mode,range_days:Number(rangeDays)||0,status:errors.length&&threads.length===0?'failed':'done',started_at,finished_at,error:errors.slice(0,3).join('；'),stats:{scanned:targets.length,threads:threads.length,messages:threads.reduce((sum,t)=>sum+t.messages.length,0),unparsed,truncated,errors:errors.length,imagesUploaded:imagesUploaded,imageErrors:imageErrors,activeSnapshotComplete:activeThreadIds!==null}},
  threads,
  ...(activeThreadIds!==null?{active_threads:activeThreadIds}:{}),
 })});
 return {run_id:runId,scanned:targets.length,threads:threads.length,messages:threads.reduce((sum,t)=>sum+t.messages.length,0),unparsed,truncated,errors,imagesUploaded,imageErrors,activeThreads:activeThreadIds};
}
export async function startConnector({config}={}){
 config=config||connectorConfig();
 if(!config.token)throw new Error('缺少平台连接器令牌：设置 KEFU_PLATFORM_TOKEN 或传入 --token');
 const logger={warn:message=>console.error(message),info:()=>{}};
 const ziniao=makeZiniaoClient(config,logger);
 const adapter=createAmazonAdapter({ziniao,settings:{cliEnabled:{ziniao:true},channelEnabled:{amazon:true}},logger});
 let sources=[],knownStores=[],stopped=false,timer=null,nextAuto=config.once?Infinity:Date.now()+Math.min(30000,config.autoSyncMs||30000);
 async function refresh(){
  const [data,stores]=await Promise.all([platformFetch(config,'/api/internal/amazon/config'),adapter.listStores()]);
  sources=filterByAllowList((data.sources||[]).filter(item=>item.kind==='ziniao'),item=>item.external_key,config.allowStoreIds);
  knownStores=filterByAllowList(stores,store=>store.storeId,config.allowStoreIds);
 }
 async function heartbeat(){
  try{await platformFetch(config,'/api/internal/amazon/heartbeat',{method:'POST',body:JSON.stringify({available:knownStores.map(store=>({kind:'ziniao',external_key:store.storeId,label:store.storeName})),version:'ziniao-connector-1'})})}catch(error){console.error('心跳失败：'+error.message)}
 }
 const goInbox=async target=>{
  const result=await ziniao.call(['page','exec','--store-id',target.storeId,'--script',`location.href=${JSON.stringify(INBOX_URL)}`],{timeoutMs:20000});
  if(!result.ok)throw new Error(result.error?.message||'返回会话列表失败');
 };
 async function handle(command){
  const payload=command.payload||{};
  try{
   const source=sources.find(item=>item.store_id===command.store_id&&item.kind==='ziniao')||(await refresh().then(()=>sources.find(item=>item.store_id===command.store_id&&item.kind==='ziniao')));
   if(!source)throw new Error('平台未绑定紫鸟店铺来源');
   const store=knownStores.find(item=>String(item.storeId)===String(source.external_key));
   if(!store)throw new Error('紫鸟账号下找不到店铺 '+source.external_key);
   if(command.command_type==='sync'||command.command_type==='sync_history'){
    const mode=command.command_type==='sync_history'?'history':'new';
    const summary=await syncStore({adapter,store,source,mode,rangeDays:payload.range_days,config,trigger:mode==='history'?'history':'manual',goBack:goInbox,goInbox});
    await platformFetch(config,'/api/internal/amazon/commands/'+command.command_id+'/result',{method:'POST',body:JSON.stringify({status:'done',result:{threads:summary.threads,messages:summary.messages,unparsed:summary.unparsed,truncated:summary.truncated,imagesUploaded:summary.imagesUploaded||0,imageErrors:summary.imageErrors||0}})});
    console.log(`同步完成：${summary.scanned} 个会话，${summary.threads} 个有效，${summary.messages} 条消息，图片上传 ${summary.imagesUploaded||0} 张，未识别 ${summary.unparsed}${summary.truncated?'（有截断）':''}`);
   }else if(command.command_type==='fill_reply'){
    if(!payload.external_thread_id)throw new Error('指令缺少紫鸟会话 ID');
    const replyAttachments=Array.isArray(payload.attachments)?payload.attachments:[];
    if(!payload.text&&!replyAttachments.length)throw new Error('指令缺少回复正文或图片');
    if(replyAttachments.length>5)throw new Error('单条回复图片不能超过 5 张');
    let tempDir=null;
    try{
     const localFiles=[];
     if(replyAttachments.length){
      tempDir=await mkdtemp(join(tmpdir(),'amz-ziniao-reply-'));
      for(const [index,attachment] of replyAttachments.entries()){
       if(!attachment?.id)throw new Error('回复图片缺少标识');
       const bytes=await platformDownloadAttachment(config,attachment.id);
       const name=`attachment-${index+1}${ATTACHMENT_EXT[attachment.type]||'.img'}`;
       const local=join(tempDir,name);
       await writeFile(local,bytes);
       localFiles.push(local);
      }
     }
     const result=await adapter.fillComposer(store,String(payload.text||''),{caseId:payload.external_thread_id,attachments:localFiles});
     await platformFetch(config,'/api/internal/amazon/commands/'+command.command_id+'/result',{method:'POST',body:JSON.stringify({status:'done',result:{filled:result?.filled===true,length:String(payload.text||'').length,attachments:localFiles.length,attachmentStage:result?.attachmentStage||'',url:result?.url||'',located:true}})});
     console.log('已填入紫鸟回复框（图片 '+localFiles.length+' 张），等待人工发送：'+payload.external_thread_id);
    }finally{if(tempDir)await rm(tempDir,{recursive:true,force:true}).catch(()=>{})}
   }else throw new Error('紫鸟连接器不支持的指令：'+command.command_type);
  }catch(error){
   const uncertain=/timeout|aborted/i.test(error.message||'');
   console.error('指令执行失败：'+(error.message||String(error)));
   try{await platformFetch(config,'/api/internal/amazon/commands/'+command.command_id+'/result',{method:'POST',body:JSON.stringify({status:uncertain?'uncertain':'failed',error:(error.message||String(error)).slice(0,500)})})}catch{}
  }
 }
 async function autoSync(){
  if(!config.autoSyncMs||stopped)return;
  try{
   await refresh();
   for(const source of sources){
    const store=knownStores.find(item=>String(item.storeId)===String(source.external_key));
    if(!store){console.error('自动同步跳过：紫鸟账号下找不到店铺 '+source.external_key);continue}
    try{
     const summary=await syncStore({adapter,store,source,mode:'new',rangeDays:7,config,trigger:'auto',goBack:goInbox,goInbox});
     console.log(`自动同步完成：${store.storeName} ${summary.scanned} 个会话，${summary.threads} 个有效，${summary.messages} 条消息，图片上传 ${summary.imagesUploaded||0} 张，未识别 ${summary.unparsed}${summary.truncated?'（有截断）':''}`);
    }catch(error){console.error(`自动同步失败：${store.storeName} `+String(error?.message||error).slice(0,240))}
   }
  }catch(error){console.error('自动同步失败：'+String(error?.message||error).slice(0,240))}
 }
 async function poll(){
  if(stopped)return;
  try{const claimed=await platformFetch(config,'/api/internal/amazon/commands/claim',{method:'POST',body:JSON.stringify({limit:1})});if(claimed?.command){await handle(claimed.command);if(['sync','sync_history'].includes(claimed.command.command_type))nextAuto=Date.now()+config.autoSyncMs}}catch(error){console.error('领取指令失败：'+(error.message||String(error)))}
  if(!stopped&&!config.once&&config.autoSyncMs>0&&Date.now()>=nextAuto){await autoSync();nextAuto=Date.now()+config.autoSyncMs}
  if(!stopped)timer=setTimeout(poll,config.pollMs);
 }
 await refresh();
 await heartbeat();
 const heartbeatTimer=setInterval(heartbeat,config.heartbeatMs);
 console.log('紫鸟连接器已启动：'+sources.length+' 个来源 → '+config.platform);
 if(config.once){await poll();return}
 await poll();
 await new Promise(resolve=>{
  const stop=()=>{stopped=true;clearTimeout(timer);clearInterval(heartbeatTimer);resolve()};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
 });
}
if(process.argv[1]&&process.argv[1].endsWith('ziniao.mjs'))startConnector().catch(error=>{console.error(error.message||String(error));process.exitCode=1});
