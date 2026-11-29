const assert=require('assert');
const links=require('./cloneLinks.js');
// ---- link parser tests
assert.deepStrictEqual(links.parseRef('https://t.me/c/1234567890/5/77'),{chat:'-1001234567890',topic:5,msgId:77});
assert.deepStrictEqual(links.parseRef('https://t.me/somechan/12?single'),{chat:'@somechan',topic:null,msgId:12});
assert.deepStrictEqual(links.parseRef('https://t.me/b/mybot/4321'),{chat:'@mybot',topic:null,msgId:4321});
assert.deepStrictEqual(links.parseLine('https://t.me/xxxx/1001-1010'),{chat:'@xxxx',topic:null,start:1001,end:1010});
assert.deepStrictEqual(links.parseLine('https://t.me/c/123456/101 - https://t.me/c/123456/120'),{chat:'-100123456',topic:null,start:101,end:120});
assert.throws(()=>links.parseLine('https://t.me/a_chan/9 - https://t.me/b_chan/10'));
assert.throws(()=>links.parseLine('https://t.me/a_chan/10 - https://t.me/a_chan/9'));
const pl=links.parsePlaylist('https://t.me/a_chan/1\nnot a link!\n@b_chan'); assert.equal(pl.items.length,2); assert.equal(pl.errors.length,1);
assert.deepStrictEqual(links.parseLine('https://t.me/c/123456/101 - 120'),{chat:'-100123456',topic:null,start:101,end:120});
console.log('link parser OK');

// ---- engine tests with a fake GramJS client
const {Api}=require('telegram');
const os=require('os'),fs=require('fs');
process.env.CLONE_DATA_DIR=fs.mkdtempSync(os.tmpdir()+'/cl-');
const routes=require('./cloneRoutes.js');
const T=routes.__test;
function mk(n,{missing=[],kinds={}}={}){const msgs={};for(let i=1;i<=n;i++){if(missing.includes(i))continue;
 msgs[i]={className:'Message',id:i,media:kinds[i]==='photo'?{photo:{}}:null,noforwards:false};}return msgs;}
function fakeClient(msgs,{floodAt=null,onForward}={}){
 const sent=[];let calls=0,flooded=false;
 return {sent,
  getDialogs:async()=>{},
  getEntity:async(r)=>({id:String(r).replace(/\D/g,''),className:'Channel',noforwards:false,title:'t'}),
  getInputEntity:async(e)=>e,
  getMessages:async(src,{ids,limit})=>{ if(limit) return [msgs[Math.max(...Object.keys(msgs).map(Number))]]; return ids.map(i=>msgs[i]); },
  invoke:async(req)=>{ calls++; if(floodAt!==null&&calls===floodAt&&!flooded){flooded=true;const e=new Error('A wait of 1 seconds is required');e.seconds=1;throw e;}
    if(req.id.length>100) throw new Error('too many'); if(!req.dropAuthor) throw new Error('dropAuthor lost'); sent.push(...req.id); if(onForward)await onForward(req); return {};}
 };}
