const PAGE='https://kqede0113.github.io/meal-calendar/';
const ID=/^[a-zA-Z0-9_-]{1,80}$/, KEY=/^[a-zA-Z0-9_-]{43}$/, MONTH=/^(?:19\d{2}|[2-9]\d{3})-(?:0[1-9]|1[0-2])$/;
const FIELDS='id,date,amount,member_id AS memberId,eating_out AS eatingOut,version';
const LOCKED_NAMES=['Kqede','ゆかだよんよん'];
const LOCK_MESSAGE='この共有はKqedeとゆかだよんよんで確定しています。新しい端末や名前では入れません。';
class HttpError extends Error{constructor(status,message){super(message);this.status=status;}}
export async function digest(value){const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');}
function newKey(){return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');}
function cleanName(value){if(typeof value!=='string')throw new HttpError(400,'名前を入力してください。');const name=value.normalize('NFKC').trim();if(!name||name.length>30||/[\u0000-\u001f\u007f]/.test(name))throw new HttpError(400,'名前は30文字以内で入力してください。');return name;}
export function validEntry(e){if(!e||typeof e.id!=='string'||!ID.test(e.id)||typeof e.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(e.date)||!MONTH.test(e.date.slice(0,7)))return false;const d=new Date(e.date+'T12:00:00Z');return !Number.isNaN(d.getTime())&&d.toISOString().slice(0,10)===e.date&&Number.isSafeInteger(e.amount)&&e.amount>=0&&e.amount<=99999999;}
function eatingOutFlag(entry){if(!Object.hasOwn(entry,'eatingOut')||entry.eatingOut===undefined)return null;if(entry.eatingOut===true||entry.eatingOut===1)return 1;if(entry.eatingOut===false||entry.eatingOut===0)return 0;throw new HttpError(400,'外食の指定を確認してください。');}
function samePurchase(old,entry,flag){return old.date===entry.date&&old.amount===entry.amount&&(flag===null||Number(old.eatingOut)===flag);}
async function body(request){if(!request.headers.get('content-type')?.startsWith('application/json'))throw new HttpError(415,'JSON形式で送信してください。');if(Number(request.headers.get('content-length')||0)>65536)throw new HttpError(413,'一度に送る記録が多すぎます。');const reader=request.body?.getReader();if(!reader)throw new HttpError(400,'入力内容を確認してください。');let size=0;const chunks=[];for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536){await reader.cancel();throw new HttpError(413,'一度に送る記録が多すぎます。');}chunks.push(value);}const buffer=new Uint8Array(size);let offset=0;for(const chunk of chunks){buffer.set(chunk,offset);offset+=chunk.length;}try{const input=JSON.parse(new TextDecoder().decode(buffer));if(!input||typeof input!=='object'||Array.isArray(input))throw Error();return input;}catch{throw new HttpError(400,'入力内容を確認してください。');}}
function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}});}
async function members(db,calendar){return(await db.prepare('SELECT id,name FROM members WHERE calendar_id=? ORDER BY rowid').bind(calendar).all()).results;}
async function authenticate(request,db){const match=/^Bearer ([a-zA-Z0-9_-]{43})$/.exec(request.headers.get('authorization')||'');if(!match)throw new HttpError(401,'共有リンクから開いてください。');const calendar=await digest(match[1]);if(!await db.prepare('SELECT id FROM calendars WHERE id=?').bind(calendar).first())throw new HttpError(401,'共有リンクを確認してください。');return calendar;}
function deviceKey(request){const key=request.headers.get('x-device-key');if(!KEY.test(key||''))throw new HttpError(401,'ページを更新して、この端末の名前を登録してください。');return key;}
async function device(request,db,calendar,required=true){
 const key=request.headers.get('x-device-key');let result=null;
 if(KEY.test(key||'')){
  const hash=await digest(key);
  result=await db.prepare('SELECT m.id,m.name FROM name_sessions s JOIN members m ON m.id=s.member_id AND m.calendar_id=s.calendar_id WHERE s.calendar_id=? AND s.device_hash=?').bind(calendar,hash).first();
  if(!result)result=await db.prepare('SELECT m.id,m.name FROM device_profiles d JOIN members m ON m.id=d.member_id AND m.calendar_id=d.calendar_id WHERE d.calendar_id=? AND d.device_hash=?').bind(calendar,hash).first();
 }
 if(!result&&required)throw new HttpError(401,'登録済みの名前を入力してください。');return result;
}
function normalizedName(value){return typeof value==='string'?value.normalize('NFKC').trim():'';}
function pairLocked(list){const names=new Set(list.map(m=>normalizedName(m.name)));return LOCKED_NAMES.every(name=>names.has(name));}
async function knownDevice(db,calendar,hash){if(await db.prepare('SELECT 1 AS ok FROM name_sessions WHERE calendar_id=? AND device_hash=?').bind(calendar,hash).first())return true;return !!await db.prepare('SELECT 1 AS ok FROM device_profiles WHERE calendar_id=? AND device_hash=?').bind(calendar,hash).first();}
async function registerDevice(request,db,calendar,input){
 const name=cleanName(input.name),hash=await digest(deviceKey(request)),list=await members(db,calendar);
 if(pairLocked(list)){
  if(!await knownDevice(db,calendar,hash))throw new HttpError(403,LOCK_MESSAGE);
  const person=list.find(m=>normalizedName(m.name)===name&&LOCKED_NAMES.includes(name));
  if(!person)throw new HttpError(403,LOCK_MESSAGE);
  await db.prepare('INSERT INTO name_sessions(calendar_id,device_hash,member_id) VALUES(?,?,?) ON CONFLICT(calendar_id,device_hash) DO UPDATE SET member_id=excluded.member_id').bind(calendar,hash,person.id).run();
  return {device:{id:person.id,name:person.name},members:list,locked:true};
 }
 let person=await db.prepare('SELECT id,name FROM members WHERE calendar_id=? AND name=?').bind(calendar,name).first();
 if(!person){
  try{person=await db.prepare('INSERT INTO members(id,calendar_id,name) SELECT ?,?,? WHERE (SELECT count(*) FROM members WHERE calendar_id=?)<2 RETURNING id,name').bind(crypto.randomUUID(),calendar,name,calendar).first();}catch{}
  if(!person)person=await db.prepare('SELECT id,name FROM members WHERE calendar_id=? AND name=?').bind(calendar,name).first();
  if(!person)throw new HttpError(409,'2人の名前が登録済みです。登録済みの名前を入力してください。');
 }
 await db.prepare('INSERT INTO name_sessions(calendar_id,device_hash,member_id) VALUES(?,?,?) ON CONFLICT(calendar_id,device_hash) DO UPDATE SET member_id=excluded.member_id').bind(calendar,hash,person.id).run();
 const updated=await members(db,calendar);
 return {device:person,members:updated,locked:pairLocked(updated)};
}
async function mintRecovery(db,calendar,actor){const code=newKey();await db.prepare('INSERT INTO recovery_codes(calendar_id,member_id,code_hash,created_at) VALUES(?,?,?,?) ON CONFLICT(calendar_id,member_id) DO UPDATE SET code_hash=excluded.code_hash,created_at=excluded.created_at').bind(calendar,actor.id,await digest(code),Date.now()).run();return {code,name:actor.name};}
async function redeemRecovery(request,db,calendar,input){
 const code=typeof input.code==='string'?input.code.trim():'';
 if(!KEY.test(code))throw new HttpError(400,'引き継ぎコードを確認してください。');
 const deviceHash=await digest(deviceKey(request)),limitId=await digest(`recover:${calendar}:${deviceHash}`);
 await db.prepare('DELETE FROM creation_limits WHERE id=? AND expires_at<?').bind(limitId,Date.now()).run();
 const limit=await db.prepare('INSERT INTO creation_limits(id,count,expires_at) VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1 WHERE count<30 RETURNING count').bind(limitId,Date.now()+86400000).first();
 if(!limit)throw new HttpError(429,'試した回数が多すぎます。しばらく待ってからもう一度お試しください。');
 const row=await db.prepare('SELECT member_id FROM recovery_codes WHERE calendar_id=? AND code_hash=?').bind(calendar,await digest(code)).first();
 const person=row&&await db.prepare('SELECT id,name FROM members WHERE calendar_id=? AND id=?').bind(calendar,row.member_id).first();
 if(!person)throw new HttpError(403,'引き継ぎコードを確認してください。');
 await db.prepare('INSERT INTO name_sessions(calendar_id,device_hash,member_id) VALUES(?,?,?) ON CONFLICT(calendar_id,device_hash) DO UPDATE SET member_id=excluded.member_id').bind(calendar,deviceHash,person.id).run();
 const list=await members(db,calendar);
 return {device:person,members:list,locked:pairLocked(list)};
}
async function route(request,env){const url=new URL(request.url),db=env.DB;if(url.pathname==='/')return Response.redirect(PAGE,302);if(url.pathname==='/api/health'&&request.method==='GET')return json({ok:true});if(!db)throw new HttpError(503,'共有保存を準備しています。少し待って再試行してください。');
  if(url.pathname==='/api/calendars'&&request.method==='POST'){const input=await body(request),name=cleanName(input.name),hash=await digest(deviceKey(request)),key=newKey(),calendar=await digest(key),memberId=crypto.randomUUID();const day=Math.floor(Date.now()/86400000),limitId=await digest(`${request.headers.get('cf-connecting-ip')||'unknown'}:${day}`);const limit=await db.prepare('INSERT INTO creation_limits(id,count,expires_at) VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1 WHERE count<10 RETURNING count').bind(limitId,Date.now()+172800000).first();if(!limit)throw new HttpError(429,'すでに作成した共有リンクを使ってください。');await db.batch([db.prepare('INSERT INTO calendars(id,created_at) VALUES(?,?)').bind(calendar,Date.now()),db.prepare('INSERT INTO members(id,calendar_id,name) VALUES(?,?,?)').bind(memberId,calendar,name),db.prepare('INSERT INTO name_sessions(calendar_id,device_hash,member_id) VALUES(?,?,?)').bind(calendar,hash,memberId),db.prepare('DELETE FROM creation_limits WHERE expires_at<?').bind(Date.now())]);return json({key,device:{id:memberId,name},members:[{id:memberId,name}],locked:false},201);}
  const calendar=await authenticate(request,db);
  if(url.pathname==='/api/entries'&&request.method==='GET'){const month=url.searchParams.get('month');if(!MONTH.test(month||''))throw new HttpError(400,'月の指定を確認してください。');const result=await db.batch([db.prepare(`SELECT ${FIELDS} FROM entries WHERE calendar_id=? AND date LIKE ? ORDER BY date,updated_at`).bind(calendar,month+'-%'),db.prepare('SELECT id,name FROM members WHERE calendar_id=? ORDER BY rowid').bind(calendar),db.prepare("SELECT substr(date,1,7) AS month, SUM(amount) AS total, SUM(CASE WHEN eating_out<>0 THEN amount ELSE 0 END) AS eatingOutAmount, SUM(CASE WHEN eating_out<>0 THEN 1 ELSE 0 END) AS eatingOutCount FROM entries WHERE calendar_id=? GROUP BY substr(date,1,7) ORDER BY substr(date,1,7)").bind(calendar)]);const months=result[2].results.map(row=>({month:row.month,total:Number(row.total)||0,eatingOutAmount:Number(row.eatingOutAmount)||0,eatingOutCount:Number(row.eatingOutCount)||0}));return json({entries:result[0].results,members:result[1].results,months,locked:pairLocked(result[1].results),device:await device(request,db,calendar,false)});}
  if(url.pathname==='/api/recover'&&request.method==='POST')return json(await redeemRecovery(request,db,calendar,await body(request)));
  if(url.pathname==='/api/device'&&request.method==='POST')return json(await registerDevice(request,db,calendar,await body(request)));
  if(url.pathname.startsWith('/api/members'))throw new HttpError(409,'ページを更新して、この端末の名前を登録してください。');
  const actor=await device(request,db,calendar);
  if(url.pathname==='/api/recovery'&&request.method==='POST')return json(await mintRecovery(db,calendar,actor));
  if(url.pathname==='/api/import'&&request.method==='POST'){const input=await body(request);if(!Array.isArray(input.entries)||!input.entries.length||input.entries.length>100||!input.entries.every(validEntry))throw new HttpError(400,'記録の形式を確認してください。');const count=await db.prepare('SELECT count(*) AS n FROM entries WHERE calendar_id=?').bind(calendar).first();if(count.n+input.entries.length>30000)throw new HttpError(409,'記録件数の上限です。');await db.batch(input.entries.map(e=>db.prepare("INSERT INTO entries(id,calendar_id,date,type,name,amount,member_id,version,updated_at) VALUES(?,?,?,'購入','',?,?,1,?) ON CONFLICT(calendar_id,id) DO NOTHING").bind(e.id,calendar,e.date,e.amount,actor.id,Date.now())));return json({ok:true});}
  const match=/^\/api\/entries\/([a-zA-Z0-9_-]{1,80})$/.exec(url.pathname);
  if(match&&request.method==='PUT'){const {entry,expectedVersion}=await body(request);if(!validEntry(entry)||entry.id!==match[1])throw new HttpError(400,'買った日と、0円以上の整数の金額を入力してください。');const flag=eatingOutFlag(entry);let saved;
    if(expectedVersion===null){saved=await db.prepare(`INSERT INTO entries(id,calendar_id,date,type,name,amount,member_id,eating_out,version,updated_at) SELECT ?,?,?,'購入','',?,?,?,1,? WHERE (SELECT count(*) FROM entries WHERE calendar_id=?)<30000 ON CONFLICT(calendar_id,id) DO NOTHING RETURNING ${FIELDS}`).bind(entry.id,calendar,entry.date,entry.amount,actor.id,flag??0,Date.now(),calendar).first();if(!saved){const old=await db.prepare(`SELECT ${FIELDS} FROM entries WHERE calendar_id=? AND id=?`).bind(calendar,entry.id).first();if(old&&old.memberId===actor.id&&samePurchase(old,entry,flag))saved=old;else throw new HttpError(409,'記録が更新されています。再読み込みしてください。');}}
    else{if(!Number.isSafeInteger(expectedVersion)||expectedVersion<1)throw new HttpError(400,'更新番号を確認してください。');saved=await (flag===null?db.prepare(`UPDATE entries SET date=?,amount=?,version=version+1,updated_at=? WHERE calendar_id=? AND id=? AND version=? RETURNING ${FIELDS}`).bind(entry.date,entry.amount,Date.now(),calendar,entry.id,expectedVersion):db.prepare(`UPDATE entries SET date=?,amount=?,eating_out=?,version=version+1,updated_at=? WHERE calendar_id=? AND id=? AND version=? RETURNING ${FIELDS}`).bind(entry.date,entry.amount,flag,Date.now(),calendar,entry.id,expectedVersion)).first();if(!saved){const old=await db.prepare(`SELECT ${FIELDS} FROM entries WHERE calendar_id=? AND id=?`).bind(calendar,entry.id).first();if(old&&old.version===expectedVersion+1&&samePurchase(old,entry,flag))saved=old;else throw new HttpError(409,'もう1人が変更しました。最新の記録から編集し直してください。');}}
    return json({entry:saved});
  }
  if(match&&request.method==='DELETE'){const version=Number(request.headers.get('if-match'));if(!Number.isSafeInteger(version)||version<1)throw new HttpError(400,'更新番号を確認してください。');const removed=await db.prepare('DELETE FROM entries WHERE calendar_id=? AND id=? AND version=? RETURNING id').bind(calendar,match[1],version).first();if(!removed&&await db.prepare('SELECT id FROM entries WHERE calendar_id=? AND id=?').bind(calendar,match[1]).first())throw new HttpError(409,'もう1人が変更しました。最新の記録から削除してください。');return json({ok:true});}
  throw new HttpError(404,'見つかりません。');
}
export default{async fetch(request,env){const origin=request.headers.get('origin'),self=new URL(request.url).origin,allowed=origin==='https://kqede0113.github.io'||origin===self;let response;if(origin&&!allowed)response=json({error:'このページからは利用できません。'},403);else if(request.method==='OPTIONS')response=new Response(null,{status:204,headers:{'Access-Control-Allow-Methods':'GET,POST,PUT,DELETE,OPTIONS','Access-Control-Allow-Headers':'Authorization,Content-Type,If-Match,X-Device-Key','Access-Control-Max-Age':'600'}});else{try{response=await route(request,env);}catch(error){response=json({error:error instanceof HttpError?error.message:'保存できませんでした。入力は残っています。もう一度お試しください。'},error instanceof HttpError?error.status:503);}}const headers=new Headers(response.headers);headers.set('Vary','Origin');if(allowed)headers.set('Access-Control-Allow-Origin',origin);headers.set('Cache-Control','no-store');return new Response(response.body,{status:response.status,headers});}};
