import express, { type Request, type Response, type NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { randomUUID, randomInt } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { PNG } from 'pngjs';
import { DomainError, validateAnswers, validateDraft, type EmployeeSnapshot, type SurveyDraft } from '../shared/survey.js';
import type { Database, Queryable } from './db.js';
import { passwordHash, randomToken, readParticipant, signParticipant, tokenHash, verifyPassword } from './auth.js';
import { parseRoster, type ImportPreview } from './importer.js';
import { declarationTemplate } from './template.js';
import { startExportQueue } from './exports.js';
import { ensureQuestionnaireAvailable, requireCampaignAvailable } from './lifecycle.js';
import { participationList,responseIdentityJoin } from './participation.js';

export interface AppConfig {rootDir:string;dataDir:string;secret:string;adminUsername:string;adminPassword:string;publicOrigin:string;isProd:boolean;trustProxy:boolean;secureCookies?:boolean;enableQueue?:boolean;fontPath:string;}
const json=(v:unknown)=>JSON.stringify(v);
const snapshot=(e:any):EmployeeSnapshot=>({id:e.id,employeeNo:e.employee_no,name:e.name,department:e.department,position:e.position,joinedAt:e.joined_at});
const questionData=(q:any):SurveyDraft=>({title:q.title,description:q.description,mode:q.mode,questions:q.questions,requiresSignature:q.requires_signature,consentText:q.consent_text});
async function audit(db:Queryable,adminId:string,action:string,objectId:string|null,detail=''){await db.query('INSERT INTO audit_events(id,admin_id,action,object_id,detail) VALUES($1,$2,$3,$4,$5)',[randomUUID(),adminId,action,objectId,detail]);}
function validSignature(raw:unknown):string {
  if(typeof raw!=='string'||!raw.startsWith('data:image/png;base64,')||raw.length>700000)throw new DomainError('请在签名区域手写签名');
  try{const bytes=Buffer.from(raw.slice(22),'base64');if(bytes.length<33||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||bytes.toString('ascii',12,16)!=='IHDR')throw Error();const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);if(width<20||height<20||width>2000||height>1000)throw Error();const png=PNG.sync.read(bytes,{checkCRC:true});let ink=0;for(let i=0;i<png.data.length;i+=4)if(png.data[i+3]>30&&(png.data[i]<220||png.data[i+1]<220||png.data[i+2]<220))ink++;if(ink<25)throw Error();return 'data:image/png;base64,'+bytes.toString('base64');}catch{throw new DomainError('签名为空或图片无效，请重新手写签名');}
}
function ensureOpen(c:any){if(c.state!=='open'||c.deadline&&new Date(c.deadline).getTime()<=Date.now())throw new DomainError('本轮问卷已停止收集',409);}
export async function createApp(db:Database,config:AppConfig){
  await mkdir(path.join(config.dataDir,'exports'),{recursive:true});
  const [existing]=await db.query('SELECT id FROM admins WHERE username=$1',[config.adminUsername]);
  if(!existing)await db.query('INSERT INTO admins(id,username,password_hash) VALUES($1,$2,$3)',[randomUUID(),config.adminUsername,passwordHash(config.adminPassword)]);
  const [template]=await db.query('SELECT id FROM questionnaires LIMIT 1');
  if(!template)await insertDraft(declarationTemplate);
  async function insertDraft(draft:SurveyDraft,source?:any,writer:Queryable=db){const id=randomUUID();await writer.query('INSERT INTO questionnaires(id,title,description,mode,questions,requires_signature,consent_text,source_id,version) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)',[id,draft.title,draft.description,draft.mode,json(draft.questions),draft.requiresSignature,draft.consentText,source?.id??null,source?(source.version+1):1]);return id;}
  const app=express();app.disable('x-powered-by');if(config.trustProxy)app.set('trust proxy',1);
  app.use(helmet({contentSecurityPolicy:config.isProd?{directives:{defaultSrc:["'self'"],scriptSrc:["'self'"],styleSrc:["'self'","'unsafe-inline'"],imgSrc:["'self'",'data:','blob:'],fontSrc:["'self'"],connectSrc:["'self'"],frameAncestors:["'self'"],upgradeInsecureRequests:null}}:false}));
  app.use(cookieParser());app.use(express.json({limit:'3mb'}));
  app.use('/api',(_req,res,next)=>{res.setHeader('Cache-Control','no-store');next();});
  const rate=new Map<string,{count:number;expires:number}>();
  function limited(key:string,max:number,window=60000){const now=Date.now();if(rate.size>20000)for(const [k,v]of rate)if(v.expires<now)rate.delete(k);let entry=rate.get(key);if(!entry||entry.expires<now){entry={count:0,expires:now+window};rate.set(key,entry);}if(++entry.count>max)throw new DomainError('操作过于频繁，请稍后再试',429);}
  const previews=new Map<string,{adminId:string;data:ImportPreview;expires:number}>();
  const asyncRoute=(fn:(req:Request,res:Response)=>Promise<any>)=>(req:Request,res:Response,next:NextFunction)=>Promise.resolve(fn(req,res)).catch(next);
  const auth=(req:Request,res:Response,next:NextFunction)=>{Promise.resolve((async()=>{
    const token=req.cookies['survey_session'];if(typeof token!=='string')throw new DomainError('请先登录管理后台',401);
    const [s]=await db.query('SELECT s.*,a.username FROM sessions s JOIN admins a ON a.id=s.admin_id WHERE s.token_hash=$1 AND s.expires_at>NOW() AND a.active=TRUE',[tokenHash(token)]);if(!s)throw new DomainError('登录已失效，请重新登录',401);
    if(!['GET','HEAD','OPTIONS'].includes(req.method)){if(req.get('X-CSRF-Token')!==s.csrf)throw new DomainError('请求校验失效，请刷新页面',403);const origin=req.get('origin');if(origin&&!config.publicOrigin.split(',').includes(origin))throw new DomainError('请求来源不被允许',403);}
    res.locals.admin=s;
  })()).then(()=>next()).catch(next);};
  const queue=config.enableQueue===false?undefined:startExportQueue(db,path.join(config.dataDir,'exports'),config.fontPath);
  app.get('/api/health',asyncRoute(async(_req,res)=>{await db.query('SELECT 1');res.json({status:'ok'});}));
  app.post('/api/admin/login',asyncRoute(async(req,res)=>{
    limited('login:'+(req.ip??''),20,600000);
    const {username,password}=req.body??{};if(typeof username!=='string'||typeof password!=='string'||password.length>200)throw new DomainError('请输入账号和密码');
    const [user]=await db.query('SELECT * FROM admins WHERE username=$1 AND active=TRUE',[username.trim()]);if(!user||!verifyPassword(password,user.password_hash))throw new DomainError('账号或密码不正确',401);
    const token=randomToken(),csrf=randomToken();await db.query('INSERT INTO sessions(token_hash,admin_id,csrf,expires_at) VALUES($1,$2,$3,$4)',[tokenHash(token),user.id,csrf,new Date(Date.now()+12*3600000).toISOString()]);
    res.cookie('survey_session',token,{httpOnly:true,sameSite:'strict',secure:config.secureCookies??config.isProd,maxAge:12*3600000,path:'/'});res.json({username:user.username,csrf});
  }));
  app.use('/api/admin',auth);
  app.get('/api/admin/me',(_req,res)=>res.json({username:res.locals.admin.username,csrf:res.locals.admin.csrf}));
  app.get('/api/admin/accounts',asyncRoute(async(_req,res)=>res.json(await db.query('SELECT id,username,active FROM admins ORDER BY username'))));
  app.post('/api/admin/accounts',asyncRoute(async(req,res)=>{const {username,password}=req.body??{};if(typeof username!=='string'||!/^[\p{L}\p{N}_@.-]{3,50}$/u.test(username)||typeof password!=='string'||password.length<12||password.length>100)throw new DomainError('账号需3至50个字母、数字或常用符号，密码需12至100个字符');const [existing]=await db.query('SELECT id FROM admins WHERE username=$1',[username]);if(existing)throw new DomainError('该管理员账号已存在');const id=randomUUID();await db.query('INSERT INTO admins(id,username,password_hash) VALUES($1,$2,$3)',[id,username,passwordHash(password)]);await audit(db,res.locals.admin.admin_id,'create_admin',id);res.json({ok:true});}));
  app.patch('/api/admin/accounts/:id',asyncRoute(async(req,res)=>{if(typeof req.body?.active!=='boolean')throw new DomainError('账号状态无效');if(req.params.id===res.locals.admin.admin_id)throw new DomainError('不能停用当前登录的管理员');await db.transaction(async tx=>{const rows=await tx.query('UPDATE admins SET active=$1 WHERE id=$2 RETURNING id',[req.body.active,req.params.id]);if(!rows.length)throw new DomainError('管理员不存在',404);if(!req.body.active)await tx.query('DELETE FROM sessions WHERE admin_id=$1',[req.params.id]);await audit(tx,res.locals.admin.admin_id,'admin_state',String(req.params.id),req.body.active?'enabled':'disabled');});res.json({ok:true});}));
  app.post('/api/admin/logout',asyncRoute(async(req,res)=>{await db.query('DELETE FROM sessions WHERE token_hash=$1',[res.locals.admin.token_hash]);res.clearCookie('survey_session',{path:'/'});res.json({ok:true});}));
  app.post('/api/admin/password',asyncRoute(async(req,res)=>{const {currentPassword,newPassword}=req.body??{};if(typeof newPassword!=='string'||newPassword.length<12||newPassword.length>100)throw new DomainError('新密码需要12至100个字符');const [u]=await db.query('SELECT * FROM admins WHERE id=$1',[res.locals.admin.admin_id]);if(typeof currentPassword!=='string'||!verifyPassword(currentPassword,u.password_hash))throw new DomainError('原密码不正确');await db.transaction(async tx=>{await tx.query('UPDATE admins SET password_hash=$1 WHERE id=$2',[passwordHash(newPassword),u.id]);await tx.query('DELETE FROM sessions WHERE admin_id=$1',[u.id]);});res.clearCookie('survey_session',{path:'/'});res.json({ok:true});}));
  app.get('/api/admin/overview',asyncRoute(async(_req,res)=>{
    const [counts]=await db.query(`SELECT (SELECT COUNT(*)::int FROM employees) employees,(SELECT COUNT(*)::int FROM questionnaires WHERE deleted_at IS NULL) surveys,(SELECT COUNT(*)::int FROM campaigns c JOIN questionnaires q ON q.id=c.questionnaire_id WHERE q.deleted_at IS NULL AND c.state='open' AND (c.deadline IS NULL OR c.deadline>NOW())) collecting,(SELECT COUNT(*)::int FROM responses r JOIN campaigns c ON c.id=r.campaign_id JOIN questionnaires q ON q.id=c.questionnaire_id WHERE r.valid AND q.deleted_at IS NULL) responses`);
    res.json(counts);
  }));
  app.get('/api/admin/employees',asyncRoute(async(req,res)=>{
    const q=String(req.query.q??'').trim(),department=String(req.query.department??'');let rows=await db.query('SELECT id,employee_no,name,department,position,joined_at FROM employees ORDER BY department,employee_no');
    const departments=[...new Set(rows.map(e=>e.department))];if(q)rows=rows.filter(e=>e.name.includes(q)||e.employee_no.includes(q));if(department)rows=rows.filter(e=>e.department===department);res.json({employees:rows,departments});
  }));
  app.post('/api/admin/import/preview',express.raw({type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',limit:'15mb'}),asyncRoute(async(req,res)=>{
    if(!Buffer.isBuffer(req.body))throw new DomainError('请上传.xlsx文件');
    for(const [id,v]of previews)if(v.expires<Date.now())previews.delete(id);
    const parsed=await parseRoster(req.body),token=randomToken();previews.set(token,{adminId:res.locals.admin.admin_id,data:parsed,expires:Date.now()+15*60000});res.json({token,count:parsed.employees.length,departments:parsed.departments,headerRow:parsed.headerRow,sheetName:parsed.sheetName,issues:parsed.issues,preview:parsed.employees.slice(0,5)});
  }));
  app.post('/api/admin/import/commit',asyncRoute(async(req,res)=>{
    const cached=previews.get(req.body?.token);if(!cached||cached.adminId!==res.locals.admin.admin_id||cached.expires<Date.now())throw new DomainError('导入预览已失效，请重新上传');if(cached.data.issues.length)throw new DomainError('请先修复花名册中的缺失和重复记录');
    const rows=cached.data.employees.map(e=>({...e,id:randomUUID()}));
    await db.transaction(async tx=>{await tx.query(`INSERT INTO employees(id,employee_no,name,department,position,joined_at) SELECT x.id,x."employeeNo",x.name,x.department,x.position,x."joinedAt" FROM jsonb_to_recordset($1::jsonb) AS x(id text,"employeeNo" text,name text,department text,position text,"joinedAt" text) ON CONFLICT(employee_no) DO UPDATE SET name=EXCLUDED.name,department=EXCLUDED.department,position=EXCLUDED.position,joined_at=EXCLUDED.joined_at,updated_at=NOW()`,[json(rows)]);await audit(tx,res.locals.admin.admin_id,'import_employees',null,`${rows.length}名员工`);});previews.delete(req.body.token);res.json({count:rows.length});
  }));
  app.get('/api/admin/templates',asyncRoute(async(_req,res)=>{
    const custom=await db.query("SELECT id,title,description,mode,requires_signature,created_at,jsonb_array_length(questions) question_count,(SELECT COUNT(*)::int FROM jsonb_array_elements(questions) item WHERE item->>'type'='repeater') repeater_count FROM survey_templates ORDER BY created_at DESC");
    res.json([{id:'declaration',title:declarationTemplate.title,description:declarationTemplate.description,mode:declarationTemplate.mode,requiresSignature:declarationTemplate.requiresSignature,questionCount:declarationTemplate.questions.length,repeaterCount:declarationTemplate.questions.filter(q=>q.type==='repeater').length,builtin:true},...custom.map(t=>({id:t.id,title:t.title,description:t.description,mode:t.mode,requiresSignature:t.requires_signature,questionCount:t.question_count,repeaterCount:t.repeater_count,builtin:false,createdAt:t.created_at}))]);
  }));
  app.get('/api/admin/questionnaires',asyncRoute(async(req,res)=>{
    const includeDeleted=req.query.includeDeleted==='1';
    res.json(await db.query(`SELECT q.id,q.title,q.description,q.mode,q.requires_signature,q.version,q.created_at,q.updated_at,q.deleted_at,c.id campaign_id,c.public_id,c.state,c.deadline,c.verify_identity,(SELECT COUNT(*)::int FROM registrations g WHERE g.campaign_id=c.id AND g.status='submitted') registered_count,(SELECT COUNT(*)::int FROM participants p WHERE p.campaign_id=c.id) total,(SELECT COUNT(*)::int FROM participants p WHERE p.campaign_id=c.id AND p.status='submitted') completed,(SELECT COUNT(*)::int FROM responses r WHERE r.campaign_id=c.id) response_count FROM questionnaires q LEFT JOIN campaigns c ON c.questionnaire_id=q.id WHERE ($1::boolean OR q.deleted_at IS NULL) ORDER BY q.created_at DESC`,[includeDeleted]));
  }));
  app.post('/api/admin/questionnaires',asyncRoute(async(req,res)=>{
    let source=req.body;
    if(req.body?.template){
      if(typeof req.body.template!=='string')throw new DomainError('模板编号无效');
      if(req.body.template==='declaration')source=structuredClone(declarationTemplate);
      else{const [template]=await db.query('SELECT * FROM survey_templates WHERE id=$1',[req.body.template]);if(!template)throw new DomainError('模板不存在，请重新选择',404);source=questionData(template);}
    }
    const draft=validateDraft(source);res.json({id:await insertDraft(draft)});
  }));
  app.get('/api/admin/questionnaires/:id',asyncRoute(async(req,res)=>{
    const [q]=await db.query('SELECT * FROM questionnaires WHERE id=$1',[req.params.id]);ensureQuestionnaireAvailable(q);
    const [campaign]=await db.query('SELECT * FROM campaigns WHERE questionnaire_id=$1',[q.id]);res.json({id:q.id,...questionData(q),version:q.version,campaign:campaign??null});
  }));
  app.delete('/api/admin/questionnaires/:id',asyncRoute(async(req,res)=>{
    await db.transaction(async tx=>{
      const [q]=await tx.query('SELECT * FROM questionnaires WHERE id=$1 FOR UPDATE',[req.params.id]);if(!q)throw new DomainError('问卷不存在',404);if(q.deleted_at)return;
      const [campaign]=await tx.query('SELECT id FROM campaigns WHERE questionnaire_id=$1 FOR UPDATE',[q.id]);
      if(campaign&&req.body?.confirmStop!==true)throw new DomainError('请确认暂停已发布问卷并移入回收站',400);
      await tx.query('UPDATE questionnaires SET deleted_at=NOW(),deleted_by=$1 WHERE id=$2',[res.locals.admin.admin_id,q.id]);
      if(campaign)await tx.query("UPDATE export_jobs SET status='failed',error='问卷已移入回收站，恢复后可重试' WHERE campaign_id=$1 AND status='pending'",[campaign.id]);
      await audit(tx,res.locals.admin.admin_id,'delete_questionnaire',q.id,campaign?'已发布问卷移入回收站':'草稿移入回收站');
    });res.json({ok:true});
  }));
  app.post('/api/admin/questionnaires/:id/restore',asyncRoute(async(req,res)=>{
    await db.transaction(async tx=>{
      const [q]=await tx.query('SELECT id,deleted_at FROM questionnaires WHERE id=$1 FOR UPDATE',[req.params.id]);if(!q)throw new DomainError('问卷不存在',404);if(!q.deleted_at)return;
      await tx.query('UPDATE questionnaires SET deleted_at=NULL,deleted_by=NULL WHERE id=$1',[q.id]);await audit(tx,res.locals.admin.admin_id,'restore_questionnaire',q.id);
    });res.json({ok:true});
  }));
  app.put('/api/admin/questionnaires/:id',asyncRoute(async(req,res)=>{
    const draft=validateDraft(req.body);
    await db.transaction(async tx=>{const [q]=await tx.query('SELECT * FROM questionnaires WHERE id=$1 FOR UPDATE',[req.params.id]);ensureQuestionnaireAvailable(q);const [c]=await tx.query('SELECT id FROM campaigns WHERE questionnaire_id=$1',[q.id]);if(c)throw new DomainError('已发布问卷不能修改题目，请复制为新一轮',409);await tx.query('UPDATE questionnaires SET title=$1,description=$2,mode=$3,questions=$4::jsonb,requires_signature=$5,consent_text=$6,updated_at=NOW() WHERE id=$7',[draft.title,draft.description,draft.mode,json(draft.questions),draft.requiresSignature,draft.consentText,q.id]);});res.json({ok:true});
  }));
  app.post('/api/admin/questionnaires/:id/copy',asyncRoute(async(req,res)=>{
    const id=await db.transaction(async tx=>{const [q]=await tx.query('SELECT * FROM questionnaires WHERE id=$1 FOR SHARE',[req.params.id]);ensureQuestionnaireAvailable(q);const draft=questionData(q);draft.title=q.title.replace(/（新一轮）$/,'')+'（新一轮）';return insertDraft(draft,q,tx);});res.json({id});
  }));
  app.post('/api/admin/questionnaires/:id/save-template',asyncRoute(async(req,res)=>{
    const id=randomUUID();
    await db.transaction(async tx=>{
      const [q]=await tx.query('SELECT * FROM questionnaires WHERE id=$1 FOR SHARE',[req.params.id]);ensureQuestionnaireAvailable(q);
      const draft=validateDraft({...questionData(q),title:req.body?.title??q.title,description:req.body?.description??q.description});
      const inserted=await tx.query('INSERT INTO survey_templates(id,title,description,mode,questions,requires_signature,consent_text,source_id,created_by) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9) ON CONFLICT(title) DO NOTHING RETURNING id',[id,draft.title,draft.description,draft.mode,json(draft.questions),draft.requiresSignature,draft.consentText,q.id,res.locals.admin.admin_id]);
      if(!inserted.length)throw new DomainError('同名模板已存在，请修改模板名称',409);
      await audit(tx,res.locals.admin.admin_id,'save_template',id);
    });res.json({id});
  }));
  app.post('/api/admin/questionnaires/:id/publish',asyncRoute(async(req,res)=>{
    const deadline=req.body?.deadline?new Date(req.body.deadline):null;if(deadline&&(Number.isNaN(deadline.getTime())||deadline.getTime()<=Date.now()))throw new DomainError('截止时间必须晚于当前时间');
    if(req.body?.verifyIdentity!==undefined&&typeof req.body.verifyIdentity!=='boolean')throw new DomainError('校验开关设置无效');
    const campaignId=randomUUID(),publicId=randomToken().slice(0,22);
    await db.transaction(async tx=>{
      const [q]=await tx.query('SELECT * FROM questionnaires WHERE id=$1 FOR UPDATE',[req.params.id]);ensureQuestionnaireAvailable(q);validateDraft(questionData(q));
      const [exists]=await tx.query('SELECT id FROM campaigns WHERE questionnaire_id=$1',[q.id]);if(exists)throw new DomainError('问卷已经发布，请复制后发起新一轮',409);
      let employees=await tx.query('SELECT * FROM employees ORDER BY employee_no');const audience=req.body?.audience??'all';
      if(audience==='departments'){if(!Array.isArray(req.body.departments))throw new DomainError('请选择部门');employees=employees.filter(e=>req.body.departments.includes(e.department));}
      else if(audience==='employees'){if(!Array.isArray(req.body.employeeIds))throw new DomainError('请选择员工');employees=employees.filter(e=>req.body.employeeIds.includes(e.id));}
      else if(audience!=='all')throw new DomainError('填写范围无效');
      if(!employees.length)throw new DomainError('应填名单为空，请先导入或选择员工');if(q.mode==='anonymous'&&employees.length<2)throw new DomainError('匿名问卷至少面向两名员工，单人补报请用实名');
      await tx.query('INSERT INTO campaigns(id,public_id,questionnaire_id,title,description,mode,questions,consent_text,requires_signature,version,deadline,verify_identity) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12)',[campaignId,publicId,q.id,q.title,q.description,q.mode,json(q.questions),q.consent_text,q.requires_signature,q.version,deadline?.toISOString()??null,req.body?.verifyIdentity??true]);
      const ps=employees.map(e=>({employeeId:e.id,snapshot:snapshot(e)}));
      await tx.query(`INSERT INTO participants(campaign_id,employee_id,snapshot) SELECT $1,x."employeeId",x.snapshot FROM jsonb_to_recordset($2::jsonb) AS x("employeeId" text,snapshot jsonb)`,[campaignId,json(ps)]);await audit(tx,res.locals.admin.admin_id,'publish',campaignId,`${employees.length}人`);
    });res.json({campaignId,publicId});
  }));
  app.get('/api/admin/campaigns/:id',asyncRoute(async(req,res)=>{await requireCampaignAvailable(db,req.params.id);const [c]=await db.query('SELECT * FROM campaigns WHERE id=$1',[req.params.id]);res.json({campaign:c,participants:await participationList(db,c.id)});}));
  app.patch('/api/admin/campaigns/:id',asyncRoute(async(req,res)=>{
    const {state,verifyIdentity}=req.body??{};
    if(state===undefined&&verifyIdentity===undefined||state!==undefined&&!['open','closed'].includes(state)||verifyIdentity!==undefined&&typeof verifyIdentity!=='boolean')throw new DomainError('收集状态或校验开关设置无效');
    await db.transaction(async tx=>{
      await requireCampaignAvailable(tx,req.params.id,true);
      const [c]=await tx.query('SELECT * FROM campaigns WHERE id=$1 FOR UPDATE',[req.params.id]);
      if(state!==undefined&&state!==c.state){await tx.query('UPDATE campaigns SET state=$1 WHERE id=$2',[state,c.id]);await audit(tx,res.locals.admin.admin_id,'collection_state',c.id,state);}
      if(verifyIdentity!==undefined&&verifyIdentity!==c.verify_identity){await tx.query('UPDATE campaigns SET verify_identity=$1 WHERE id=$2',[verifyIdentity,c.id]);await audit(tx,res.locals.admin.admin_id,'identity_verification',c.id,verifyIdentity?'enabled':'disabled');}
    });res.json({ok:true});
  }));
  app.get('/api/admin/campaigns/:id/responses',asyncRoute(async(req,res)=>{await requireCampaignAvailable(db,req.params.id);const [c]=await db.query('SELECT mode FROM campaigns WHERE id=$1',[req.params.id]);if(!c)throw new DomainError('问卷不存在',404);if(c.mode==='anonymous'){const rows=await db.query('SELECT id,answers,submitted_day,valid FROM responses WHERE campaign_id=$1 AND valid=TRUE ORDER BY random()',[req.params.id]);res.json(rows);}else res.json(await db.query(`SELECT r.id,r.answers,r.submitted_at,r.valid,r.void_reason,r.returned_for_refill,COALESCE(p.snapshot,g.snapshot) snapshot,(r.registration_id IS NOT NULL) identity_unverified,(SELECT COUNT(*)::int FROM corrections c WHERE c.response_id=r.id) corrections_count FROM responses r ${responseIdentityJoin} WHERE r.campaign_id=$1 ORDER BY r.submitted_at DESC`,[req.params.id]));}));
  app.get('/api/admin/responses/:id',asyncRoute(async(req,res)=>{const [r]=await db.query('SELECT * FROM responses WHERE id=$1',[req.params.id]);if(!r)throw new DomainError('答卷不存在',404);await requireCampaignAvailable(db,r.campaign_id);const [c]=await db.query('SELECT * FROM campaigns WHERE id=$1',[r.campaign_id]);if(c.mode==='anonymous'){res.json({response:{id:r.id,answers:r.answers,valid:r.valid},campaign:c,corrections:[]});return;}const [p]=await db.query('SELECT snapshot FROM '+(r.registration_id?'registrations':'participants')+' WHERE campaign_id=$1 AND employee_id=$2',[r.campaign_id,r.registration_id??r.employee_id]);const corrections=await db.query('SELECT c.*,a.username FROM corrections c JOIN admins a ON a.id=c.admin_id WHERE c.response_id=$1 ORDER BY c.created_at',[r.id]);res.json({response:{...r,snapshot:p.snapshot,identity_unverified:!!r.registration_id},campaign:c,corrections});}));
  app.post('/api/admin/responses/:id/corrections',asyncRoute(async(req,res)=>{const {content,reason}=req.body??{};if(typeof content!=='string'||!content.trim()||content.length>10000||typeof reason!=='string'||!reason.trim()||reason.length>2000)throw new DomainError('请填写更正内容与原因');const [r]=await db.query('SELECT mode,valid,campaign_id FROM responses WHERE id=$1',[req.params.id]);if(!r)throw new DomainError('答卷不存在',404);await requireCampaignAvailable(db,r.campaign_id);if(r.mode!=='named'||!r.valid)throw new DomainError('匿名或已作废答卷不能添加个人更正',409);await db.query('INSERT INTO corrections(id,response_id,content,reason,admin_id) VALUES($1,$2,$3,$4,$5)',[randomUUID(),req.params.id,content.trim(),reason.trim(),res.locals.admin.admin_id]);res.json({ok:true});}));
  async function invalidateForRefill(req:Request,res:Response,refill:boolean){
    const reason=req.body?.reason;
    if(typeof reason!=='string'||!reason.trim()||reason.length>2000)throw new DomainError(refill?'请填写退回重填原因':'请填写作废原因');
    await db.transaction(async tx=>{
      const [target]=await tx.query('SELECT campaign_id,employee_id,registration_id,mode FROM responses WHERE id=$1',[req.params.id]);
      if(!target)throw new DomainError('答卷不存在',404);
      if(target.mode!=='named')throw new DomainError('匿名问卷不提供按个人退回重填或重置',409);
      await requireCampaignAvailable(tx,target.campaign_id,true);
      // Use the same lock order as submission: campaign, participant, response.
      await tx.query('SELECT id FROM campaigns WHERE id=$1 FOR SHARE',[target.campaign_id]);
      const table=target.registration_id?'registrations':'participants';
      const [participant]=await tx.query('SELECT status FROM '+table+' WHERE campaign_id=$1 AND employee_id=$2 FOR UPDATE',[target.campaign_id,target.registration_id??target.employee_id]);
      if(!participant)throw new DomainError('本轮应填名单中没有此员工，无法退回',409);
      const [r]=await tx.query('SELECT * FROM responses WHERE id=$1 FOR UPDATE',[req.params.id]);
      if(!r.valid)throw new DomainError('该答卷已被退回或作废，请刷新答卷记录',409);
      await tx.query('UPDATE responses SET valid=FALSE,returned_for_refill=$1,void_reason=$2,void_admin=$3,void_at=NOW() WHERE id=$4',[refill,reason.trim(),res.locals.admin.admin_id,r.id]);
      await tx.query("UPDATE "+table+" SET status='pending',fill_version=fill_version+1,refill_required=$1,refill_reason=$2 WHERE campaign_id=$3 AND employee_id=$4",[refill,refill?reason.trim():null,r.campaign_id,r.registration_id??r.employee_id]);
      await audit(tx,res.locals.admin.admin_id,refill?'return_for_refill':'void_response',r.id,reason.trim());
    });
    res.json({ok:true});
  }
  app.post('/api/admin/responses/:id/refill',asyncRoute((req,res)=>invalidateForRefill(req,res,true)));
  app.post('/api/admin/responses/:id/void',asyncRoute((req,res)=>invalidateForRefill(req,res,false)));
  app.get('/api/admin/exports',asyncRoute(async(_req,res)=>res.json(await db.query('SELECT j.id,j.campaign_id,j.format,j.participant_status,j.status,j.progress,j.total,j.error,j.created_at,j.completed_at,c.title FROM export_jobs j JOIN campaigns c ON c.id=j.campaign_id ORDER BY j.created_at DESC LIMIT 100'))));
  app.post('/api/admin/campaigns/:id/exports',asyncRoute(async(req,res)=>{await requireCampaignAvailable(db,req.params.id);const {format,responseId,participantStatus='all'}=req.body??{};if(!['all','pending','submitted','refill'].includes(participantStatus))throw new DomainError('名单筛选状态无效');if(!['xlsx','pdf_zip','pdf','participants'].includes(format))throw new DomainError('导出格式无效');const [c]=await db.query('SELECT mode FROM campaigns WHERE id=$1',[req.params.id]);if(!c)throw new DomainError('问卷不存在',404);if(c.mode==='anonymous'&&['pdf','pdf_zip'].includes(format))throw new DomainError('匿名问卷不生成按个人归档的PDF');if(format==='pdf'){const [r]=await db.query('SELECT id FROM responses WHERE id=$1 AND campaign_id=$2 AND valid=TRUE',[responseId,req.params.id]);if(!r)throw new DomainError('没有可导出的有效实名答卷');}const id=randomUUID();await db.query('INSERT INTO export_jobs(id,campaign_id,admin_id,format,response_id,participant_status) VALUES($1,$2,$3,$4,$5,$6)',[id,req.params.id,res.locals.admin.admin_id,format,format==='pdf'?responseId:null,format==='participants'?participantStatus:'all']);res.json({id});}));
  app.post('/api/admin/exports/:id/retry',asyncRoute(async(req,res)=>{const [job]=await db.query('SELECT campaign_id FROM export_jobs WHERE id=$1',[req.params.id]);if(!job)throw new DomainError('导出任务不存在',404);await requireCampaignAvailable(db,job.campaign_id);const rows=await db.query("UPDATE export_jobs SET status='pending',progress=0,error=NULL WHERE id=$1 AND status='failed' RETURNING id",[req.params.id]);if(!rows.length)throw new DomainError('只有失败的导出任务可以重试');res.json({ok:true});}));
  app.get('/api/admin/exports/:id/download',asyncRoute(async(req,res)=>{const [j]=await db.query('SELECT * FROM export_jobs WHERE id=$1',[req.params.id]);if(!j||j.status!=='completed'||!j.file_name)throw new DomainError('文件尚未生成',404);const file=path.join(config.dataDir,'exports',path.basename(j.file_name));try{await stat(file);}catch{throw new DomainError('文件不可用，请重新发起导出',404);}res.download(file,`问卷导出_${j.id.slice(0,8)}.${path.extname(j.file_name).slice(1)}`);}));

  app.get('/api/public/surveys/:publicId',asyncRoute(async(req,res)=>{const [c]=await db.query('SELECT * FROM campaigns WHERE public_id=$1',[req.params.publicId]);if(!c)throw new DomainError('问卷不存在或链接无效',404);await requireCampaignAvailable(db,c.id);res.json({title:c.title,description:c.description,mode:c.mode,questions:c.questions,requiresSignature:c.requires_signature,consentText:c.consent_text,state:c.state,deadline:c.deadline,verifyIdentity:c.verify_identity,publicId:c.public_id});}));
  app.post('/api/public/surveys/:publicId/verify',asyncRoute(async(req,res)=>{
    const {name,employeeNo='',department=''}=req.body??{};
    if(typeof name!=='string'||!name.trim()||name.length>100||typeof employeeNo!=='string'||employeeNo.length>80||typeof department!=='string'||department.length>200)throw new DomainError('请填写有效的姓名、工号和部门信息');
    limited('verify:'+tokenHash(String(req.params.publicId)+json([name.trim(),employeeNo.trim(),department.trim()])),15,600000);
    const result=await db.transaction(async tx=>{
      const [target]=await tx.query('SELECT id FROM campaigns WHERE public_id=$1',[req.params.publicId]);if(!target)throw new DomainError('问卷不存在',404);
      await requireCampaignAvailable(tx,target.id,true);
      const [c]=await tx.query('SELECT * FROM campaigns WHERE id=$1 FOR SHARE',[target.id]);
      let [p]=await tx.query("SELECT * FROM participants WHERE campaign_id=$1 AND snapshot->>'employeeNo'=$2 AND snapshot->>'name'=$3",[c.id,employeeNo.trim(),name.trim()]);
      let source:'roster'|'registration'='roster';
      if(!p){
        if(c.verify_identity)throw new DomainError('姓名、工号与本轮应填名单不匹配，请核对或联系管理员');
        source='registration';
        const key=tokenHash(json([name.trim(),employeeNo.trim(),department.trim()]));
        [p]=await tx.query('SELECT * FROM registrations WHERE campaign_id=$1 AND entry_key=$2',[c.id,key]);
        if(!p){
          ensureOpen(c);
          const id=randomUUID(),person={id,name:name.trim(),employeeNo:employeeNo.trim(),department:department.trim(),position:'',joinedAt:'',identityVerified:false};
          await tx.query('INSERT INTO registrations(campaign_id,employee_id,entry_key,snapshot) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(campaign_id,entry_key) DO NOTHING',[c.id,id,key,json(person)]);
          [p]=await tx.query('SELECT * FROM registrations WHERE campaign_id=$1 AND entry_key=$2',[c.id,key]);
        }
      }
      if(p.status==='submitted')return {submitted:true};
      if(!(c.mode==='named'&&p.refill_required))ensureOpen(c);
      return {submitted:false,token:signParticipant({campaignId:c.id,employeeId:p.employee_id,fillVersion:p.fill_version,source},config.secret),...(c.mode==='named'?{employee:p.snapshot,...(p.refill_required?{refill:{reason:p.refill_reason}}:{})}:{})};
    });res.json(result);
  }));
  app.post('/api/public/surveys/:publicId/submit',asyncRoute(async(req,res)=>{
    const identity=readParticipant(String(req.body?.token??''),config.secret);const [c]=await db.query('SELECT * FROM campaigns WHERE public_id=$1',[req.params.publicId]);if(!c||c.id!==identity.campaignId)throw new DomainError('填写凭证与本轮问卷不匹配',401);
    const answers=validateAnswers(c.questions,req.body?.answers);let signature:string|null=null;
    if(c.requires_signature){if(req.body.consentConfirmed!==true)throw new DomainError('请勾选确认本人承诺');signature=validSignature(req.body.signature);}
    const id=randomUUID();let duplicate=false;
    await db.transaction(async tx=>{
      await requireCampaignAvailable(tx,c.id,true);
      const [currentCampaign]=await tx.query('SELECT state,deadline,verify_identity FROM campaigns WHERE id=$1 FOR SHARE',[c.id]);
      if(identity.source==='registration'&&currentCampaign.verify_identity)throw new DomainError('管理员已开启姓名工号校验，请联系管理员补充名单或重新开放免校验填写',409);
      const table=identity.source==='registration'?'registrations':'participants';
      const [p]=await tx.query('SELECT * FROM '+table+' WHERE campaign_id=$1 AND employee_id=$2 FOR UPDATE',[c.id,identity.employeeId]);if(!p)throw new DomainError('本轮名单中没有此员工',403);if(identity.fillVersion!==p.fill_version)throw new DomainError('填写资格已更新，请重新扫码并核对填写信息后填写',409);if(p.status==='submitted'){duplicate=true;return;}
      if(!(c.mode==='named'&&p.refill_required))ensureOpen(currentCampaign);
      await tx.query('INSERT INTO responses(id,campaign_id,mode,employee_id,answers,signature,submitted_at,registration_id) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8)',[id,c.id,c.mode,c.mode==='named'&&identity.source==='roster'?identity.employeeId:null,json(answers),signature,c.mode==='named'?new Date().toISOString():null,c.mode==='named'&&identity.source==='registration'?identity.employeeId:null]);
      await tx.query("UPDATE "+table+" SET status='submitted',refill_required=FALSE,refill_reason=NULL WHERE campaign_id=$1 AND employee_id=$2",[c.id,identity.employeeId]);
    });
    // No anonymous response id or timestamp is returned or persisted with the participant identity.
    res.json({ok:true,alreadySubmitted:duplicate});
  }));
  app.use(express.static(path.join(config.rootDir,'dist/client'),{index:false}));
  app.use((req,res,next)=>{if(req.method==='GET'&&!req.path.startsWith('/api/'))res.sendFile(path.join(config.rootDir,'dist/client/index.html'),err=>err&&next());else next();});
  app.use((_req,res)=>res.status(404).json({error:'未找到对应页面或接口'}));
  app.use((err:any,_req:Request,res:Response,_next:NextFunction)=>{if(err instanceof DomainError){res.status(err.status).json({error:err.message});return;}if(err?.type==='entity.too.large'){res.status(413).json({error:'内容或文件过大，请减少明细或联系管理员'});return;}console.error('request_failure',typeof err?.code==='string'?err.code:'INTERNAL');res.status(500).json({error:'服务暂时无法完成操作，请稍后重试'});});
  return {app,initialAdminCreated:!existing,close:async()=>{await queue?.stop();await db.close();},queue};
}
