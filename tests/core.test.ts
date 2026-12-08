import { after,before,test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import ExcelJS from 'exceljs';
import { PNG } from 'pngjs';
import request from 'supertest';
import { connectDatabase,migrate,type Database } from '../src/server/db.js';
import { createApp } from '../src/server/app.js';
import { exportPayload } from '../src/server/exports.js';
import { declarationTemplate } from '../src/server/template.js';
import { validateDraft,validateAnswers } from '../src/shared/survey.js';

let db:Database,server:Awaited<ReturnType<typeof createApp>>,client:ReturnType<typeof request.agent>,csrf:string,dir:string;
const adminPassword='Synthetic-admin-password-2026';
const send=(url:string,data:unknown={})=>client.post('/api'+url).set('X-CSRF-Token',csrf).send(data);
function ink(offset=0){const png=new PNG({width:300,height:100});for(let i=0;i<png.data.length;i+=4){png.data[i]=255;png.data[i+1]=255;png.data[i+2]=255;png.data[i+3]=255;}for(let x=25;x<250;x++)for(let y=0;y<4;y++){const i=((40+offset+Math.round(12*Math.sin(x/13))+y)*300+x)*4;png.data[i]=15;png.data[i+1]=50;png.data[i+2]=30;}return 'data:image/png;base64,'+PNG.sync.write(png).toString('base64');}
async function newCampaign(mode='named',requiresSignature=false){const create=await send('/admin/questionnaires',{title:'自动验证问卷',description:'仅测试',mode,requiresSignature,consentText:requiresSignature?'本人确认所填内容真实。':'',questions:[{id:'feedback',title:'意见建议',type:'long_text',required:true}]});assert.equal(create.status,200);const publish=await send('/admin/questionnaires/'+create.body.id+'/publish',{audience:'all'});assert.equal(publish.status,200);return {questionnaireId:create.body.id,...publish.body};}
async function verify(publicId:string,who='甲'){const r=await request(server.app).post('/api/public/surveys/'+publicId+'/verify').send({name:'测试员工'+who,employeeNo:who==='甲'?'0001':'0002'});assert.equal(r.status,200);return r.body;}
const submit=(publicId:string,token:string,answers:any={feedback:'测试反馈'},signature?:string)=>request(server.app).post('/api/public/surveys/'+publicId+'/submit').send({token,answers,signature,consentConfirmed:!!signature});
before(async()=>{
 dir=await mkdtemp(path.join(tmpdir(),'tr-survey-test-'));const testUrl=process.env.TEST_DATABASE_URL;if(testUrl&&!/^\/survey_test_[a-z0-9_]+$/.test(new URL(testUrl).pathname))throw Error('PostgreSQL tests require a disposable survey_test_* database');db=await connectDatabase(testUrl,path.join(dir,'db'));await migrate(db);
 server=await createApp(db,{rootDir:process.cwd(),dataDir:dir,secret:'synthetic-session-secret-at-least-32-chars',adminUsername:'testadmin',adminPassword,publicOrigin:'http://127.0.0.1',isProd:false,trustProxy:false,enableQueue:false,fontPath:path.resolve('assets/fonts/NotoSansCJKsc-Regular.otf')});
 client=request.agent(server.app);const login=await client.post('/api/admin/login').send({username:'testadmin',password:adminPassword});assert.equal(login.status,200);csrf=login.body.csrf;
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet('员工花名册');sheet.addRow(['仅用于自动验证的虚构员工']);sheet.addRow(['员工号','姓名','部门','岗位','入职日期']);sheet.addRow(['0001','测试员工甲','测试部门A','测试岗位',new Date('2026-01-02')]);sheet.addRow(['0002','测试员工乙','测试部门B','测试岗位',new Date('2026-01-03')]);
 const preview=await client.post('/api/admin/import/preview').set('X-CSRF-Token',csrf).set('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(Buffer.from(await book.xlsx.writeBuffer()));assert.equal(preview.status,200);assert.equal(preview.body.count,2);assert.equal(preview.body.headerRow,2);const commit=await send('/admin/import/commit',{token:preview.body.token});assert.equal(commit.status,200);
});
after(async()=>{await server?.close();if(dir)await rm(dir,{recursive:true,force:true});});
test('管理员权限、CSRF和名册导入保留前导零',async()=>{
 assert.equal((await request(server.app).get('/api/admin/employees')).status,401);
 assert.equal((await client.post('/api/admin/questionnaires').send({})).status,403);
 assert.equal((await client.post('/api/admin/questionnaires').set('X-CSRF-Token',csrf).set('Origin','https://other.invalid').send({})).status,403);
 const rows=await client.get('/api/admin/employees');assert.equal(rows.body.employees.length,2);assert.equal(rows.body.employees[0].employee_no,'0001');
});
test('HTTP部署可保存管理员会话，HTTPS部署默认保留Secure标记',async()=>{
 const config={rootDir:process.cwd(),dataDir:dir,secret:'synthetic-cookie-verification-secret',adminUsername:'testadmin',adminPassword,publicOrigin:'http://survey.invalid:4028',isProd:true,trustProxy:false,enableQueue:false,fontPath:path.resolve('assets/fonts/NotoSansCJKsc-Regular.otf')};
 const http=await createApp(db,{...config,secureCookies:false}),browser=request.agent(http.app);
 const login=await browser.post('/api/admin/login').send({username:'testadmin',password:adminPassword});assert.equal(login.status,200);const cookie=String(login.headers['set-cookie']);assert.match(cookie,/HttpOnly/);assert.match(cookie,/SameSite=Strict/);assert.doesNotMatch(cookie,/; Secure/);
 assert.equal((await browser.get('/api/admin/me')).status,200);
 assert.equal((await browser.post('/api/admin/questionnaires').set('X-CSRF-Token',login.body.csrf).set('Origin','http://other.invalid').send({})).status,403);
 const https=await createApp(db,config),secureLogin=await request(https.app).post('/api/admin/login').send({username:'testadmin',password:adminPassword});assert.match(String(secureLogin.headers['set-cookie']),/; Secure/);
});
test('指定管理员可独立添加和停用，停用后会话失效',async()=>{
 assert.equal((await send('/admin/accounts',{username:'otheradmin',password:'Synthetic-other-password-2026'})).status,200);
 const other=request.agent(server.app);const login=await other.post('/api/admin/login').send({username:'otheradmin',password:'Synthetic-other-password-2026'});assert.equal(login.status,200);
 const accounts=await client.get('/api/admin/accounts');const account=accounts.body.find((a:any)=>a.username==='otheradmin');
 assert.equal((await client.patch('/api/admin/accounts/'+account.id).set('X-CSRF-Token',csrf).send({active:false})).status,200);assert.equal((await other.get('/api/admin/me')).status,401);
});
test('实名并发只保存一次、锁题、更正不改原件、作废后可重填',async()=>{
 const c=await newCampaign('named',true),v=await verify(c.publicId),signature=ink();
 const noSign=await submit(c.publicId,v.token);assert.equal(noSign.status,400);
 const hugeHeader=Buffer.from(signature.slice(22),'base64');hugeHeader.writeUInt32BE(1000000,16);const huge=await submit(c.publicId,v.token,{feedback:'无效图片测试'},'data:image/png;base64,'+hugeHeader.toString('base64'));assert.equal(huge.status,400);
 const replies=await Promise.all(Array.from({length:6},()=>submit(c.publicId,v.token,{feedback:'原始申报内容'},signature)));assert.ok(replies.every(r=>r.status===200));
 let rows=await db.query('SELECT * FROM responses WHERE campaign_id=$1 AND valid',[c.campaignId]);assert.equal(rows.length,1);assert.equal(rows[0].signature,signature);
 const original=rows[0];const edit=await client.put('/api/admin/questionnaires/'+c.questionnaireId).set('X-CSRF-Token',csrf).send({...declarationTemplate,title:'不应覆盖'});assert.equal(edit.status,409);
 assert.equal((await send('/admin/responses/'+original.id+'/corrections',{content:'增加一条更正说明',reason:'本人联系管理员核实'})).status,200);
 rows=await db.query('SELECT answers,signature FROM responses WHERE id=$1',[original.id]);assert.deepEqual(rows[0].answers,{feedback:'原始申报内容'});assert.equal(rows[0].signature,signature);
 assert.equal((await send('/admin/responses/'+original.id+'/void',{reason:'核实为误填，需要重新申报'})).status,200);
 const again=await verify(c.publicId);assert.ok(again.token);assert.equal((await submit(c.publicId,again.token,{feedback:'重新填写内容'},signature)).status,200);
 rows=await db.query('SELECT valid FROM responses WHERE campaign_id=$1',[c.campaignId]);assert.equal(rows.length,2);assert.equal(rows.filter(r=>r.valid).length,1);
});
test('匿名数据无员工关联，参与可统计，重试不多票且禁止个人重置',async()=>{
 const c=await newCampaign('anonymous'),v=await verify(c.publicId);assert.equal(v.employee,undefined);
 const results=await Promise.all(Array.from({length:8},()=>submit(c.publicId,v.token)));assert.ok(results.every(r=>r.status===200));assert.ok(results.every(r=>r.body.id===undefined));
 const [row]=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);assert.equal(row.employee_id,null);assert.equal(row.signature,null);assert.equal(row.submitted_at,null);
 const participants=await db.query('SELECT * FROM participants WHERE campaign_id=$1',[c.campaignId]);assert.equal(participants.filter(p=>p.status==='submitted').length,1);assert.ok(participants.every(p=>!Object.hasOwn(p,'response_id')));
 const raw=await client.get('/api/admin/responses/'+row.id);assert.equal(raw.body.response.employee_id,undefined);assert.equal(raw.body.response.submitted_at,undefined);assert.equal(raw.body.response.snapshot,undefined);
 assert.equal((await send('/admin/responses/'+row.id+'/void',{reason:'不能按个人重置'})).status,409);assert.equal((await send('/admin/responses/'+row.id+'/refill',{reason:'匿名不能退回个人'})).status,409);
 assert.equal((await send('/admin/responses/'+row.id+'/corrections',{content:'不应修改',reason:'匿名'})).status,409);
 const second=await verify(c.publicId,'乙');assert.equal((await submit(c.publicId,second.token)).status,200);
 assert.equal((await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId])).length,2);
});
test('匿名保存中途失败时整体回滚，断网式重试仍可完成',async()=>{
 const c=await newCampaign('anonymous'),v=await verify(c.publicId);const original=db.transaction.bind(db);
 db.transaction=async fn=>original(tx=>fn({query:async(sql,params)=>{if(sql.startsWith("UPDATE participants SET status='submitted'"))throw new Error('injected-failure');return tx.query(sql,params);}}));
 const failed=await submit(c.publicId,v.token);assert.equal(failed.status,500);db.transaction=original;
 assert.equal((await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId])).length,0);assert.ok((await db.query('SELECT status FROM participants WHERE campaign_id=$1',[c.campaignId])).every(p=>p.status==='pending'));
 assert.equal((await submit(c.publicId,v.token)).status,200);assert.equal((await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId])).length,1);
});
test('匿名禁签名、单人发布和直接身份题；重复组正确区分无与漏填',async()=>{
 assert.throws(()=>validateDraft({...declarationTemplate,mode:'anonymous'}));
 assert.throws(()=>validateAnswers([{id:'required',title:'必填内容',type:'short_text',required:true}],{required:'   '}));
 assert.throws(()=>validateDraft({title:'匿名',description:'',mode:'anonymous',requiresSignature:false,consentText:'',questions:[{id:'n',type:'short_text',title:'本人姓名'}]}));
 assert.throws(()=>validateAnswers(declarationTemplate.questions,{position:'岗位',joinedAt:'2026-01-02',phone:'电话'}));
 const a=validateAnswers(declarationTemplate.questions,{position:'岗位',joinedAt:'2026-01-02',phone:'电话',...Object.fromEntries(['internal','external','family','conflict'].map(id=>[id,{none:true,rows:[]}]))});assert.equal((a.family as any).none,true);
 const create=await send('/admin/questionnaires',{title:'单人匿名检查',description:'',mode:'anonymous',questions:[{id:'f',title:'意见',type:'short_text'}],requiresSignature:false,consentText:''});
 const employees=await db.query('SELECT id FROM employees LIMIT 1');const publish=await send('/admin/questionnaires/'+create.body.id+'/publish',{audience:'employees',employeeIds:[employees[0].id]});assert.equal(publish.status,400);
});
test('名单快照不随花名册修改，关闭后拒绝提交',async()=>{
 const c=await newCampaign();await db.query("UPDATE employees SET department='已变更部门' WHERE employee_no='0001'");const detail=await client.get('/api/admin/campaigns/'+c.campaignId);assert.equal(detail.body.participants.find((p:any)=>p.snapshot.employeeNo==='0001').snapshot.department,'测试部门A');
 const v=await verify(c.publicId);await client.patch('/api/admin/campaigns/'+c.campaignId).set('X-CSRF-Token',csrf).send({state:'closed'});assert.equal((await submit(c.publicId,v.token)).status,409);await db.query("UPDATE employees SET department='测试部门A' WHERE employee_no='0001'");
});
async function runWorker(payload:any){return new Promise<any>((resolve,reject)=>{let result:any;const worker=new Worker(new URL('../src/server/export-worker.mjs',import.meta.url),{workerData:payload});worker.on('message',m=>{if(m.failed)reject(Error(m.error));if(m.done)result=m;});worker.on('error',reject);worker.on('exit',code=>code===0&&result?resolve(result):reject(Error('导出未完成')));});}
test('Excel和中文签名PDF可生成，匿名导出不带参与信息且下载需登录',async()=>{
 const c=await newCampaign('named',true),v=await verify(c.publicId);await submit(c.publicId,v.token,{feedback:'用于验证中文排版和原始签名的完整申报内容。'.repeat(80)},ink());
 const [response]=await db.query('SELECT id FROM responses WHERE campaign_id=$1',[c.campaignId]);await send('/admin/responses/'+response.id+'/corrections',{content:'管理员更正附记，应在独立附页显示。',reason:'测试更正原因'});
 const pendingJob=await send('/admin/campaigns/'+c.campaignId+'/exports',{format:'participants',participantStatus:'pending'});assert.equal(pendingJob.status,200);const [pending]=await db.query('SELECT * FROM export_jobs WHERE id=$1',[pendingJob.body.id]);const pendingPayload=await exportPayload(db,pending);assert.equal(pendingPayload.participants!.length,1);assert.equal(pendingPayload.participants![0].snapshot.employeeNo,'0002');
 for(const format of ['xlsx','pdf','pdf_zip']){
  const jobReply=await send('/admin/campaigns/'+c.campaignId+'/exports',{format,responseId:response.id});assert.equal(jobReply.status,200);const [job]=await db.query('SELECT * FROM export_jobs WHERE id=$1',[jobReply.body.id]);const payload=await exportPayload(db,job);const out=await runWorker({...payload,format,jobId:job.id,outputDir:dir,fontPath:path.resolve('assets/fonts/NotoSansCJKsc-Regular.otf')});const bytes=await readFile(path.join(dir,out.fileName));assert.ok(bytes.length>1000);if(format==='pdf')assert.equal(bytes.subarray(0,4).toString(),'%PDF');else if(format==='xlsx'){const w=new ExcelJS.Workbook();await w.xlsx.load(bytes as any);assert.equal(w.worksheets[0].getRow(2).getCell(2).text,'0001');assert.ok(w.getWorksheet('管理员更正记录'));}else assert.equal(bytes.subarray(0,2).toString(),'PK');
  assert.equal((await request(server.app).get('/api/admin/exports/'+job.id+'/download')).status,401);
 }
 const anon=await newCampaign('anonymous'),av=await verify(anon.publicId);await submit(anon.publicId,av.token);const payload=await exportPayload(db,{campaign_id:anon.campaignId,format:'xlsx'});assert.equal((payload as any).participants,undefined);assert.ok(payload.responses!.every((r:any)=>r.employee_id===undefined&&r.snapshot===undefined&&r.submitted_at===undefined));
});
test('目录持久化在关闭重开后保留已提交事务',async()=>{
 const location=path.join(dir,'persistence');let d=await connectDatabase(undefined,location);await d.query('CREATE TABLE durable (value TEXT)');await d.transaction(tx=>tx.query('INSERT INTO durable VALUES($1)',['saved']));await d.close();d=await connectDatabase(undefined,location);assert.equal((await d.query('SELECT value FROM durable'))[0].value,'saved');await d.close();
});
test('本地重启不会把初始账号文件替换成未生效的随机密码',async()=>{
 const location=path.join(dir,'startup'),entry=path.resolve('src/server/index.ts');await import('node:fs/promises').then(fs=>fs.mkdir(location));
 async function startup(password?:string){
  const env={...process.env,NODE_ENV:'development',DATABASE_URL:'',DATA_DIR:path.join(location,'data'),HOST:'127.0.0.1',PORT:'0',ADMIN_USERNAME:'startupadmin',ADMIN_PASSWORD:password??'',SESSION_SECRET:'synthetic-startup-test-secret'};
  const child=spawn(process.execPath,['--import',import.meta.resolve('tsx'),entry],{cwd:location,env,stdio:['ignore','pipe','pipe']});let output='';
  try{await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('startup timed out')),15000);child.stdout.on('data',d=>{output+=d;if(output.includes('Survey server:')){clearTimeout(timer);resolve();}});child.once('exit',code=>{clearTimeout(timer);reject(Error('startup exited '+code));});child.once('error',reject);});}
  finally{const exit=new Promise<void>(resolve=>child.once('exit',()=>resolve()));child.kill('SIGTERM');await exit;}
 }
 await startup('Synthetic-first-start-password');const access=path.join(location,'.secrets/admin-access.txt'),first=await readFile(access,'utf8');assert.ok(first.includes('Synthetic-first-start-password'));await startup();assert.equal(await readFile(access,'utf8'),first);
});