function job(extra={}){return Object.assign({id:'j'+Math.random(),owner:'1',items:[{chat:'-1001',topic:null,start:1,end:null}],rangeIdx:0,destination:'-1002',destTopic:null,types:['photo','video','audio','pdf','document','text','other'],dropAuthor:true,fallback:false,cursor:0,done:0,total:0,forwarded:0,uploaded:0,skipped:0,failed:0,inflight:[],status:'running'},extra);}
(async()=>{
 // 1) 1000 msgs, some deleted -> forwarded in <=100 chunks, in order, no dups
 let msgs=mk(1000,{missing:[5,6,7,500]}); let c=fakeClient(msgs); let j=job();
 let dst={id:'1002',className:'Channel'};
 await T.runRange(c,j,j.items[0],dst,dst,'1002');
 assert.equal(c.sent.length,996); assert.deepStrictEqual(c.sent,[...c.sent].sort((a,b)=>a-b)); assert.equal(new Set(c.sent).size,996);
 assert.equal(j.cursor,1000); assert.equal(j.done,1000); assert.equal(j.skipped,4);
 console.log('full range OK: 996 forwarded, 4 skipped, in order');
 // 2) type filter
 msgs=mk(300,{kinds:{10:'photo',250:'photo'}}); c=fakeClient(msgs); j=job({types:['photo']});
 await T.runRange(c,j,j.items[0],dst,dst,'1002'); assert.deepStrictEqual(c.sent,[10,250]); console.log('type filter OK');
 // 3) flood wait auto-retry
 msgs=mk(250); c=fakeClient(msgs,{floodAt:2}); j=job();
 await T.runRange(c,j,j.items[0],dst,dst,'1002'); assert.equal(c.sent.length,250); assert.equal(new Set(c.sent).size,250); console.log('flood-wait auto retry OK (no loss, no dups)');
 // 4) pause mid-run then resume -> no duplicates
 msgs=mk(1000); j=job(); let n=0;
 c=fakeClient(msgs,{onForward:async()=>{ if(++n===3) j.status='paused'; }});
 await T.runRange(c,j,j.items[0],dst,dst,'1002'); const first=[...c.sent]; assert(first.length<1000);
 j.status='running'; const c2=fakeClient(msgs); await T.runRange(c2,j,j.items[0],dst,dst,'1002');
 const all=[...first,...c2.sent]; assert.equal(all.length,1000); assert.equal(new Set(all).size,1000); console.log('pause/resume OK: 1000 sent, 0 duplicates');
 // 5) protected source refused
 c=fakeClient(mk(10)); c.getEntity=async()=>({id:'1',className:'Channel',noforwards:true}); j=job();
 await assert.rejects(()=>T.runRange(c,j,j.items[0],dst,dst,'1002'),/protected content/); assert.equal(c.sent.length,0); console.log('protected source refused OK');
 // 6) topic filter
 msgs=mk(50); for(let i=1;i<=50;i++) msgs[i].replyTo={forumTopic:true,replyToMsgId:i%2?7:9}; c=fakeClient(msgs); j=job({items:[{chat:'-1001',topic:7,start:1,end:50}]});
 await T.runRange(c,j,j.items[0],dst,dst,'1002'); assert.equal(c.sent.length,25); assert(c.sent.every(i=>i%2===1)); console.log('topic filter OK');
 // 7) Explicit re-upload, concurrent preparation and ordered delivery.
 msgs=mk(4); for(const m of Object.values(msgs)) m.media={document:{size:7,mimeType:'application/pdf',attributes:[{fileName:m.id+'.pdf'}]}};
 msgs[2].noforwards=true;
 c=fakeClient(msgs); j=job({mode:'reupload'}); let active=0, peak=0;
 c.downloadMedia=async(m,o)=>{active++;peak=Math.max(peak,active);try{await new Promise(r=>setTimeout(r,20));await o.outputFile.write(Buffer.alloc(7,m.id));}finally{active--;}};
 c.sendFile=async(d,o)=>{const buf=fs.readFileSync(o.file.path);assert.equal(buf.length,7);c.sent.push(buf[0]);o.progressCallback(1);};
 await T.runRange(c,j,j.items[0],dst,dst,'1002');
 assert.deepStrictEqual(c.sent,[1,3,4]);assert.equal(j.uploaded,3);assert.equal(j.protectedSkipped,1);assert.equal(j.cursor,4);assert(peak>1&&peak<=3);
 assert.equal(fs.readdirSync(process.env.CLONE_DATA_DIR).filter(f=>f.startsWith('transfer-')).length,0);
 console.log('reupload ordered, bounded and protected message skipped OK');
 // 8) Protected source refused even in explicit re-upload mode.
 c=fakeClient(msgs); c.getEntity=async()=>({id:'1',className:'Channel',noforwards:true}); j=job({mode:'reupload'});
 await assert.rejects(()=>T.runRange(c,j,j.items[0],dst,dst,'1002'),/protected content/);
 assert.equal(c.sent.length,0);
 // 9) Incomplete media cannot be sent and has no uncertain delivery marker.
 c=fakeClient(mk(1));j=job({mode:'reupload'});const m={id:1,className:'Message',media:{document:{size:7,mimeType:'application/pdf'}}};
 c.downloadMedia=async(m,o)=>{await o.outputFile.write(Buffer.alloc(3));};
 await assert.rejects(()=>T.reuploadGroup(c,j,dst,[m]),/Incomplete media download/);
 assert.deepStrictEqual(j.inflight,[]);assert.equal(j.cursor,0);
 assert.equal(fs.readdirSync(process.env.CLONE_DATA_DIR).filter(f=>f.startsWith('transfer-')).length,0);
 console.log('protected source and incomplete media rejected OK');
 // 10) Bounded safe-read retry and protection rejection.
 j=job(); let tries=0;
 assert.equal(await T.retryRead(j,async()=>{if(++tries===1)throw new Error('ECONNRESET');return 17;},async()=>{}),17);
 assert.equal(tries,2);
 tries=0; await assert.rejects(()=>T.retryRead(j,async()=>{tries++;throw new Error('Protected content');},async()=>{}),/Protected content/);assert.equal(tries,1);
 // 11) Skip genuinely empty text, then stop on uncertain send without advancing.
 j=job({mode:'reupload'});c=fakeClient(mk(3));let sends=0;
 c.sendMessage=async()=>{sends++;throw new Error('ECONNRESET');};
 await assert.rejects(()=>T.reuploadGroup(c,j,dst,[{id:1,message:''},{id:2,message:'hello'},{id:3,message:'next'}]),/ECONNRESET/);
 assert.equal(j.cursor,1);assert.equal(j.skipped,1);assert.deepStrictEqual(j.inflight,[2]);assert.equal(sends,1);
 // 12) Explicit empty-message rejection allows retry of same message.
 j=job({mode:'reupload'});c.sendMessage=async()=>{throw new Error('MESSAGE_EMPTY');};
 await assert.rejects(()=>T.reuploadGroup(c,j,dst,[{id:1,message:'hello'}]),/MESSAGE_EMPTY/);
 assert.equal(j.cursor,0);assert.deepStrictEqual(j.inflight,[]);
 // 13) Restart recovery preserves manual pause and uncertain delivery.
 const cases=[{id:'recover-safe',status:'running',cursor:193,inflight:[]},{id:'recover-uncertain',status:'running',cursor:193,inflight:[194]},{id:'recover-manual',status:'paused',cursor:193,inflight:[]}];
 for(const x of cases)fs.writeFileSync(process.env.CLONE_DATA_DIR+'/'+x.id+'.json',JSON.stringify(x));
 T.load();
 assert.equal(T.jobs.get('recover-safe').recoverOnLogin,true);
 assert.equal(T.jobs.get('recover-safe').cursor,193);
 assert.equal(T.jobs.get('recover-uncertain').recoverOnLogin,false);
 assert.notEqual(T.jobs.get('recover-manual').recoverOnLogin,true);
 console.log('safe read retry, empty text, uncertain delivery and restart checkpoint tests OK');
 fs.rmSync(process.env.CLONE_DATA_DIR,{recursive:true,force:true});
 process.exit(0);
})().catch(e=>{console.error('FAIL',e);process.exit(1)});
