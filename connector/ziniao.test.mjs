import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {buildZiniaoThread,ensureInbox,filterByAllowList,parseAllowStoreIds,shaId,syncStore,connectorConfig,withinAttachmentRetention} from './ziniao.mjs';

const store={storeId:'27630232762680',storeName:'Amazon-Cozynome-管理员'};
const item={buyer:'Ara',subject:'Order inquiry from Amazon customer Ara',orderId:'112-5359557-5445037',caseId:'case-abc',index:0};
const thread={
 url:'https://sellercentral.amazon.com/messaging/inbox-v3?cc=case-abc&fi=responseNeeded',
 buyer:'Ara',
 orderId:'112-5359557-5445037',
 topic:'Order inquiry',
 messages:[
  {dir:'in',dateRaw:'2026年12月31日 下午6:33',body:'Message: Can you send the plastic pieces only?',hasAttachment:false},
  {dir:'out',dateRaw:'2026年12月31日 下午6:40',body:'We will send the missing pieces.',hasAttachment:false},
 ],
};
test('Ziniao thread is normalized with stable message IDs and no buyer email',()=>{
 const result=buildZiniaoThread({store,item,thread});
 assert.equal(result.external_thread_id,'case-abc');
 assert.equal(result.buyer_name,'Ara');
 assert.equal(result.order_id,'112-5359557-5445037');
 assert.equal(result.buyer_alias,'');
 assert.equal(result.messages.length,2);
 assert.deepEqual(result.messages.map(m=>m.role),['buyer','seller']);
 assert.match(result.messages[0].body_text,/plastic pieces/);
 assert.equal(result.messages[0].external_message_id.startsWith('ziniao:'),true);
 const again=buildZiniaoThread({store,item,thread});
 assert.deepEqual(again.messages.map(m=>m.external_message_id),result.messages.map(m=>m.external_message_id));
});
test('seller-only and empty conversations are not pushed as buyer threads',()=>{
 assert.equal(buildZiniaoThread({store,item:{...item,caseId:'x'},thread:{url:'https://sellercentral.amazon.com/messaging/inbox-v3?cc=x',buyer:'Ara',messages:[{dir:'out',dateRaw:'Dec 31, 2026 6:40 PM',body:'We replied'}]}}),null);
 assert.equal(buildZiniaoThread({store,item,thread:{url:'',buyer:'',messages:[]}}),null);
});
test('stable hash helper is deterministic',()=>{
 assert.equal(shaId('abc'),shaId('abc'));assert.notEqual(shaId('abc'),shaId('abd'));
});
test('pilot allowlist keeps only Cozynome when configured',()=>{
 const allow=parseAllowStoreIds('27630232762680, 27630232762680');
 assert.deepEqual(allow,['27630232762680']);
 const stores=[{storeId:'27630232762680',storeName:'Amazon-Cozynome-管理员'},{storeId:'27310530261962',storeName:'Amazon-SevenVanity-管理员'}];
 assert.deepEqual(filterByAllowList(stores,store=>store.storeId,allow).map(store=>store.storeName),['Amazon-Cozynome-管理员']);
 assert.equal(filterByAllowList(stores,store=>store.storeId,[]).length,2);
});
test('syncStore pushes a current-inbox snapshot with run stats',async()=>{
 let received=null;
 const server=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  received={path:req.url,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))};
  res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const adapter={
   prepare:async()=>{},
   listConversations:async()=>({items:[{...item,index:0}]}),
   readConversation:async()=>({...thread,url:'https://sellercentral.amazon.com/messaging/inbox-v3?cc=case-abc&fi=responseNeeded'}),
   closeStore:async()=>{},
  };
  const config={platform:'http://127.0.0.1:'+server.address().port,token:'fixture-token',maxPerStore:50,maxHistory:50,closeAfterSync:false};
  const summary=await syncStore({adapter,store,source:{store_id:'amz_uk'},mode:'new',rangeDays:7,config,trigger:'manual'});
  assert.equal(summary.scanned,1);assert.equal(summary.threads,1);assert.equal(summary.messages,2);
  assert.equal(received.path,'/api/internal/amazon/ingest');
  assert.equal(received.body.run.source_kind,'ziniao');assert.equal(received.body.run.store_id,'amz_uk');
  assert.equal(received.body.threads[0].external_thread_id,'case-abc');
  assert.equal(received.body.threads[0].buyer_alias,'');
  assert.deepEqual(received.body.active_threads,['case-abc']);
  assert.deepEqual(summary.activeThreads,['case-abc']);
 }finally{await new Promise(resolve=>server.close(resolve))}
});

test('inbox readiness falls back to the list script after a bridge timeout',async()=>{
 let attempts=0;
 const adapter={
  prepare:async()=>{throw new Error('导航到买家消息 失败：等待紫鸟浏览器 Bridge 返回超时（1分钟）')},
  listConversations:async()=>{attempts+=1;if(attempts<3)throw new Error('TARGET_NOT_IN_RAW_LIST');return {items:[{...item}]}},
 };
 const ok=await ensureInbox(adapter,store,{logger:{warn:()=>{}},sleepMs:1,attempts:5});
 assert.equal(ok,true);assert.equal(attempts,3);
 await assert.rejects(()=>ensureInbox({prepare:async()=>{throw new Error('店铺未登录')},listConversations:async()=>({items:[]})},store,{logger:{warn:()=>{}},sleepMs:1}),/店铺未登录/);
});