test('签名退回后原二维码可在截止后重填，原件留档且旧凭证失效',async()=>{
 const c=await newCampaign('named',true),first=await verify(c.publicId),oldSignature=ink();
 await submit(c.publicId,first.token,{feedback:'最初申报内容'},oldSignature);
 const [old]=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);
 await client.patch('/api/admin/campaigns/'+c.campaignId).set('X-CSRF-Token',csrf).send({state:'closed'});
 assert.equal((await request(server.app).post('/api/admin/responses/'+old.id+'/refill').send({reason:'签名不规范'})).status,401);
 assert.equal((await send('/admin/responses/'+old.id+'/refill',{reason:'  '})).status,400);
 const reason='签名不规范，请端正书写完整姓名后重新填写。';
 assert.equal((await send('/admin/responses/'+old.id+'/refill',{reason})).status,200);
 const [archived]=await db.query('SELECT * FROM responses WHERE id=$1',[old.id]);
 assert.equal(archived.valid,false);assert.equal(archived.returned_for_refill,true);assert.equal(archived.signature,oldSignature);assert.deepEqual(archived.answers,{feedback:'最初申报内容'});assert.equal(archived.void_reason,reason);assert.ok(archived.void_admin);assert.ok(archived.void_at);
 const details=await client.get('/api/admin/campaigns/'+c.campaignId);const participant=details.body.participants.find((p:any)=>p.snapshot.employeeNo==='0001');assert.equal(participant.status,'pending');assert.equal(participant.refill_required,true);assert.equal(participant.refill_reason,reason);
 const again=await verify(c.publicId);assert.ok(again.token);assert.equal(again.refill.reason,reason);assert.equal(again.answers,undefined);assert.equal(again.signature,undefined);
 const other=await request(server.app).post('/api/public/surveys/'+c.publicId+'/verify').send({name:'测试员工乙',employeeNo:'0002'});assert.equal(other.status,409);
 const stale=await submit(c.publicId,first.token,{feedback:'旧请求不能恢复旧签名'},oldSignature);assert.equal(stale.status,409);assert.match(stale.body.error,/重新扫码/);
 assert.equal((await submit(c.publicId,again.token,{feedback:'缺少重新签名'})).status,400);
 const noConsent=await request(server.app).post('/api/public/surveys/'+c.publicId+'/submit').send({token:again.token,answers:{feedback:'新内容'},signature:ink(6),consentConfirmed:false});assert.equal(noConsent.status,400);
 const pendingReply=await send('/admin/campaigns/'+c.campaignId+'/exports',{format:'participants',participantStatus:'refill'});assert.equal(pendingReply.status,200);const [pendingJob]=await db.query('SELECT * FROM export_jobs WHERE id=$1',[pendingReply.body.id]);const pending=await exportPayload(db,pendingJob);assert.equal(pending.participants!.length,1);assert.equal(pending.participants![0].refill_reason,reason);
 const pendingFile=await runWorker({...pending,format:'participants',jobId:pendingJob.id,outputDir:dir,fontPath:path.resolve('assets/fonts/NotoSansCJKsc-Regular.otf')});const workbook=new ExcelJS.Workbook();await workbook.xlsx.readFile(path.join(dir,pendingFile.fileName));assert.equal(workbook.worksheets[0].getCell('D2').text,'待重填');assert.equal(workbook.worksheets[0].getCell('E2').text,reason);
 const newSignature=ink(6),replies=await Promise.all(Array.from({length:6},()=>submit(c.publicId,again.token,{feedback:'重新填写后的申报'},newSignature)));assert.ok(replies.every(r=>r.status===200));
 const rows=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);assert.equal(rows.length,2);assert.equal(rows.filter(r=>r.valid).length,1);assert.equal(rows.find(r=>r.valid).signature,newSignature);
 const [p]=await db.query('SELECT status,refill_required,refill_reason,fill_version FROM participants WHERE campaign_id=$1 AND employee_id=$2',[c.campaignId,old.employee_id]);assert.equal(p.status,'submitted');assert.equal(p.refill_required,false);assert.equal(p.refill_reason,null);assert.equal(p.fill_version,1);
 assert.equal((await verify(c.publicId)).submitted,true);assert.equal((await submit(c.publicId,first.token,{feedback:'过时请求'},oldSignature)).status,409);
 const current=await exportPayload(db,{campaign_id:c.campaignId,format:'xlsx'});assert.equal(current.responses!.length,1);assert.equal(current.responses![0].answers.feedback,'重新填写后的申报');assert.notEqual(current.responses![0].id,old.id);
 assert.equal((await db.query("SELECT * FROM audit_events WHERE action='return_for_refill' AND object_id=$1",[old.id])).length,1);
});

