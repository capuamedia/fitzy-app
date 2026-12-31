// node --no-warnings --test tests/membership.test.mjs
// Runs the real endpoints against the real schema in memory. FITZY_ROOT points it at another checkout.
import assert from 'node:assert/strict'; import {test} from 'node:test'; import {makeDb,user,R} from './d1.mjs';
const M=await import(R+'/functions/_shared/membership.js'), B=await import(R+'/functions/_shared/booking.js'), L=await import(R+'/functions/_shared/lib.js');
const api={get:(await import(R+'/functions/api/membership/index.js')).onRequestGet};
for(const n of ['join','cancel','resume']) api[n]=(await import(R+`/functions/api/membership/${n}.js`)).onRequestPost;
const P=await import(R+'/functions/api/account/profile.js');
const DEV={ENVIRONMENT:'development'};
const call=async(fn,db,uid,body,env=DEV)=>{const r=await fn({request:new Request('http://x/',{method:body?'POST':'GET',headers:{cookie:'fitzy_session=s-'+uid},body:typeof body==='string'?body:body&&JSON.stringify(body)}),env:{DB:db,...env}});return{s:r.status,b:await r.json()}};
const today=M.cycleFor(L.serviceDate());
const join=(db,u,c=5999,env,x={})=>call(api.join,db,u,{plan:'standard',accepted_renewal:true,expect_price_cents:c,expect_cycle_start:today.cycle_start,expect_renews_on:today.renews_on,...x},env);
const count=db=>db.raw.prepare('SELECT (SELECT COUNT(*) FROM memberships) m,(SELECT COUNT(*) FROM waiver_acceptances) w').get();

