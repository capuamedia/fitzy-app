import {mock,test} from 'node:test'; import A from 'node:assert/strict';
import {makeEnv,call,h,rates} from './orders-env.mjs';
import {cancellationTerms} from '../functions/_shared/booking.js';
import {cancellationView,breakEven} from '../functions/_shared/orders.js';
const at=(iso)=>mock.timers.setTime(new Date(iso).getTime());
mock.timers.enable({apis:['Date'],now:new Date('2026-11-03T18:00:00Z')}); // Tue 10:00 PST
const book=async(env,as='A',x={})=>{const r=await call(h.book,env,null,'/',{as,method:'POST',body:{location_id:'l'+as,vehicle_ids:['v1'+as,'v2'+as],delivery_date:'2026-11-05',window_start:'10:30',tip_cents:800,...x}});A.equal(r.s,201,JSON.stringify(r.b));return r.b.order_id};
const get=(env,id,as='A')=>call(h.get,env,id,'/',{as});
const cancel=(env,id,body={},as='A')=>call(h.cancel,env,id,'/',{as,method:'POST',body});
const reset=()=>at('2026-11-03T18:00:00Z');

test('booked detail + ownership',async()=>{reset();const{env,d}=makeEnv();rates(d,'2026-11-03',{87:4899,91:5299,diesel:5149});const id=await book(env);
 const {b:{order:o}}=await get(env,id);console.log(JSON.stringify(o,null,1));
 A.equal(o.status_label,'Pending');A.equal(o.charges.fuel.amount,'After delivery');A.equal(o.charges.grand_total,null);A.equal(o.charges.booking.total,'$32.99');A.equal(o.cancellation.cutoff_label,'8:30am on Thursday, Nov 5');A.equal(o.vehicles[0].billed,null);
 A.ok(!/locked|guarantee|final/i.test(JSON.stringify(o)));
 A.equal((await get(env,id,'B')).s,404);A.equal((await get(env,id,null)).s,401);A.equal((await get(env,'nope')).s,404);
 A.equal((await cancel(env,id,{},'B')).s,404);A.equal((await cancel(env,id,{},null)).s,401);
 A.equal(d.prepare('select status from orders').get().status,'scheduled');
 A.equal((await cancel(env,id,'null')).s,400);
});
test('cutoff edges',async()=>{
 for(const [name,now,fee] of [['121 min','2026-11-05T16:29:00Z',0],['exactly 120','2026-11-05T16:30:00Z',0],['120 + 59s','2026-11-05T16:30:59Z',0],['119 min','2026-11-05T16:31:00Z',2500],['inside window','2026-11-05T22:29:59Z',2500],['evening before (UTC same day)','2026-11-05T04:00:00Z',0]]){
  reset();const{env,d}=makeEnv();const id=await book(env);at(now);
  const o=(await get(env,id)).b.order;A.equal(o.cancellation.fee_cents,fee,name);
  const r=await cancel(env,id,{expect_fee_cents:fee,reason:'  Plans   changed '});A.equal(r.s,200,name);
  const row=d.prepare('select * from orders').get();A.equal(row.status,'cancelled');A.equal(row.cancellation_fee_cents,fee);A.ok(row.cancelled_at);A.equal(row.cancellation_reason,'Plans changed');
  const v=(await get(env,id)).b.order;A.equal(v.cancellation,null);A.equal(v.cancelled.refund_cents,3299-fee);A.equal(v.charges.fuel.state,'none');
  console.log(name,'->',o.cancellation.cutoff_label,'| fee',v.cancelled.fee,'refund',v.cancelled.refund);
  A.equal((await cancel(env,id,{expect_fee_cents:fee})).s,409);
 }});
test('stale fee refused, nothing written',async()=>{reset();const{env,d}=makeEnv();const id=await book(env);at('2026-11-05T16:31:00Z');
 const r=await cancel(env,id,{expect_fee_cents:0});A.equal(r.s,409);A.equal(r.b.terms_changed,true);A.equal(r.b.cancellation.fee_cents,2500);A.equal(r.b.cancellation.refund,'$7.99');
 const row=d.prepare('select * from orders').get();A.equal(row.status,'scheduled');A.equal(row.cancellation_fee_cents,0);
 A.equal((await cancel(env,id,{expect_fee_cents:2500})).s,200);});