test('过期轮次仅退回者可重填，并发退回只恢复一次名额',async()=>{
 const c=await newCampaign('named',true),first=await verify(c.publicId),other=await verify(c.publicId,'乙');await submit(c.publicId,first.token,{feedback:'原内容'},ink());
 const [r]=await db.query('SELECT id,employee_id FROM responses WHERE campaign_id=$1',[c.campaignId]);await db.query("UPDATE campaigns SET deadline=NOW()-INTERVAL '1 minute' WHERE id=$1",[c.campaignId]);
 const results=await Promise.all(Array.from({length:2},()=>send('/admin/responses/'+r.id+'/refill',{reason:'重新手写完整姓名'})));assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 assert.equal((await db.query('SELECT fill_version FROM participants WHERE campaign_id=$1 AND employee_id=$2',[c.campaignId,r.employee_id]))[0].fill_version,1);
 assert.equal((await submit(c.publicId,other.token,{feedback:'不能趁他人退回补填'},ink())).status,409);
 const fresh=await verify(c.publicId);assert.equal((await submit(c.publicId,fresh.token,{feedback:'过期后定向重填'},ink(8))).status,200);
});

test('退回重填中途出错时原答卷、名额和审计一起回滚',async()=>{
 const c=await newCampaign('named',true),v=await verify(c.publicId);await submit(c.publicId,v.token,{feedback:'应保留为有效原件'},ink());const [r]=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);
 const original=db.transaction.bind(db);db.transaction=fn=>original(tx=>fn({query:async(sql,params)=>{if(sql.startsWith("UPDATE participants SET status='pending'"))throw Error('expected refill failure');return tx.query(sql,params);}}));
 try{assert.equal((await send('/admin/responses/'+r.id+'/refill',{reason:'测试事务回滚'})).status,500);}finally{db.transaction=original;}
 const [response]=await db.query('SELECT valid,returned_for_refill FROM responses WHERE id=$1',[r.id]);assert.equal(response.valid,true);assert.equal(response.returned_for_refill,false);
 const [p]=await db.query('SELECT status,fill_version,refill_required FROM participants WHERE campaign_id=$1 AND employee_id=$2',[c.campaignId,r.employee_id]);assert.equal(p.status,'submitted');assert.equal(p.fill_version,0);assert.equal(p.refill_required,false);
 assert.equal((await db.query("SELECT id FROM audit_events WHERE action='return_for_refill' AND object_id=$1",[r.id])).length,0);
});

