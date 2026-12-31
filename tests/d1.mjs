import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
export const R = process.env.FITZY_ROOT || new URL('..', import.meta.url).pathname.replace(/\/$/, '');
export function makeDb(){
  const s=new DatabaseSync(':memory:'); s.exec('PRAGMA foreign_keys=ON');
  for(const f of readdirSync(R+'/migrations').filter(f=>f.endsWith('.sql')).sort()) s.exec(readFileSync(`${R}/migrations/${f}`,'utf8'));
  s.exec(readFileSync(R+'/schema/002_seed_config.sql','utf8'));
  const prep=(q,a=[])=>({bind:(...b)=>{ if(b.some(x=>x===undefined)) throw Error('D1 rejects undefined: '+q); return prep(q,b)},
    first:async()=>s.prepare(q).get(...a)??null, all:async()=>({results:s.prepare(q).all(...a)}),
    runSync:()=>{const r=s.prepare(q).run(...a);return{meta:{changes:Number(r.changes)}}},
    run:async()=>{const r=s.prepare(q).run(...a);return{meta:{changes:Number(r.changes)}}}});
  return {raw:s,prepare:q=>prep(q),
    // D1 runs a batch as one serialised transaction, so nothing else can interleave with it.
    // No await inside, or two concurrent batches would overlap here in a way D1 never allows.
    batch:async st=>{s.exec('BEGIN');try{const o=[];for(const x of st)o.push(x.runSync());s.exec('COMMIT');return o}catch(e){s.exec('ROLLBACK');throw e}}};
}
export function user(db,id,zone,zip,opts={}){
  db.raw.prepare("INSERT INTO users(id,first_name,last_name,phone,email,sms_service_consent,sms_consent_at) VALUES(?,?,?,?,?,1,'2026-11-05T20:00:00.000Z')").run(id,'Test','Person','+1805555'+String(1000+Math.floor(Math.random()*8999)),'t@example.test');
  db.raw.prepare("INSERT INTO sessions(id,user_id,expires_at) VALUES(?,?,datetime('now','+1 day'))").run('s-'+id,id);
  if(zip) db.raw.prepare("INSERT INTO locations(id,user_id,label,address_line1,city,zip,zone_id,is_default) VALUES(?,?,'Home','1 Main St','Town',?,?,1)").run('l-'+id,id,zip,zone);
}