test('status gates + race',async()=>{for(const s of ['scheduled','confirmed','en_route','delivered','cancelled','no_access']){reset();const{env,d}=makeEnv();const id=await book(env);d.prepare('update orders set status=?').run(s);const r=await cancel(env,id,{expect_fee_cents:0});A.equal(r.s,['scheduled','confirmed'].includes(s)?200:409,s);}
 reset();const{env,d}=makeEnv();const id=await book(env);const p=env.DB.prepare;env.DB.prepare=(q)=>{if(/^UPDATE orders/.test(q))d.prepare("update orders set status='en_route'").run();return p(q)};
 const r=await cancel(env,id,{expect_fee_cents:0});A.equal(r.s,409);const row=d.prepare('select * from orders').get();A.equal(row.status,'en_route');A.equal(row.cancelled_at,null);});
test('terms agree with cancellationTerms in every combination',()=>{reset();for(const tip of ['true','false'])for(const total of [0,800,2499,3299,8299])for(const t of ['10:30','12:00','23:00'])for(const st of ['scheduled','confirmed']){
 const o={status:st,delivery_date:'2026-11-03',window_start:t,window_end:'23:59',booking_total_cents:total,tip_cents:total>=800?800:0};const s={cancellation_refunds_tip:tip,cancellation_cutoff_minutes:'120',cancellation_fee_cents:'2500'};
 const a=cancellationTerms(o,s),b=cancellationView(o,s);A.equal(a.refund_cents,b.refund_cents);A.equal(a.fee_cents,b.fee_cents);A.equal(b.refund_cents-b.owed_cents,total-b.fee_cents-(a.tip_refunded?0:o.tip_cents));}
 const c=cancellationView({status:'scheduled',delivery_date:'2026-11-03',window_start:'10:30',window_end:'14:30',booking_total_cents:2499,tip_cents:0},{cancellation_refunds_tip:'true'});console.log('no-tip Newbury late cancel owes',c.owed);});
test('delivery receipt, photos, ownership',async()=>{reset();const{env,d}=makeEnv();rates(d,'2026-10-20',{diesel:5000});rates(d,'2026-11-03',{87:4899,91:5299});const id=await book(env),other=await book(env,'B');
 at('2026-11-05T19:00:00Z');rates(d,'2026-11-05',{87:4949});
 for(const s of ['confirmed','en_route'])A.equal((await call(h.opsStatus,env,id,'/',{as:'O',method:'POST',body:{status:s}})).s,200);
 let o=(await get(env,id)).b.order;A.equal(o.cancellation,null);A.deepEqual(o.timeline.map(x=>x.state),['done','done','current','upcoming']);
 const vs=d.prepare('select id from order_vehicles where order_id=?').all(id);
 const up=async(oid,ov)=>{const f=new FormData();f.set('photo',new File([new Uint8Array([1,2,3])],'a.jpg',{type:'image/jpeg'}));if(ov)f.set('order_vehicle_id',String(ov));const r=await call(h.opsPhoto,env,oid,'/',{as:'O',method:'POST',body:f});A.equal(r.s,200);return r.b.photo.r2_key};
 const k=await up(id,vs[0].id),kb=await up(other);
 A.equal((await get(env,id)).b.order.vehicles[0].photos.length,0);
 A.equal((await call(h.opsStatus,env,id,'/',{as:'O',method:'POST',body:{status:'delivered'}})).s,200);
 o=(await get(env,id)).b.order;A.equal(o.charges.fuel.state,'awaiting');A.equal(o.charges.grand_total,null);
 const r=await call(h.opsDeliver,env,id,'/',{as:'O',method:'POST',body:{gallons:{[vs[0].id]:14.625,[vs[1].id]:18.4},settlement:'cash'}});A.equal(r.s,200,JSON.stringify(r.b));
 o=(await get(env,id)).b.order;console.log(JSON.stringify({v:o.vehicles,c:o.charges,t:o.timeline},null,1),'order-level source date:',d.prepare('select fuel_rate_source_date x from orders where id=?').get(id).x);
 A.equal(o.charges.grand_total,'$'+((3299+Math.round(14.625*529.9)+Math.round(18.4*494.9))/100).toFixed(2));A.match(o.vehicles[1].billed.rate_note,/posted today, your delivery day/);A.equal(o.vehicles[1].billed.rate_moved,true);A.match(o.vehicles[0].billed.rate_note,/Nov 3/);
 const ph=(oid,key,as)=>call(h.photo,env,oid,'/?key='+encodeURIComponent(key),{as});
 let g=await ph(id,k,'A');A.equal(g.s,200);A.equal(g.h.get('content-type'),'image/jpeg');A.equal(g.b.byteLength,3);
 A.equal((await ph(id,k,'B')).s,404);A.equal((await ph(other,k,'B')).s,404);A.equal((await ph(id,kb,'A')).s,404);A.equal((await ph(other,kb,'A')).s,404);A.equal((await ph(id,'orders/x','A')).s,404);A.equal((await ph(id,k,null)).s,401);A.equal((await ph(id,'','A')).s,400);
 // reopen: draft gallons hidden
 A.equal((await call(h.opsStatus,env,id,'/',{as:'O',method:'POST',body:{status:'en_route',confirm:true}})).s,200);o=(await get(env,id)).b.order;A.equal(o.vehicles[0].billed,null);A.equal(o.charges.grand_total,null);
 const past=await call(h.list,env,null,'/?scope=past',{as:'A'});A.equal(past.s,200);});
