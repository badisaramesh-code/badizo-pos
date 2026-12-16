const test=require('node:test');const assert=require('node:assert/strict');
const dbPath=require.resolve('../config/db');const authPath=require.resolve('../middleware/auth');
let queries=[],commits=0,rollbacks=0,fail=false,linked=false,duplicate=false,reminderDeleted=false;
const c={beginTransaction:async()=>{},commit:async()=>{commits++},rollback:async()=>{rollbacks++},release:()=>{},query:async(sql,args=[])=>{
 queries.push({sql,args});
 if(sql.includes('GET_LOCK'))return [[{acquired:1}]];
 if(sql.includes('UPPER(TRIM(COALESCE(details'))return [duplicate?[{id:7}]:[]];
 if(sql.includes('FROM local_payment_diary d WHERE d.create_request_id'))return [linked?[{id:8,bill_no:'LEDGER-7',version:reminderDeleted?1:0,reminder_status:reminderDeleted?'DELETE':'RESTORE'}]:[]];
 if(sql.includes('FROM local_payment_diary WHERE id=? FOR UPDATE'))return [[{id:8,bill_date:'2026-11-01',due_date:'2026-11-16',amount:100}]];
 if(sql.includes('WHERE request_id=?'))return [[]];
 if(sql.includes('AS restored')){
  const restored=queries.some(q=>q.sql.includes('INSERT INTO local_payment_diary_changes')&&q.args[1]==='RESTORE');
  return [[{version:restored?2:reminderDeleted?1:0,deleted:reminderDeleted?1:0,restored:restored?2:0}]];
 }
 if(sql.includes('AS settled'))return [[{settled:0}]];
 if(sql.includes('SELECT MAX(id) AS version'))return [[{version:2}]];
 if(sql.includes('INSERT INTO local_payment_diary_changes')&&args[1]==='DELETE')reminderDeleted=true;
 if(sql.includes('INSERT INTO local_payment_diary_changes')&&args[1]==='RESTORE')reminderDeleted=false;
 if(sql.includes('FROM local_account_ledgers'))return [[{account_name:'SUPPLIER'}]];
 if(sql.includes('FROM local_payment_diary_years'))return [[]];
 if(sql.includes('SELECT id FROM local_account_entries'))return [[{id:7}]];
 if(sql.includes('INSERT INTO local_payment_diary')&&fail)throw Error('failed reminder');
 return [{insertId:7,affectedRows:1}];
}};
require.cache[dbPath]={id:dbPath,filename:dbPath,loaded:true,exports:{getConnection:async()=>c}};
require.cache[authPath]={id:authPath,filename:authPath,loaded:true,exports:{authenticate:()=>{},authorize:()=>()=>{}}};
const router=require('../routes/localAccounts');
async function save(body,editing=false){queries=[];commits=0;rollbacks=0;let status=200,result;const route=router.stack.find(l=>l.route?.path===(editing?'/:id':'/')&&l.route.methods[editing?'put':'post']);await route.route.stack[0].handle({body,params:{id:7},user:{username:'admin'}},{status(n){status=n;return this},json(v){result=v}});return {status,result};}
const bill={account_scope:'NON_LOCAL',entry_date:'2026-11-01',account_name:'SUPPLIER',details:'BILL 23',cr_amount:'100',credit_days:'15'};
test('duplicate bills in both scopes save only after explicit confirmation',async()=>{
 duplicate=true;
 try {
  for(const scope of ['LOCAL','NON_LOCAL']){
   const posting={...bill,account_scope:scope,details:' slip ',dr_amount:'27325',cr_amount:'',remarks:'Different remarks'};
   const r=await save(posting);
   assert.equal(r.status,409);
   assert.equal(r.result.code,'DUPLICATE_LOCAL_POSTING');
   assert.equal(commits,0);
   assert.equal(rollbacks,1);
   assert.ok(!queries.some(q=>q.sql.includes('INSERT INTO')));
   assert.deepEqual(queries.find(q=>q.sql.includes('UPPER(TRIM(COALESCE(details')).args,
    [scope,'SUPPLIER',bill.entry_date,'SLIP','27325.00','0.00']);
   assert.match(queries.at(-1).sql,/RELEASE_LOCK/);
   const confirmed=await save({...posting,allow_duplicate:true});
   assert.equal(confirmed.status,200);
   assert.equal(commits,1);
   assert.ok(queries.some(q=>q.sql.includes('INSERT INTO local_account_entries')));
   assert.ok(queries.some(q=>q.sql.includes('INSERT INTO local_payment_diary')));
  }
 } finally { duplicate=false; }
});
test('bill days atomically create the matching scoped diary reminder',async()=>{const r=await save(bill);assert.equal(r.status,200);assert.equal(commits,1);const row=queries.find(q=>q.sql.includes('INSERT INTO local_payment_diary'));assert.deepEqual(row.args.slice(0,6),['NON_LOCAL','SUPPLIER','LEDGER-7','2026-11-01','2026-11-16',100]);});
test('blank days skip diary; zero days is due on bill date',async()=>{await save({...bill,credit_days:''});assert.ok(!queries.some(q=>q.sql.includes('INSERT INTO local_payment_diary')));await save({...bill,credit_days:'0'});assert.equal(queries.find(q=>q.sql.includes('INSERT INTO local_payment_diary')).args[4],bill.entry_date);});
test('invalid days fail before any write',async()=>{for(const credit_days of ['-1','1.5','3651','abc']){assert.equal((await save({...bill,credit_days})).status,400);assert.equal(queries.length,0);}});
test('diary failure rolls back the bill',async()=>{fail=true;assert.equal((await save(bill)).status,500);assert.equal(rollbacks,1);assert.equal(commits,0);fail=false;});
test('ledger entry can be edited again after its reminder was removed',async()=>{
 linked=true;
 try {
  const withoutDays={...bill,credit_days:''};
  assert.equal((await save(withoutDays,true)).status,200);
  assert.equal(reminderDeleted,true);
  assert.equal(commits,1);
  assert.equal((await save({...withoutDays,cr_amount:'113230'},true)).status,200);
  assert.equal(commits,1);
  assert.ok(!queries.some(q=>q.sql.includes('INSERT INTO local_payment_diary')));
  assert.deepEqual(queries.find(q=>q.sql.includes('UPDATE local_account_entries')).args.slice(-2),[113230,7]);
  const edited={...bill,entry_date:'2026-11-26',account_name:'NEW SUPPLIER',details:'BILL 5154',remarks:'Corrected',dr_amount:'113230',cr_amount:'',credit_days:'6'};
  assert.equal((await save(edited,true)).status,200);
  assert.equal(commits,1);
  assert.deepEqual(queries.find(q=>q.sql.includes('UPDATE local_account_entries')).args,
   ['NON_LOCAL','2026-11-26','NEW SUPPLIER','BILL 5154','Corrected',113230,0,7]);
  assert.deepEqual(queries.find(q=>q.sql.includes('UPDATE local_payment_diary SET')).args,
   ['NON_LOCAL','NEW SUPPLIER','LEDGER-7','2026-11-26','2026-12-02',113230,'BILL 5154 | Corrected',8]);
  assert.deepEqual(queries.filter(q=>q.sql.includes('INSERT INTO local_payment_diary_changes')).map(q=>q.args[1]),['RESTORE','EDIT']);
 } finally {linked=false;reminderDeleted=false;}
});

test('DR bills also schedule their bill amount',async()=>{const r=await save({...bill,cr_amount:0,dr_amount:6783,credit_days:28,entry_date:'2026-10-15'});assert.equal(r.status,200);const row=queries.find(q=>q.sql.includes('INSERT INTO local_payment_diary'));assert.equal(row.args[4],'2026-11-12');assert.equal(row.args[5],6783);});
