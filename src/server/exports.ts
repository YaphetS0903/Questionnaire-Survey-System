import { Worker } from 'node:worker_threads';
import path from 'node:path';
import type { Database } from './db.js';
import { DomainError } from '../shared/survey.js';
import { requireCampaignAvailable } from './lifecycle.js';
import { participationList,responseIdentityJoin } from './participation.js';
export async function exportPayload(db:Database,job:any){
 await requireCampaignAvailable(db,job.campaign_id);
 const [campaign]=await db.query('SELECT * FROM campaigns WHERE id=$1',[job.campaign_id]);if(!campaign)throw new DomainError('问卷不存在',404);
 if(job.format==='participants'){const participants=await participationList(db,campaign.id);return {campaign,participants:participants.filter(p=>!job.participant_status||job.participant_status==='all'||p.status===job.participant_status||job.participant_status==='refill'&&p.refill_required)};}
 if(campaign.mode==='anonymous'&&job.format!=='xlsx')throw new DomainError('匿名问卷仅提供分离的答案与参与名单导出');
 let responses:any[];
 if(campaign.mode==='named'){
  responses=await db.query(`SELECT r.*,COALESCE(p.snapshot,g.snapshot) snapshot,(r.registration_id IS NOT NULL) identity_unverified FROM responses r ${responseIdentityJoin} WHERE r.campaign_id=$1 AND r.valid=TRUE ${job.response_id?'AND r.id=$2':''} ORDER BY p.snapshot->>'employeeNo'`,job.response_id?[campaign.id,job.response_id]:[campaign.id]);
  const corrections=await db.query('SELECT c.*,a.username FROM corrections c JOIN admins a ON a.id=c.admin_id JOIN responses r ON r.id=c.response_id WHERE r.campaign_id=$1 ORDER BY c.created_at',[campaign.id]);
  for(const r of responses)r.corrections=corrections.filter(c=>c.response_id===r.id);
 }else responses=await db.query('SELECT id,answers FROM responses WHERE campaign_id=$1 AND valid=TRUE ORDER BY random()',[campaign.id]);
 if(!responses.length)throw new DomainError('还没有可导出的有效答卷');
 return {campaign,responses};
}
export function startExportQueue(db:Database,outputDir:string,fontPath:string){
 let busy=false,closed=false;let current:Worker|undefined;
 const tick=async()=>{if(busy||closed)return;busy=true;try{
   const [job]=await db.transaction(async tx=>{const rows=await tx.query("SELECT * FROM export_jobs WHERE status='pending' ORDER BY created_at LIMIT 1 FOR UPDATE");if(rows[0])await tx.query("UPDATE export_jobs SET status='running',error=NULL WHERE id=$1",[rows[0].id]);return rows;});
   if(!job)return;
   try{
    const payload=await exportPayload(db,job);
    await new Promise<void>((resolve,reject)=>{
      let done=false;current=new Worker(new URL('./export-worker.mjs',import.meta.url),{workerData:{...payload,format:job.format,jobId:job.id,outputDir:path.resolve(outputDir),fontPath:path.resolve(fontPath)},resourceLimits:{maxOldGenerationSizeMb:512}});
      let chain=Promise.resolve();
      current.on('message',m=>{chain=chain.then(async()=>{if(m.progress!==undefined)await db.query('UPDATE export_jobs SET progress=$1,total=$2 WHERE id=$3',[m.progress,m.total,job.id]);if(m.done){await db.query("UPDATE export_jobs SET status='completed',file_name=$1,completed_at=NOW() WHERE id=$2",[m.fileName,job.id]);done=true;}if(m.failed)throw new Error(m.error);}).catch(reject);});
      current.on('error',reject);current.on('exit',code=>{chain.then(()=>{current=undefined;if(done&&code===0)resolve();else reject(new Error('导出进程未完成'));}).catch(reject);});
    });
   }catch{await db.query("UPDATE export_jobs SET status='failed',error='生成失败，请稍后重试或联系管理员检查导出配置' WHERE id=$1",[job.id]);}
 }catch{ /* Queue errors are retried on the next tick; never log respondent data. */ }finally{busy=false;}};
 const timer=setInterval(()=>void tick(),500);timer.unref();void tick();
 return {stop:async()=>{closed=true;clearInterval(timer);if(current)await current.terminate();},tick};
}