test('草稿可删除到回收站并恢复，删除操作要求管理员和CSRF',async()=>{
 const created=await send('/admin/questionnaires',{title:'误建的测试草稿',description:'应完整保留',mode:'named',requiresSignature:false,consentText:'',questions:[{id:'draft-feedback',title:'草稿意见',type:'short_text'}]});const id=created.body.id;
 const before=(await client.get('/api/admin/overview')).body;
 assert.equal((await request(server.app).delete('/api/admin/questionnaires/'+id)).status,401);
 assert.equal((await client.delete('/api/admin/questionnaires/'+id)).status,403);
 assert.equal((await client.delete('/api/admin/questionnaires/'+id).set('X-CSRF-Token',csrf).send({})).status,200);
 assert.equal((await client.get('/api/admin/questionnaires')).body.some((q:any)=>q.id===id),false);
 const trash=(await client.get('/api/admin/questionnaires?includeDeleted=1')).body.find((q:any)=>q.id===id);assert.ok(trash.deleted_at);
 assert.equal((await client.get('/api/admin/overview')).body.surveys,before.surveys-1);
 assert.equal((await client.get('/api/admin/questionnaires/'+id)).status,410);
 assert.equal((await send('/admin/questionnaires/'+id+'/copy')).status,410);
 assert.equal((await send('/admin/questionnaires/'+id+'/publish',{audience:'all'})).status,410);
 assert.equal((await send('/admin/questionnaires/'+id+'/save-template',{title:'不应保存'})).status,410);
 assert.equal((await client.delete('/api/admin/questionnaires/'+id).set('X-CSRF-Token',csrf).send({})).status,200);
 assert.equal((await db.query("SELECT id FROM audit_events WHERE object_id=$1 AND action='delete_questionnaire'",[id])).length,1);
 assert.equal((await send('/admin/questionnaires/'+id+'/restore')).status,200);
 const restored=await client.get('/api/admin/questionnaires/'+id);assert.equal(restored.status,200);assert.equal(restored.body.title,'误建的测试草稿');assert.equal(restored.body.description,'应完整保留');assert.equal(restored.body.campaign,null);
 assert.equal((await send('/admin/questionnaires/'+id+'/restore')).status,200);
 assert.equal((await db.query("SELECT id FROM audit_events WHERE object_id=$1 AND action='restore_questionnaire'",[id])).length,1);
});