test('cycles',()=>{
  const starts=(s,n)=>Array.from({length:n},(_,i)=>M.cycleFor(s,i).cycle_start);
  assert.deepEqual(starts('2027-01-31',5),['2027-01-31','2027-02-28','2027-03-31','2027-04-30','2027-05-31']);
  assert.deepEqual(starts('2028-01-31',3),['2028-01-31','2028-02-29','2028-03-31']);
  assert.deepEqual(starts('2028-01-30',3),['2028-01-30','2028-02-29','2028-03-30']);
  assert.equal(M.cycleFor('2028-02-29',12).cycle_start,'2029-02-28'); assert.equal(M.cycleFor('2028-02-29',48).cycle_start,'2032-02-29');
  assert.deepEqual(M.cycleFor('2026-12-31'),{cycle_start:'2026-12-31',cycle_end:'2027-01-30',renews_on:'2027-01-31'});
  assert.equal(M.cycleFor('2026-12-01').cycle_end,'2026-12-31');
  // every signup day over 4+ years: stepping with nextCycle == closed form, contiguous
  for(let d='2027-01-01';d<'2028-03-05';d=B.addDays(d,1)){
    let m={...M.cycleFor(d),created_at:d+' 20:00:00'};
    for(let i=1;i<40;i++){const n=M.nextCycle(m);assert.deepEqual(n,M.cycleFor(d,i),d+' '+i);assert.equal(n.cycle_start,B.addDays(m.cycle_end,1));m={...m,...n};}
  }
  // 5pm Pacific Jan 31 is Feb 1 UTC
  assert.equal(M.anchorDayOf({cycle_start:'2027-02-28',created_at:'2027-02-01 01:00:00'}),31);
});
test('break-even per seeded zone',async()=>{
  const db=makeDb(),out={};
  for(const z of db.raw.prepare('SELECT * FROM zones').all()){const b=M.breakEven({priceCents:z.monthly_price_cents,perVisitCents:z.per_visit_cents,visitsIncluded:4});out[z.slug]=[b.visits,b.even_at,b.saves_cents]}
  
  assert.deepEqual(out['thousand-oaks'],[3,null,1498]);assert.deepEqual(out['westlake-village'].slice(0,2),[3,2]);assert.deepEqual(out['agoura-hills'].slice(0,2),[2,null]);assert.deepEqual(out['simi-east'].slice(0,2),[2,null]);
});
test('join, covered visit, overage, cancel, resume, end',async()=>{
  const db=makeDb();user(db,'a',2,'91360');user(db,'b',3,'91361');
  let r=await call(api.get,db,'a');assert.equal(r.b.offers[0].price_cents,5999);assert.equal((await call(api.get,db,'b')).b.offers[0].price_cents,6999);
  assert.equal((await join(db,'a',5999,DEV,{accepted_renewal:false})).s,400);assert.equal((await join(db,'a',4999)).s,409);assert.deepEqual({...count(db)},{m:0,w:0});
  r=await join(db,'a');assert.equal(r.s,201);assert.equal(r.b.test_activation,true);assert.match(r.b.message,/no card was charged/);assert.deepEqual({...count(db)},{m:1,w:1});
  assert.equal((await join(db,'a')).s,409);
  const settings=await L.getSettings(db);const zone={per_visit_cents:2499};
  const price=async()=>B.priceVisit({zone,vehicles:[{vehicle_class:'standard'}],membership:await B.activeMembership(db,'a'),tipCents:0,settings});
  assert.equal((await price()).covered_by_plan,true);assert.equal((await price()).delivery_fee_cents,0);
  const mid=r.b.membership.id;
  for(let i=0;i<4;i++) db.raw.prepare("INSERT INTO orders(id,user_id,location_id,zone_id,membership_id,delivery_date,window_start,window_end,address_snapshot) VALUES(?,'a','l-a',2,?,?,'09:00','13:00','{\"address_line1\":\"1 Main St\"}')").run('o'+i,mid,L.serviceDate());
  let p=await price();assert.equal(p.is_overage,true);assert.equal(p.delivery_fee_cents,2499);
  r=await call(api.get,db,'a');assert.equal(r.b.membership.visits.left,0);assert.equal(r.b.membership.visits.list.length,4);
  db.raw.exec("UPDATE orders SET status='cancelled' WHERE id='o0'");assert.equal((await price()).covered_by_plan,true);
  assert.equal((await call(api.cancel,db,'b',{})).s,404);
  r=await call(api.cancel,db,'a',{});assert.equal(r.b.membership.state,'cancelling');assert.equal(r.b.membership.renews_on,null);assert.equal((await price()).covered_by_plan,true);
  const at=db.raw.prepare('SELECT cancelled_at c FROM memberships').get().c;assert.ok(at);
  assert.equal((await call(api.cancel,db,'a',{})).s,200);
  assert.match((await join(db,'a')).b.error,/Resume/);
  r=await call(api.resume,db,'a',{});assert.equal(r.b.membership.state,'active');assert.equal(db.raw.prepare('SELECT cancelled_at c FROM memberships').get().c,null);
  await call(api.cancel,db,'a',{});db.raw.exec("UPDATE memberships SET cycle_start='2026-01-01',cycle_end='2026-01-31'");
  assert.equal((await call(api.resume,db,'a',{})).s,409);assert.equal((await price()).is_member,false);assert.equal((await call(api.get,db,'a')).b.member,false);
  assert.equal((await join(db,'a')).s,201);
});
test('no payment, no membership',async()=>{
  const db=makeDb();user(db,'a',2,'91360');
  for(const env of [{},{ENVIRONMENT:'production'},{ENVIRONMENT:'preview'},{DEV_CODE_VIA_ACCESS:'0'},{DEV_CODE_VIA_ACCESS:'true'},{STRIPE_SECRET_KEY:'sk'}]){const r=await join(db,'a',5999,env);assert.equal(r.s,503);assert.match(r.b.error,/Memberships open soon/);}
  assert.deepEqual({...count(db)},{m:0,w:0});assert.equal((await call(api.get,db,'a',null,{})).b.billing,'unavailable');
  
});
test('guards',async()=>{
  const db=makeDb();user(db,'n');user(db,'x',null,'90210');user(db,'d',2,'91360');
  assert.equal((await call(api.get,db,'n')).b.reason,'no_address');assert.equal((await call(api.get,db,'x')).b.reason,'out_of_area');assert.equal((await join(db,'x')).s,400);assert.equal((await join(db,'n')).s,400);
  assert.equal((await call(api.get,db,'zzz')).s,401);
  const [offer]=await M.membershipOffers(db,await M.pricingLocation(db,'d'));const u={id:'d',first_name:'T',last_name:'P'};
  const ids=await Promise.all([1,2].map(async()=>null));ids[0]=await M.activateMembership(db,u,offer);ids[1]=await M.activateMembership(db,u,offer);assert.ok(ids[0]);assert.equal(ids[1],null);assert.deepEqual({...count(db)},{m:1,w:1});
  db.raw.exec("UPDATE memberships SET status='past_due', stripe_subscription_id='sub_1'");
  let r=await call(api.get,db,'d');assert.equal(r.b.membership.state,'past_due');assert.equal(r.b.membership.visits,null);assert.equal((await join(db,'d')).s,409);
  r=await call(api.cancel,db,'d',{});assert.equal(r.s,503);assert.equal(db.raw.prepare('SELECT cancel_at_period_end c FROM memberships').get().c,0);
  db.raw.exec("UPDATE memberships SET stripe_subscription_id=NULL");assert.equal((await call(api.cancel,db,'d',{})).b.membership.cancel_at_period_end,true);
});
test('profile',async()=>{
  const db=makeDb();user(db,'a',2,'91360');user(db,'b',2,'91360');
  const patch=b=>call(({request,env})=>P.onRequestPatch({request,env}),db,'a',b);
  assert.equal((await patch({phone:'8055551212'})).s,400);assert.equal((await patch({email:'nope'})).s,400);assert.equal((await patch({first_name:' '})).s,400);assert.equal((await patch({sms_marketing_consent:'false'})).s,400);
  let r=await patch({first_name:'New',email:''});assert.equal(r.b.profile.first_name,'New');assert.equal(r.b.profile.email,null);assert.equal(r.b.profile.sms_service.since_label,'November 5, 2026');
  r=await patch({sms_marketing_consent:true});assert.equal(r.b.profile.sms_service.since_label,'November 5, 2026');assert.notEqual(r.b.profile.sms_marketing.since_label,'November 5, 2026');assert.equal(r.b.profile.sms_service.on,true);
  r=await patch({sms_service_consent:false});assert.ok(r.b.warning);assert.equal(r.b.profile.sms_marketing.on,true);
  r=await patch({sms_marketing_consent:false});r=await patch({sms_service_consent:true});assert.equal(r.b.profile.sms_service.on,true);
  assert.equal(db.raw.prepare("SELECT first_name f FROM users WHERE id='b'").get().f,'Test');
});