test('un-cancel leaves stale fee + confirmed_at; not shown',async()=>{reset();const{env,d}=makeEnv();const id=await book(env);await call(h.opsStatus,env,id,'/',{as:'O',method:'POST',body:{status:'confirmed'}});at('2026-11-05T17:00:00Z');await cancel(env,id,{expect_fee_cents:2500});
 await call(h.opsStatus,env,id,'/',{as:'O',method:'POST',body:{status:'scheduled'}});const o=(await get(env,id)).b.order;A.equal(o.cancelled,null);A.equal(o.timeline[1].at,null);console.log('stale fee on reopened row:',d.prepare('select cancellation_fee_cents x from orders').get().x);});
test('pitch',async()=>{for(const [m,p] of [[5999,2499],[6999,3499],[6999,3999],[7499,3999]])console.log(m,p,breakEven(m,p,4));
 for(const [st,want] of [['active',false],['paused',false],['past_due',false],['cancelled',true]]){reset();const{env,d}=makeEnv();const id=await book(env);A.equal((await get(env,id)).b.order.membership_pitch.monthly,'$59.99');
 d.exec(`insert into memberships(id,user_id,plan_id,zone_id,price_cents,visits_included,status,cycle_start,cycle_end) values('m','A',1,1,5999,4,'${st}','2026-11-01','2026-11-30')`);A.equal(!!(await get(env,id)).b.order.membership_pitch,want,st);
 if(st==='active'){const i2=await book(env,'A',{tip_cents:0});const o=(await get(env,i2)).b.order;A.equal(o.is_member_visit,true);A.equal(o.charges.booking.lines[0].amount,'Included');at('2026-11-05T17:00:00Z');A.equal((await get(env,i2)).b.order.cancellation.owed,'$25.00');}}});
test('string address snapshot',async()=>{reset();const{env,d}=makeEnv();const id=await book(env);d.prepare('update orders set address_snapshot=?').run('1420 Lynn Rd, TO');A.deepEqual((await get(env,id)).b.order.address.lines,['1420 Lynn Rd, TO']);});

const S=(d,k,v)=>d.prepare('update settings set value=? where key=?').run(v,k);
const rowOf=(d)=>d.prepare('select * from orders').get();
test('A window passed: no terms, no fee, 409, nothing written',async()=>{for(const now of ['2026-11-05T22:30:00Z','2026-11-05T23:00:00Z','2026-11-06T18:00:00Z'])for(const st of ['scheduled','confirmed']){reset();const{env,d}=makeEnv();const id=await book(env);d.prepare('update orders set status=?').run(st);at(now);const before=rowOf(d);
 const o=(await get(env,id)).b.order;A.equal(o.cancellation,null);A.match(o.window_passed,/passed.*no cancellation fee.*\(805\) 630-3805/);A.equal(o.support_phone,'+18056303805');
 for(const body of [{},{expect_fee_cents:0},{expect_fee_cents:2500}]){const r=await cancel(env,id,body);A.equal(r.s,409);A.equal(r.b.error,o.window_passed);A.equal(r.b.terms_changed,undefined);A.equal(r.b.order.status,st);}A.deepEqual(rowOf(d),before);}
 reset();const{env}=makeEnv();const id=await book(env);A.equal((await get(env,id)).b.order.window_passed,null);});