test('syncStore follows rows whose list index changes and returns from a thread view',async()=>{
 let received=null;
 const server=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);received=JSON.parse(Buffer.concat(chunks).toString('utf8'));res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const first={...item,caseId:'case-a',orderId:'111-1111111-1111111',buyer:'Ara',index:0};
  const second={...item,caseId:'case-b',orderId:'222-2222222-2222222',buyer:'Bao',subject:'Second thread',index:1};
  let visible=[first,second],inThread=false,backCalls=0;
  const adapter={
   prepare:async()=>{},
   listConversations:async()=>({items:inThread?[]:visible.map((entry,index)=>({...entry,index}))}),
   readConversation:async(targetStore,current)=>{
    assert.equal(targetStore.storeId,store.storeId);
    assert.equal(visible.findIndex(entry=>entry.caseId===current.caseId),current.index);
    inThread=true;
    // Amazon removes the replied thread from responseNeeded and hides the list while reading.
    visible=visible.filter(entry=>entry.caseId!==current.caseId);
    return {...thread,url:'https://sellercentral.amazon.com/messaging/inbox-v3?cc='+current.caseId+'&fi=responseNeeded',buyer:current.buyer,orderId:current.orderId};
   },
   closeStore:async()=>{},
  };
  const config={platform:'http://127.0.0.1:'+server.address().port,token:'fixture-token',maxPerStore:50,maxHistory:50,closeAfterSync:false};
  const summary=await syncStore({adapter,store,source:{store_id:'amz_uk'},mode:'new',rangeDays:7,config,trigger:'manual',goBack:async()=>{backCalls+=1;inThread=false;}});
  assert.equal(backCalls,2);assert.equal(inThread,false);
  assert.equal(summary.scanned,2);assert.equal(summary.threads,2);assert.equal(summary.unparsed,0);
  assert.deepEqual(received.threads.map(entry=>entry.external_thread_id).sort(),['case-a','case-b']);
 }finally{await new Promise(resolve=>server.close(resolve))}
});

test('attachment-only buyer messages keep the image and upload it before ingest',async()=>{
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2c1sAAAAASUVORK5CYII=','base64');
 const recentIso=new Date(Date.now()-3600000).toISOString();
 let uploaded=null,received=null;
 const server=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const raw=Buffer.concat(chunks);
  if(req.url.startsWith('/api/internal/amazon/attachments?')){uploaded={url:req.url,bytes:raw};res.writeHead(201,{'content-type':'application/json'});res.end(JSON.stringify({ok:true,attachment:{id:'amatt_test',name:'photo.jpg',type:'image/jpeg',size:raw.length}}));return}
  received=JSON.parse(raw.toString('utf8'));res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const adapter={
   prepare:async()=>{},listConversations:async()=>({items:[{...item,index:0}]}),
   readConversation:async()=>({url:'https://sellercentral.amazon.com/messaging/inbox-v3?cc=case-image&fi=responseNeeded',buyer:'Ara',orderId:'112-5359557-5445037',topic:'Photo',messages:[{dir:'in',dateRaw:recentIso,body:'',hasAttachment:true,attachments:[{name:'photo.jpg',path:'/messaging/api/global/cases/case-image/messages/m1/attachments/1'}]}]}),
   readAttachment:async(_store,path,opts)=>{assert.match(path,/attachments\/1$/);assert.ok(opts.maxBytes>=png.length);return {base64:png.toString('base64'),size:png.length,type:'application/octet-stream'}},
   closeStore:async()=>{},
  };
  const config={platform:'http://127.0.0.1:'+server.address().port,token:'fixture-token',maxPerStore:50,maxHistory:50,closeAfterSync:false};
  const summary=await syncStore({adapter,store,source:{store_id:'amz_uk'},mode:'new',rangeDays:7,config,trigger:'auto'});
  assert.equal(uploaded.bytes.length,png.length);assert.match(uploaded.url,/source_kind=ziniao/);assert.match(uploaded.url,/external_attachment_id=ziniao/);assert.match(uploaded.url,/message_at=/);
  assert.equal(summary.imagesUploaded,1);assert.equal(summary.imageErrors,0);assert.equal(summary.threads,1);
  const message=received.threads[0].messages[0];
  assert.equal(message.body_text,'');assert.equal(message.attachments[0].attachment_id,'amatt_test');
  assert.equal('_download_path' in message.attachments[0],false);assert.equal(received.threads[0].messages[0].attachments[0].name,'photo.jpg');
 }finally{await new Promise(resolve=>server.close(resolve))}
});
test('Ziniao attachment retention follows the buyer message date',()=>{
 const now=Date.parse('2027-04-01T00:00:00.000Z');
 assert.equal(withinAttachmentRetention(new Date(now-90*86400000+1000).toISOString(),now),true);
 assert.equal(withinAttachmentRetention(new Date(now-90*86400000-1000).toISOString(),now),false);
 assert.equal(withinAttachmentRetention('1970-01-01T00:00:00.000Z',now),false);
 assert.equal(withinAttachmentRetention('',now),false);
});
test('Ziniao auto sync interval is configurable',()=>{
 const old=process.env.ZINIAO_AUTO_SYNC_MS;process.env.ZINIAO_AUTO_SYNC_MS='120000';
 try{const cfg=connectorConfig([]);assert.equal(cfg.autoSyncMs,120000)}finally{if(old===undefined)delete process.env.ZINIAO_AUTO_SYNC_MS;else process.env.ZINIAO_AUTO_SYNC_MS=old}
});
