import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
const R=(process.env.FITZY_ROOT || new URL('..', import.meta.url).pathname.replace(/\/$/, ''))+'/';
export function makeEnv(){
  const d=new DatabaseSync(':memory:'); d.exec('PRAGMA foreign_keys=ON');
  for(const f of fs.readdirSync(R+'migrations').filter(f=>f.endsWith('.sql')).sort()) d.exec(fs.readFileSync(R+'migrations/'+f,'utf8'));
  d.exec(fs.readFileSync(R+'schema/002_seed_config.sql','utf8'));
  const prep=(sql)=>{let b=[];const s={bind(...a){b=a;return s},async first(){return d.prepare(sql).get(...b)??null},async all(){return{results:d.prepare(sql).all(...b)}},async run(){const r=d.prepare(sql).run(...b);return{meta:{changes:Number(r.changes),last_row_id:Number(r.lastInsertRowid)}}}};return s};
  const DB={prepare:prep,async batch(a){d.exec('BEGIN');try{const o=[];for(const s of a)o.push(await s.run());d.exec('COMMIT');return o}catch(e){d.exec('ROLLBACK');throw e}}};
  const files=new Map();
  const PHOTOS={async put(k,v,o){files.set(k,{v:new Uint8Array(await new Response(v).arrayBuffer()),o})},async get(k){const f=files.get(k);return f?{body:f.v,httpEtag:'"x"',writeHttpMetadata(h){h.set('content-type',f.o.httpMetadata.contentType)}}:null}};
  for(const [u,n] of [['A','Ann'],['B','Bob']]){
    d.exec(`INSERT INTO users(id,first_name,last_name,phone) VALUES('${u}','${n}','X','+1555555020${n.length}${u.charCodeAt(0)}');
    INSERT INTO sessions(id,user_id,expires_at) VALUES('s${u}','${u}','2099-01-01');
    INSERT INTO waiver_acceptances(user_id,document,version,typed_name) VALUES('${u}','liability_waiver','1.0','x');
    INSERT INTO locations(id,user_id,label,address_line1,city,zip,zone_id,gate_code,parking_notes,is_default) VALUES('l${u}','${u}','Home','1420 Lynn Rd','Newbury Park','91320',1,'4417','Second driveway spot',1);
    INSERT INTO vehicles(id,user_id,year,make,model,color,plate,fuel_grade,tank_gallons) VALUES('v1${u}','${u}',2021,'Honda','Pilot','Blue','8ABC123','91',19.5),('v2${u}','${u}',2019,'Ford','F-150','White','9XYZ456','87',26);`);
  }
  d.exec(`INSERT INTO sessions(id,user_id,expires_at) VALUES('sO','owner-justin','2099-01-01')`);
  return {env:{DB,PHOTOS},d};
}
export const req=(path,{as,method='GET',body}={})=>new Request('http://x'+path,{method,headers:{...(as?{cookie:'fitzy_session=s'+as}:{}),...(body!==undefined&&!(body instanceof FormData)?{'content-type':'application/json'}:{})},body:body===undefined?undefined:body instanceof FormData?body:typeof body==='string'?body:JSON.stringify(body)});
const F=R+'functions/api/';
export const h={
 book:(await import(F+'booking/index.js')).onRequestPost,
 list:(await import(F+'account/orders.js')).onRequestGet,
 get:(await import(F+'account/orders/[id].js')).onRequestGet,
 cancel:(await import(F+'account/orders/[id]/cancel.js')).onRequestPost,
 photo:(await import(F+'account/orders/[id]/photo.js')).onRequestGet,
 opsStatus:(await import(F+'ops/orders/[id]/status.js')).onRequestPost,
 opsDeliver:(await import(F+'ops/orders/[id]/delivery.js')).onRequestPost,
 opsPhoto:(await import(F+'ops/orders/[id]/photo.js')).onRequestPost,
};
export const call=async(fn,env,id,path,o)=>{const r=await fn({request:req(path,o),env,params:{id}});const t=r.headers.get('content-type')||'';return{s:r.status,h:r.headers,b:t.includes('json')?await r.json():await r.arrayBuffer()}};
export const rates=(d,date,m={})=>{for(const g of ['87','91','diesel'])if(m[g])d.prepare('INSERT INTO fuel_prices(effective_date,fuel_grade,price_mills) VALUES(?,?,?) ON CONFLICT(effective_date,fuel_grade) DO UPDATE SET price_mills=excluded.price_mills').run(date,g,m[g])};