test('已发布问卷删除后关闭全部填写路径，恢复保留原链接、答卷、签名和截止规则',async()=>{
 const c=await newCampaign('named',true),v=await verify(c.publicId),other=await verify(c.publicId,'乙'),signature=ink();await submit(c.publicId,v.token,{feedback:'删除前的原始内容'},signature);
 const [response]=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);
 const jobReply=await send('/admin/campaigns/'+c.campaignId+'/exports',{format:'xlsx'});
 const before=(await client.get('/api/admin/overview')).body;
 assert.equal((await client.delete('/api/admin/questionnaires/'+c.questionnaireId).set('X-CSRF-Token',csrf).send({})).status,400);
 assert.equal((await client.delete('/api/admin/questionnaires/'+c.questionnaireId).set('X-CSRF-Token',csrf).send({confirmStop:true})).status,200);
 const [saved]=await db.query('SELECT * FROM responses WHERE id=$1',[response.id]);assert.equal(saved.signature,signature);assert.deepEqual(saved.answers,{feedback:'删除前的原始内容'});assert.equal(saved.valid,true);
 const after=(await client.get('/api/admin/overview')).body;assert.equal(after.surveys,before.surveys-1);assert.equal(after.collecting,before.collecting-1);assert.equal(after.responses,before.responses-1);
 assert.equal((await request(server.app).get('/api/public/surveys/'+c.publicId)).status,410);
 assert.equal((await request(server.app).post('/api/public/surveys/'+c.publicId+'/verify').send({name:'测试员工甲',employeeNo:'0001'})).status,410);
 assert.equal((await submit(c.publicId,other.token,{feedback:'已拿到凭证也不能趁删除时提交'},ink())).status,410);
 assert.equal((await client.get('/api/admin/campaigns/'+c.campaignId)).status,410);
 assert.equal((await client.get('/api/admin/responses/'+response.id)).status,410);
 assert.equal((await send('/admin/responses/'+response.id+'/refill',{reason:'不应退回删除中的答卷'})).status,410);
 assert.equal((await send('/admin/campaigns/'+c.campaignId+'/exports',{format:'xlsx'})).status,410);
 await assert.rejects(exportPayload(db,{campaign_id:c.campaignId,format:'xlsx'}));
 const [job]=await db.query('SELECT status,error FROM export_jobs WHERE id=$1',[jobReply.body.id]);assert.equal(job.status,'failed');assert.match(job.error,/回收站/);
 assert.equal((await send('/admin/exports/'+jobReply.body.id+'/retry')).status,410);
 await db.query("UPDATE campaigns SET state='closed' WHERE id=$1",[c.campaignId]);
 assert.equal((await send('/admin/questionnaires/'+c.questionnaireId+'/restore')).status,200);
 const restored=await client.get('/api/admin/questionnaires/'+c.questionnaireId);assert.equal(restored.body.campaign.public_id,c.publicId);assert.equal(restored.body.campaign.state,'closed');assert.equal((await verify(c.publicId)).submitted,true);
 assert.equal((await submit(c.publicId,other.token,{feedback:'恢复不应跳过原来的关闭规则'},ink())).status,409);
 await send('/admin/responses/'+response.id+'/refill',{reason:'恢复后签名重填'});const refill=await verify(c.publicId);assert.ok(refill.refill);
 await client.delete('/api/admin/questionnaires/'+c.questionnaireId).set('X-CSRF-Token',csrf).send({confirmStop:true});
 assert.equal((await submit(c.publicId,refill.token,{feedback:'退回资格也不能绕过删除'},ink(4))).status,410);
 await send('/admin/questionnaires/'+c.questionnaireId+'/restore');assert.equal((await submit(c.publicId,refill.token,{feedback:'恢复后正常重填'},ink(4))).status,200);
});