/* --- regressions from review, by letter --- */
test('A: only a local machine with no Stripe key activates for free',async()=>{
  for(const env of [{ENVIRONMENT:'production',DEV_CODE_VIA_ACCESS:'1',STRIPE_SECRET_KEY:'sk_live_x'},{DEV_CODE_VIA_ACCESS:'1'},{ENVIRONMENT:'development',STRIPE_SECRET_KEY:'sk_test_51QxR7TpLm9ZkYw3VbN8cHd2Jf6GsA4eUo0iKtXyWqMnBvCzDrE'}]){
    const db=makeDb();user(db,'a',2,'91360');
    assert.equal((await join(db,'a',5999,env)).s,503,JSON.stringify(env));assert.deepEqual({...count(db)},{m:0,w:0});
  }
  const db=makeDb();user(db,'a',2,'91360');assert.equal((await join(db,'a')).s,201);
});
test('B: a slow email change cannot undo a withdrawn consent; both directions are logged',async()=>{
  const db=makeDb();user(db,'a',2,'91360');const patch=(b,d=db)=>call(P.onRequestPatch,d,'a',b);
  await patch({sms_marketing_consent:true});
  // the withdrawal lands after the email request read the row and before it writes
  let raced=false;const slow={...db,batch:async st=>{if(!raced){raced=true;await patch({sms_marketing_consent:false});}return db.batch(st);}};
  assert.equal((await patch({email:'new@example.test'},slow)).s,200);assert.ok(raced);
  const row=db.raw.prepare("SELECT email,sms_marketing_consent c,sms_service_consent s,sms_consent_at t FROM users WHERE id='a'").get();
  assert.deepEqual({...row},{email:'new@example.test',c:0,s:1,t:'2026-11-05T20:00:00.000Z'});
  await patch({sms_marketing_consent:false}); // no change, no row
  const log=db.raw.prepare('SELECT document d,accepted_at t FROM waiver_acceptances ORDER BY id').all();
  assert.deepEqual(log.map(x=>x.d),['sms_marketing','sms_marketing_withdrawn']);assert.ok(log.every(x=>x.t));
});
test('C: only Standard claims a saving',async()=>{
  const db=makeDb();user(db,'a',2,'91360');const o=(await call(api.get,db,'a')).b.offers;
  assert.equal(o.find(x=>x.plan==='standard').break_even.visits,3);assert.equal(o.find(x=>x.plan==='vip').break_even,null);
});
test('E: dates shown must be the dates created, and are kept with the consent',async()=>{
  const db=makeDb();user(db,'a',2,'91360');
  for(const x of [{expect_cycle_start:B.addDays(today.cycle_start,-1)},{expect_renews_on:B.addDays(today.renews_on,-1)},{expect_cycle_start:undefined}]){const r=await join(db,'a',5999,DEV,x);assert.equal(r.s,409);}
  assert.deepEqual({...count(db)},{m:0,w:0});
  assert.equal((await join(db,'a')).s,201);
  const m=db.raw.prepare('SELECT * FROM memberships').get();
  assert.equal(db.raw.prepare('SELECT version v FROM waiver_acceptances').get().v,`${M.RENEWAL_TERMS_VERSION}; price_cents=${m.price_cents}; cycle_start=${m.cycle_start}; renews_on=${M.renewalDate(m)}`);
});
test('F: a body that is JSON but not an object is a 400',async()=>{
  const db=makeDb();user(db,'a',2,'91360');
  for(const b of ['null','[]','3','"x"','{'])for(const fn of [api.join,P.onRequestPatch])assert.equal((await call(fn,db,'a',b)).s,400,b);
  await join(db,'a');for(const fn of [api.cancel,api.resume])assert.equal((await call(fn,db,'a','null')).s,200);
});
test('G: "call us" comes with the number',async()=>{
  const db=makeDb();user(db,'a',2,'91360');await join(db,'a');db.raw.exec("UPDATE memberships SET stripe_subscription_id='sub_1'");
  let r=await call(api.cancel,db,'a',{});assert.equal(r.s,503);assert.deepEqual(r.b.support_phone,{tel:'+18056303805',display:'(805) 630-3805'});
  db.raw.exec('UPDATE memberships SET cancel_at_period_end=1');r=await call(api.resume,db,'a',{});assert.equal(r.s,503);assert.equal(r.b.support_phone.tel,'+18056303805');
});
test('H: account copy promises no texts that are not sent',async()=>{
  const {readFileSync}=await import('node:fs');const page=readFileSync(R+'/public/app/account.html','utf8')+P.SERVICE_OFF_WARNING;
  assert.doesNotMatch(page,/on the way|confirm(ed|ation)|receipts/i);
});
