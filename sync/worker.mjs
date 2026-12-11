const ORIGIN='https://zeas0608.github.io';
const SCHEMA='CREATE TABLE IF NOT EXISTS collection_state (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL)';
const headers={'Access-Control-Allow-Origin':ORIGIN,'Access-Control-Allow-Methods':'GET, PUT, POST, OPTIONS','Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Max-Age':'86400','Cache-Control':'no-store','Content-Type':'application/json; charset=utf-8','X-Content-Type-Options':'nosniff','Vary':'Origin'};
const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers});
function cleanState(value){
 if(!value||!Array.isArray(value.rows)||value.rows.length>500)throw Error('名簿が不正です。');
 const fee=value.fee;
 if(fee!==null&&(!Number.isSafeInteger(fee)||fee<0||fee>9999999))throw Error('金額が不正です。');
 const seen=new Set();
 const rows=value.rows.map(r=>{
  if(!r||!['1年','2年','3年','4年'].includes(r.grade)||typeof r.name!=='string'||!r.name.trim()||r.name.length>80||typeof r.paid!=='boolean'||typeof r.reading!=='string'||r.reading.length>80)throw Error('参加者データが不正です。');
  const key=JSON.stringify([r.grade,r.name]);if(seen.has(key))throw Error('同じ学年・氏名が重複しています。');seen.add(key);
  return {grade:r.grade,name:r.name,paid:r.paid,reading:r.reading};
 });
 return {rows,fee};
}
function paymentChange(state,p){
 if(!p||typeof p.expected!=='boolean'||typeof p.paid!=='boolean'||p.expected===p.paid)throw Error('回収操作が不正です。');
 const row=state.rows.find(r=>r.grade===p.grade&&r.name===p.name);
 if(!row||row.paid!==p.expected||state.fee!==p.fee)return null;
 return {fee:state.fee,rows:state.rows.map(r=>r===row?{...r,paid:p.paid}:r)};
}
async function read(db){const r=await db.prepare('SELECT revision,payload FROM collection_state WHERE id=1').first();return r?{revision:r.revision,...JSON.parse(r.payload)}:null;}
async function write(db,rev,state){
 const json=JSON.stringify(state);
 const result=rev===0?await db.prepare('INSERT OR IGNORE INTO collection_state (id,revision,payload) VALUES (1,1,?)').bind(json).run():await db.prepare('UPDATE collection_state SET revision=revision+1,payload=? WHERE id=1 AND revision=?').bind(json,rev).run();
 return result.meta.changes===1?{revision:rev+1,...state}:null;
}
async function authorized(req,env){
 if(typeof env.SHARE_CODE!=='string'||env.SHARE_CODE.length<16)return false;
 const supplied=req.headers.get('Authorization')||'';
 if(!supplied.startsWith('Bearer ')||supplied.length>300)return false;
 const enc=new TextEncoder(),hash=async s=>new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(s)));
 const a=await hash(supplied.slice(7)),b=await hash(env.SHARE_CODE);let diff=0;for(let i=0;i<a.length;i++)diff|=a[i]^b[i];return diff===0;
}
export default {
 async fetch(req,env){
  const url=new URL(req.url);
  if(url.pathname!=='/state'&&url.pathname!=='/payment')return reply({error:'Not found'},404);
  if(req.headers.get('Origin')&&req.headers.get('Origin')!==ORIGIN)return reply({error:'Origin not allowed'},403);
  if(req.method==='OPTIONS')return new Response(null,{status:204,headers});
  if(!env.SHARE_CODE||env.SHARE_CODE.length<16)return reply({error:'サーバーの共有コードが未設定です。'},503);
  if(!await authorized(req,env))return reply({error:'共有コードが違います。'},401);
  try{
   if(!env.DB)return reply({error:'D1データベースが未接続です。'},503);
   const db=typeof env.DB.withSession==='function'?env.DB.withSession('first-primary'):env.DB;
   await db.prepare(SCHEMA).run();
   if(req.method==='GET'&&url.pathname==='/state')return reply({state:await read(db)});
   if(!((req.method==='PUT'&&url.pathname==='/state')||(req.method==='POST'&&url.pathname==='/payment')))return reply({error:'Method not allowed'},405);
   const bodyText=await req.text();if(bodyText.length>150000)return reply({error:'データが大きすぎます。'},413);
   let body;try{body=JSON.parse(bodyText);}catch{return reply({error:'JSONが不正です。'},400);}
   if(url.pathname==='/state'){
    let next;try{next=cleanState(body);}catch(e){return reply({error:e.message},400);}
    if(!Number.isSafeInteger(body.revision)||body.revision<0)return reply({error:'更新番号が不正です。'},400);
    const result=await write(db,body.revision,next);
    return result?reply({state:result}):reply({error:'相方が先に更新しました。最新の名簿を確認してください。',state:await read(db)},409);
   }
   for(let i=0;i<6;i++){
    const current=await read(db);if(!current)return reply({error:'共有名簿が未作成です。'},409);
    let next;try{next=paymentChange(current,body);}catch(e){return reply({error:e.message},400);}
    if(!next)return reply({error:'相方が回収状態または金額を変更しました。現金を受け取る前に確認してください。',state:current},409);
    const result=await write(db,current.revision,next);if(result)return reply({state:result});
   }
   return reply({error:'更新が重なりました。もう一度確認してください。',state:await read(db)},409);
  }catch(e){return reply({error:'共有サーバーに接続できません。'},503);}
 }
};