test('匿名问卷删除和恢复不会重置参与状态或重复计票',async()=>{
 const c=await newCampaign('anonymous'),v=await verify(c.publicId);await submit(c.publicId,v.token,{feedback:'保留的匿名意见'});
 const [original]=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);
 await client.delete('/api/admin/questionnaires/'+c.questionnaireId).set('X-CSRF-Token',csrf).send({confirmStop:true});
 assert.equal((await submit(c.publicId,v.token,{feedback:'不能在删除期间重复提交'})).status,410);
 await send('/admin/questionnaires/'+c.questionnaireId+'/restore');assert.equal((await verify(c.publicId)).submitted,true);
 assert.equal((await submit(c.publicId,v.token,{feedback:'重试不增加票数'})).status,200);
 const rows=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);assert.equal(rows.length,1);assert.equal(rows[0].id,original.id);assert.equal(rows[0].employee_id,null);assert.equal(rows[0].submitted_at,null);
});

test('删除与提交并发时只可能完整接收或拒绝，恢复后仍只有一份有效答卷',async()=>{
 const c=await newCampaign('named'),v=await verify(c.publicId);
 const [removed,submitted]=await Promise.all([client.delete('/api/admin/questionnaires/'+c.questionnaireId).set('X-CSRF-Token',csrf).send({confirmStop:true}),submit(c.publicId,v.token,{feedback:'并发窗口内的一次提交'})]);
 assert.equal(removed.status,200);assert.ok([200,410].includes(submitted.status));
 const rows=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);assert.equal(rows.length,submitted.status===200?1:0);
 assert.equal((await submit(c.publicId,v.token,{feedback:'删除完成后一定拒绝'})).status,410);
 await send('/admin/questionnaires/'+c.questionnaireId+'/restore');const current=await verify(c.publicId);if(!current.submitted)assert.equal((await submit(c.publicId,current.token,{feedback:'恢复后提交'})).status,200);
 assert.equal((await db.query('SELECT id FROM responses WHERE campaign_id=$1 AND valid',[c.campaignId])).length,1);
});

test('模板选择只读取列表，保存模板和从模板建卷不复制名单、答卷或发布状态',async()=>{
 const count=(await db.query('SELECT COUNT(*)::int n FROM questionnaires'))[0].n;
 assert.equal((await request(server.app).get('/api/admin/templates')).status,401);
 const first=await client.get('/api/admin/templates');assert.equal(first.status,200);const builtin=first.body.find((t:any)=>t.id==='declaration');assert.equal(builtin.builtin,true);assert.equal(builtin.questionCount,7);assert.equal(builtin.questions,undefined);
 assert.equal((await db.query('SELECT COUNT(*)::int n FROM questionnaires'))[0].n,count);
 const created=await send('/admin/questionnaires',{template:'declaration'});const q=await client.get('/api/admin/questionnaires/'+created.body.id);assert.equal(q.body.campaign,null);assert.equal(q.body.requiresSignature,true);assert.equal(q.body.questions.length,7);
 const source=await newCampaign('named',true),v=await verify(source.publicId);await submit(source.publicId,v.token,{feedback:'这段员工答卷绝不能进入模板'},ink());
 const saved=await send('/admin/questionnaires/'+source.questionnaireId+'/save-template',{title:'自定义复用模板',description:'可在模板选择器中查找'});assert.equal(saved.status,200);
 assert.equal((await send('/admin/questionnaires/'+source.questionnaireId+'/save-template',{title:'自定义复用模板'})).status,409);
 const templates=await client.get('/api/admin/templates');const custom=templates.body.find((t:any)=>t.id===saved.body.id);assert.equal(custom.builtin,false);assert.equal(custom.questionCount,1);assert.equal(custom.requiresSignature,true);assert.equal(JSON.stringify(custom).includes('这段员工答卷'),false);
 const [record]=await db.query('SELECT * FROM survey_templates WHERE id=$1',[saved.body.id]);assert.equal(record.answers,undefined);assert.equal(record.signature,undefined);assert.ok(record.created_by);
 await client.delete('/api/admin/questionnaires/'+source.questionnaireId).set('X-CSRF-Token',csrf).send({confirmStop:true});
 const based=await send('/admin/questionnaires',{template:saved.body.id});assert.equal(based.status,200);const detail=(await client.get('/api/admin/questionnaires/'+based.body.id)).body;assert.equal(detail.title,'自定义复用模板');assert.equal(detail.campaign,null);assert.equal(detail.version,1);assert.equal(detail.requiresSignature,true);assert.equal(detail.questions[0].id,'feedback');
 assert.equal((await db.query('SELECT id FROM campaigns WHERE questionnaire_id=$1',[based.body.id])).length,0);
 assert.equal((await send('/admin/questionnaires',{template:'nonexistent-template'})).status,404);
 assert.equal((await send('/admin/questionnaires',{template:{id:'bad'}})).status,400);
});

