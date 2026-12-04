/** Destructive verification is restricted to a separately created disposable database. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir,writeFile,rm } from 'node:fs/promises';
import path from 'node:path';
import { PNG } from 'pngjs';
import { connectDatabase,migrate } from './db.js';
import { createApp } from './app.js';
import { declarationTemplate } from './template.js';

const databaseName=process.env.VERIFY_DATABASE_NAME;
if(!databaseName||!/^survey_verify_[a-z0-9_]+$/.test(databaseName)||!process.env.DATABASE_URL)throw Error('A separate survey_verify_* database and DATABASE_URL are required');
const connection=new URL(process.env.DATABASE_URL);connection.pathname='/'+databaseName;
const db=await connectDatabase(connection.toString(),'unused');
assert.equal((await db.query('SELECT current_database() name'))[0].name,databaseName);
assert.equal((await db.query("SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_schema='public'"))[0].n,0,'Verification database must be empty');
await migrate(db);
const dataDir=path.resolve(process.env.VERIFY_OUTPUT_DIR??'/tmp/'+databaseName);
await mkdir(dataDir,{recursive:true});
const password=randomUUID()+'-Verify',secret=randomUUID()+randomUUID();
const service=await createApp(db,{rootDir:process.cwd(),dataDir,secret,adminUsername:'verification',adminPassword:password,publicOrigin:'http://127.0.0.1',isProd:true,trustProxy:false,fontPath:path.resolve('assets/fonts/NotoSansCJKsc-Regular.otf')});
const listener=service.app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>listener.once('listening',resolve));
const address=listener.address();assert.ok(address&&typeof address!=='string');const origin='http://127.0.0.1:'+address.port;
let cookie='',csrf='';
const timings:{verify:number[];submit:number[];browse:number[]}={verify:[],submit:[],browse:[]};
async function call(route:string,body?:unknown,admin=false,expected=200){
 const start=performance.now(),response=await fetch(origin+'/api'+route,{method:body===undefined?'GET':'POST',headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(admin?{Cookie:cookie,'X-CSRF-Token':csrf}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 const text=await response.text();let value:any;try{value=JSON.parse(text);}catch{value=text;}
 assert.equal(response.status,expected,route+': '+(value.error??response.status));
 return {value,response,ms:performance.now()-start};
}
const admin=(route:string,body?:unknown)=>call('/admin'+route,body,true).then(r=>r.value);
const p95=(values:number[])=>Math.round([...values].sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1]??0);
const emit=(event:string,details:unknown)=>console.log(JSON.stringify({event,details}));
function signature(){const p=new PNG({width:720,height:240});p.data.fill(255);for(let x=25;x<680;x++)for(let y=0;y<4;y++){const i=((105+Math.round(30*Math.sin(x/20))+y)*720+x)*4;p.data[i]=20;p.data[i+1]=55;p.data[i+2]=35;}return 'data:image/png;base64,'+PNG.sync.write(p).toString('base64');}
const ink=signature(),answers={position:'自动验收岗位',joinedAt:'2026-01-02',phone:'虚构电话，仅用于测试',...Object.fromEntries(['internal','external','family','conflict'].map(id=>[id,{none:true,rows:[]}]))};
try{
 const employees=Array.from({length:961},(_,i)=>({id:randomUUID(),employeeNo:'VERIFY'+String(i+1).padStart(5,'0'),name:'虚构验收员工'+(i+1),department:'验收部门'+(i%20),position:'验收岗位',joinedAt:'2026-01-02'}));
 await db.query(`INSERT INTO employees(id,employee_no,name,department,position,joined_at) SELECT x.id,x."employeeNo",x.name,x.department,x.position,x."joinedAt" FROM jsonb_to_recordset($1::jsonb) AS x(id text,"employeeNo" text,name text,department text,position text,"joinedAt" text)`,[JSON.stringify(employees)]);
 const login=await call('/admin/login',{username:'verification',password});cookie=login.response.headers.get('set-cookie')!.split(';')[0];csrf=login.value.csrf;
 assert.equal((await call('/admin/overview',undefined,false,401)).response.status,401);
 const q=await admin('/questionnaires',{...declarationTemplate,title:'虚构数据部署验收 · 利益冲突申报'});
 const named=await admin('/questionnaires/'+q.id+'/publish',{audience:'all'});
 await Promise.all(Array.from({length:100},async()=>{const r=await call('/public/surveys/'+named.publicId);timings.browse.push(r.ms);}));
 for(let start=0;start<employees.length;start+=20){
  await Promise.all(employees.slice(start,start+20).map(async e=>{const v=await call('/public/surveys/'+named.publicId+'/verify',{name:e.name,employeeNo:e.employeeNo});timings.verify.push(v.ms);const result=await call('/public/surveys/'+named.publicId+'/submit',{token:v.value.token,answers,signature:ink,consentConfirmed:true});timings.submit.push(result.ms);}));
 }
 const [{n:total}]=await db.query('SELECT COUNT(*)::int n FROM responses WHERE campaign_id=$1',[named.campaignId]);assert.equal(total,961);
 const [{n:ledger}]=await db.query("SELECT COUNT(*)::int n FROM participants WHERE campaign_id=$1 AND status='submitted'",[named.campaignId]);assert.equal(ledger,961);
 const anonDraft={title:'虚构匿名并发验收',description:'测试数据',mode:'anonymous',requiresSignature:false,consentText:'',questions:[{id:'f',type:'long_text',title:'意见',required:true}]};
 const aq=await admin('/questionnaires',anonDraft),anonymous=await admin('/questionnaires/'+aq.id+'/publish',{audience:'all'});
 const verify=await call('/public/surveys/'+anonymous.publicId+'/verify',{name:employees[0].name,employeeNo:employees[0].employeeNo});assert.equal(verify.value.employee,undefined);
 const originalTransaction=db.transaction.bind(db);db.transaction=fn=>originalTransaction(tx=>fn({query:async(sql,params)=>{if(sql.startsWith("UPDATE participants SET status='submitted'"))throw Error('expected verification fault');return tx.query(sql,params);}}));
 try{await call('/public/surveys/'+anonymous.publicId+'/submit',{token:verify.value.token,answers:{f:'匿名测试'}},false,500);}finally{db.transaction=originalTransaction;}
 assert.equal((await db.query('SELECT COUNT(*)::int n FROM responses WHERE campaign_id=$1',[anonymous.campaignId]))[0].n,0);
 assert.equal((await db.query("SELECT COUNT(*)::int n FROM participants WHERE campaign_id=$1 AND status='submitted'",[anonymous.campaignId]))[0].n,0);
 await Promise.all(Array.from({length:20},()=>call('/public/surveys/'+anonymous.publicId+'/submit',{token:verify.value.token,answers:{f:'匿名测试'}})));
 const anonymousRows=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[anonymous.campaignId]);assert.equal(anonymousRows.length,1);assert.equal(anonymousRows[0].employee_id,null);assert.equal(anonymousRows[0].submitted_at,null);assert.equal(anonymousRows[0].signature,null);
 await call('/admin/responses/'+anonymousRows[0].id+'/void',{reason:'禁止匿名按人重置'},true,409);
 const first=(await db.query('SELECT id FROM responses WHERE campaign_id=$1 LIMIT 1',[named.campaignId]))[0];
 await admin('/responses/'+first.id+'/corrections',{content:'仅用于验证的更正附记，原始签名与答卷不变。',reason:'自动验收'});
 let pdfMs:number|null=null;
 if(process.env.VERIFY_SKIP_PDF!=='1'){
  const pdfStart=performance.now(),job=await admin('/campaigns/'+named.campaignId+'/exports',{format:'pdf_zip'});let last=0;
  while(true){const jobs=await admin('/exports'),current=jobs.find((j:any)=>j.id===job.id);assert.notEqual(current.status,'failed',current.error);if(current.progress>=last+100){last=current.progress;emit('pdf_progress',{completed:last,total:current.total});}if(current.status==='completed')break;if(performance.now()-pdfStart>3600000)throw Error('961 PDF export exceeded 60 minutes');await new Promise(resolve=>setTimeout(resolve,1000));}
  pdfMs=Math.round(performance.now()-pdfStart);
 }
 const report={employees:961,concurrentBrowse:100,concurrentSubmit:20,signatureDimensions:'720x240',browseP95Ms:p95(timings.browse),verifyP95Ms:p95(timings.verify),submitP95Ms:p95(timings.submit),pdfCount:pdfMs===null?0:961,pdfExportMs:pdfMs,postgres:true,anonymousRollback:true,anonymousDuplicateRetry:true};
 await writeFile(path.join(dataDir,'verification.json'),JSON.stringify(report,null,2));emit('result',report);
 assert.ok(report.verifyP95Ms<=2000,'verify p95 exceeded 2s');assert.ok(report.submitP95Ms<=2000,'submit p95 exceeded 2s');
}finally{
 await new Promise<void>(resolve=>listener.close(()=>resolve()));await service.close();
 if(process.env.VERIFY_KEEP_OUTPUT!=='1')await rm(dataDir,{recursive:true,force:true});
}