test('B nothing claims money moved without an intent',async()=>{reset();const{env,d}=makeEnv();const claims=/charged at booking|paid by card|refunded|goes back|went on your card/i;const id=await book(env);A.doesNotMatch(JSON.stringify((await get(env,id)).b),claims);
 d.exec("update orders set status='delivered',fuel_total_cents=100,settlement_method='card'");let c=(await get(env,id)).b.order.charges;A.equal(c.fuel.note,'Fuel: card. Charge pending.');d.exec("update orders set stripe_fuel_pi='pi_1',stripe_booking_pi='pi_2'");A.doesNotMatch(JSON.stringify((await get(env,id)).b),claims);d.exec("update orders set fuel_payment_status='paid',booking_payment_status='paid'");c=(await get(env,id)).b.order.charges;A.equal(c.fuel.note,'Fuel paid by card.');A.equal(c.booking.title,'Charged at booking');
 d.exec("update orders set status='scheduled',fuel_total_cents=null,settlement_method=null,stripe_fuel_pi=null,stripe_booking_pi=null,fuel_payment_status='not_charged',booking_payment_status='not_charged'");const r=await cancel(env,id,{});A.equal(r.b.order.cancelled.outcome.label,'Refund due');A.doesNotMatch(JSON.stringify(r.b),claims);
 d.exec("update orders set refund_status='failed'");A.equal((await get(env,id)).b.order.cancelled.outcome.label,'Refund delayed');d.exec("update orders set refund_status='issued'");A.equal((await get(env,id)).b.order.cancelled.outcome.label,'Refunded');});
test('C outcome stored, not recomputed',async()=>{for(const [tipBack,tip,refund,owed,status] of [['true',800,799,0,'due'],['false',800,0,1,'not_applicable'],['true',0,0,1,'not_applicable']]){reset();const{env,d}=makeEnv();S(d,'cancellation_refunds_tip',tipBack);const id=await book(env,'A',{tip_cents:tip});at('2026-11-05T17:00:00Z');A.equal((await cancel(env,id,{expect_fee_cents:2500})).s,200);const x=rowOf(d);A.deepEqual([x.cancellation_refund_cents,x.cancellation_owed_cents,x.refund_status],[refund,owed,status]);
  const v=(await get(env,id)).b.order.cancelled;S(d,'cancellation_refunds_tip',tipBack==='true'?'false':'true');S(d,'cancellation_fee_cents','9900');A.deepEqual((await get(env,id)).b.order.cancelled,v);A.equal(v.lines.some(l=>/Tip/.test(l.label)),tipBack==='false');}
 reset();const{env,d}=makeEnv();const id=await book(env);await call(h.opsStatus,env,id,'/',{as:'O',method:'POST',body:{status:'cancelled'}});A.equal(rowOf(d).refund_status,null);A.equal((await get(env,id)).b.order.cancelled.refund_cents,3299);});
test('D cancel answers with the full order',async()=>{reset();const{env}=makeEnv();const id=await book(env);const r=await cancel(env,id,{});A.equal(r.s,200);A.deepEqual(r.b.order,(await get(env,id)).b.order);A.equal(r.b.order.status,'cancelled');});
test('H photo types',async()=>{reset();const{env,d}=makeEnv();const id=await book(env);const cases=[['image/jpeg',1],['image/png',1],['image/webp',1],['image/heic',1],['image/heif',1],['IMAGE/JPEG; x=1',1],['text/html',0],['image/svg+xml',0],[undefined,0]];let i=0;for(const [ct,ok] of cases){const k='k'+i++;await env.PHOTOS.put(k,'<script>1</script>',{httpMetadata:{contentType:ct}});if(!ct)env.PHOTOS.get=async()=>({body:'x',httpEtag:'"x"',writeHttpMetadata(){}});d.prepare('insert into meter_photos(order_id,r2_key) values(?,?)').run(id,k);const r=await call(h.photo,env,id,'/?key='+k,{as:'A'});A.equal(r.s,200);A.equal(r.h.get('content-type'),ok?ct.split(';')[0].toLowerCase():'application/octet-stream');A.equal(r.h.get('content-disposition'),ok?null:'attachment');A.equal(r.h.get('x-content-type-options'),'nosniff');A.equal(r.h.get('content-security-policy'),"default-src 'none'; sandbox");}});
test('I a fee must be acknowledged',async()=>{reset();const{env,d}=makeEnv();const id=await book(env);at('2026-11-05T17:00:00Z');for(const body of [{},{expect_fee_cents:null}]){const r=await cancel(env,id,body);A.equal(r.s,409);A.equal(r.b.terms_changed,true);A.equal(r.b.cancellation.fee_cents,2500);A.equal(rowOf(d).status,'scheduled');}reset();A.equal((await cancel(env,id,{})).s,200);});