const setIdentityCheck=(campaignId:string,verifyIdentity:boolean)=>client.patch('/api/admin/campaigns/'+campaignId).set('X-CSRF-Token',csrf).send({verifyIdentity});
const register=(publicId:string,person:any={name:'虚构新员工',department:'测试车间'})=>request(server.app).post('/api/public/surveys/'+publicId+'/verify').send(person);

test('姓名工号校验默认开启，可按轮次切换，权限与审计保留',async()=>{
 const c=await newCampaign(),other=await newCampaign();
 assert.equal((await request(server.app).get('/api/public/surveys/'+c.publicId)).body.verifyIdentity,true);
 assert.equal((await register(c.publicId)).status,400);
 assert.equal((await request(server.app).patch('/api/admin/campaigns/'+c.campaignId).send({verifyIdentity:false})).status,401);
 assert.equal((await client.patch('/api/admin/campaigns/'+c.campaignId).send({verifyIdentity:false})).status,403);
 assert.equal((await client.patch('/api/admin/campaigns/'+c.campaignId).set('X-CSRF-Token',csrf).send({verifyIdentity:'false'})).status,400);
 assert.equal((await setIdentityCheck(c.campaignId,false)).status,200);
 assert.equal((await setIdentityCheck(c.campaignId,false)).status,200);
 assert.equal((await request(server.app).get('/api/public/surveys/'+c.publicId)).body.verifyIdentity,false);
 assert.equal((await request(server.app).get('/api/public/surveys/'+other.publicId)).body.verifyIdentity,true);
 assert.equal((await db.query("SELECT id FROM audit_events WHERE object_id=$1 AND action='identity_verification'",[c.campaignId])).length,1);
 assert.equal((await register(c.publicId,{name:'   '})).status,400);
 assert.equal((await register(c.publicId,{name:'新人',employeeNo:123})).status,400);
 await client.patch('/api/admin/campaigns/'+c.campaignId).set('X-CSRF-Token',csrf).send({state:'closed'});
 assert.equal((await setIdentityCheck(c.campaignId,true)).status,200);
 assert.equal((await client.get('/api/admin/campaigns/'+c.campaignId)).body.campaign.state,'closed');
 await setIdentityCheck(c.campaignId,false);assert.equal((await register(c.publicId)).status,409);
 assert.equal((await db.query('SELECT * FROM registrations WHERE campaign_id=$1',[c.campaignId])).length,0);
});

test('免校验新员工无工号可签名提交、去重、导出并退回重填，不改花名册',async()=>{
 const c=await newCampaign('named',true),employeeCount=(await db.query('SELECT COUNT(*)::int n FROM employees'))[0].n;
 await setIdentityCheck(c.campaignId,false);
 const replies=await Promise.all(Array.from({length:4},()=>register(c.publicId)));assert.ok(replies.every(r=>r.status===200));
 const identity=replies[0].body;assert.equal(identity.employee.name,'虚构新员工');assert.equal(identity.employee.employeeNo,'');assert.equal(identity.employee.identityVerified,false);
 assert.equal((await db.query('SELECT * FROM registrations WHERE campaign_id=$1',[c.campaignId])).length,1);
 assert.equal((await submit(c.publicId,identity.token)).status,400);
 const sig=ink();const results=await Promise.all(Array.from({length:5},()=>submit(c.publicId,identity.token,{feedback:'新员工无工号的原始申报'},sig)));assert.ok(results.every(r=>r.status===200));
 const [original]=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);assert.ok(original.registration_id);assert.equal(original.employee_id,null);assert.equal(original.signature,sig);
 assert.equal((await register(c.publicId)).body.submitted,true);
 assert.equal((await db.query('SELECT COUNT(*)::int n FROM employees'))[0].n,employeeCount);
 const detail=(await client.get('/api/admin/campaigns/'+c.campaignId)).body;assert.equal(detail.participants.filter((p:any)=>!p.identity_unverified).length,2);assert.equal(detail.participants.filter((p:any)=>p.identity_unverified&&p.status==='submitted').length,1);
 const list=(await client.get('/api/admin/campaigns/'+c.campaignId+'/responses')).body;assert.equal(list[0].snapshot.name,'虚构新员工');assert.equal(list[0].identity_unverified,true);
 const answer=(await client.get('/api/admin/responses/'+original.id)).body;assert.equal(answer.response.snapshot.employeeNo,'');assert.equal(answer.response.identity_unverified,true);
 const payload=await exportPayload(db,{campaign_id:c.campaignId,format:'xlsx'});assert.equal(payload.responses![0].identity_unverified,true);
 const exported=await runWorker({...payload,format:'xlsx',jobId:'registered-export',outputDir:dir});const workbook=new ExcelJS.Workbook();await workbook.xlsx.readFile(path.join(dir,exported.fileName));assert.equal(workbook.worksheets[0].getCell('G2').text,'自主填写（未校验）');
 const pdf=await runWorker({...payload,format:'pdf',jobId:'registered-pdf',outputDir:dir,fontPath:path.resolve('assets/fonts/NotoSansCJKsc-Regular.otf')});assert.ok((await readFile(path.join(dir,pdf.fileName))).subarray(0,4).equals(Buffer.from('%PDF')));
 const roster=await verify(c.publicId);assert.notEqual(roster.employee.identityVerified,false);await submit(c.publicId,roster.token,{feedback:'原名单员工'},sig);
 const card=(await client.get('/api/admin/questionnaires')).body.find((q:any)=>q.id===c.questionnaireId);assert.equal(card.total,2);assert.equal(card.completed,1);assert.equal(card.registered_count,1);
 await client.patch('/api/admin/campaigns/'+c.campaignId).set('X-CSRF-Token',csrf).send({state:'closed'});
 await send('/admin/responses/'+original.id+'/refill',{reason:'请重写完整姓名签名'});
 const again=(await register(c.publicId)).body;assert.equal(again.refill.reason,'请重写完整姓名签名');assert.equal((await submit(c.publicId,identity.token,{feedback:'旧凭证'},sig)).status,409);
 await setIdentityCheck(c.campaignId,true);assert.equal((await submit(c.publicId,again.token,{feedback:'不能绕过已开启校验'},sig)).status,409);assert.equal((await register(c.publicId)).status,400);
 await setIdentityCheck(c.campaignId,false);assert.equal((await submit(c.publicId,again.token,{feedback:'重新签名后的申报'},ink(3))).status,200);
 const rows=await db.query('SELECT * FROM responses WHERE registration_id=$1',[original.registration_id]);assert.equal(rows.length,2);assert.equal(rows.filter(r=>r.valid).length,1);assert.equal(rows.find(r=>!r.valid).signature,sig);
});

test('免校验匿名问卷的登记与答卷分离，重复请求不多票，不能个人重置',async()=>{
 const c=await newCampaign('anonymous');await setIdentityCheck(c.campaignId,false);const v=(await register(c.publicId)).body;assert.equal(v.employee,undefined);
 const results=await Promise.all(Array.from({length:5},()=>submit(c.publicId,v.token)));assert.ok(results.every(r=>r.status===200));
 const rows=await db.query('SELECT * FROM responses WHERE campaign_id=$1',[c.campaignId]);assert.equal(rows.length,1);assert.equal(rows[0].employee_id,null);assert.equal(rows[0].registration_id,null);assert.equal(rows[0].submitted_at,null);assert.equal(rows[0].signature,null);
 const [ledger]=await db.query('SELECT * FROM registrations WHERE campaign_id=$1',[c.campaignId]);assert.equal(ledger.status,'submitted');assert.equal(ledger.response_id,undefined);assert.equal(ledger.submitted_at,undefined);assert.equal(ledger.answers,undefined);
 const payload=await exportPayload(db,{campaign_id:c.campaignId,format:'xlsx'});assert.equal(payload.responses![0].snapshot,undefined);assert.equal(JSON.stringify(payload.responses).includes('虚构新员工'),false);
 assert.equal((await send('/admin/responses/'+rows[0].id+'/refill',{reason:'匿名不允许'})).status,409);
 assert.equal((await register(c.publicId)).body.submitted,true);
 // Same name in a different department is a separate self-declared participant.
 const other=await register(c.publicId,{name:'虚构新员工',department:'另一个车间'});assert.equal(other.status,200);assert.ok(other.body.token);
 await client.delete('/api/admin/questionnaires/'+c.questionnaireId).set('X-CSRF-Token',csrf).send({confirmStop:true});assert.equal((await submit(c.publicId,other.body.token)).status,410);
 await send('/admin/questionnaires/'+c.questionnaireId+'/restore');assert.equal((await register(c.publicId)).body.submitted,true);
});

test('重新开启校验与免校验提交并发，关闭校验不放宽截止或删除规则',async()=>{
 const c=await newCampaign();await setIdentityCheck(c.campaignId,false);const v=(await register(c.publicId)).body;
 const [toggled,submitted]=await Promise.all([setIdentityCheck(c.campaignId,true),submit(c.publicId,v.token)]);assert.equal(toggled.status,200);assert.ok([200,409].includes(submitted.status));
 assert.equal((await db.query('SELECT id FROM responses WHERE campaign_id=$1',[c.campaignId])).length,submitted.status===200?1:0);
 assert.equal((await submit(c.publicId,v.token)).status,409);
 await setIdentityCheck(c.campaignId,false);await db.query("UPDATE campaigns SET deadline=NOW()-interval '1 minute' WHERE id=$1",[c.campaignId]);assert.equal((await register(c.publicId,{name:'截止后的新人'})).status,409);
 await client.delete('/api/admin/questionnaires/'+c.questionnaireId).set('X-CSRF-Token',csrf).send({confirmStop:true});assert.equal((await setIdentityCheck(c.campaignId,false)).status,410);
});

test('免校验迁移可重复运行，实名与匿名身份约束保持有效',async()=>{
 const [before]=await db.query('SELECT COUNT(*)::int n FROM responses');await migrate(db);const [after]=await db.query('SELECT COUNT(*)::int n FROM responses');assert.equal(after.n,before.n);
 const c=await newCampaign('anonymous');await setIdentityCheck(c.campaignId,false);await register(c.publicId);const [g]=await db.query('SELECT employee_id FROM registrations WHERE campaign_id=$1',[c.campaignId]);
 await assert.rejects(db.query("INSERT INTO responses(id,campaign_id,mode,answers,registration_id) VALUES('illegal-anonymous-link',$1,'anonymous','{}'::jsonb,$2)",[c.campaignId,g.employee_id]));
});
