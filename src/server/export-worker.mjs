import { parentPort, workerData } from 'node:worker_threads';
import { mkdir, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import ExcelJS from 'exceljs';
import yazl from 'yazl';

const clean=v=>v==null?'':Array.isArray(v)?v.map(clean).join('、'):typeof v==='object'?JSON.stringify(v):String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'');
const date=v=>v?new Date(v).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'';
const safe=s=>{let name='';for(const c of String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')){if(Buffer.byteLength(name+c)>80)break;name+=c;}return name;};
const progress=(n,total)=>parentPort?.postMessage({progress:n,total});
function decorate(sheet){sheet.views=[{state:'frozen',ySplit:1}];sheet.getRow(1).height=26;sheet.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};sheet.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF155C4C'}};sheet.columns.forEach(c=>{c.width=24;});sheet.autoFilter={from:'A1',to:{row:1,column:sheet.columnCount}};}
async function excel(payload,file){
 const {campaign,responses=[],participants=[]}=payload;
 const book=new ExcelJS.Workbook();book.creator='天瑞内部问卷';
 if(payload.format==='participants'){
   const s=book.addWorksheet('填写进度');s.addRow(['工号','姓名','部门','填写状态',...(campaign.mode==='named'?['退回原因']:[]),'身份来源']);participants.forEach(p=>s.addRow([p.snapshot.employeeNo,p.snapshot.name,p.snapshot.department,p.status==='submitted'?'已填写':p.refill_required?'待重填':'未填写',...(campaign.mode==='named'?[p.refill_reason??'']:[]),p.identity_unverified?'自主填写（未校验）':'名单已核对']));decorate(s);
 }else{
   const named=campaign.mode==='named',simple=campaign.questions.filter(q=>!['repeater','statement'].includes(q.type));
   const s=book.addWorksheet('答卷汇总');s.addRow(['答卷编号',...(named?['工号','姓名','部门','提交时间','签名状态','身份来源']:[]),...simple.map(q=>q.title)]);
   for(const r of responses)s.addRow([r.id,...(named?[r.snapshot.employeeNo,r.snapshot.name,r.snapshot.department,date(r.submitted_at),r.signature?'已签名':'未要求签名',r.identity_unverified?'自主填写（未校验）':'名单已核对']:[]),...simple.map(q=>clean(r.answers[q.id]))]);decorate(s);
   let i=0;
   for(const q of campaign.questions.filter(q=>q.type==='repeater')){
     const name=`明细${++i}_${q.title}`.replace(/[\[\]*?:/\\]/g,'').slice(0,31);const tab=book.addWorksheet(name);
     tab.addRow(['答卷编号',...(named?['工号','姓名']:[]),'明细序号','明确无相关情况',...q.fields.map(f=>f.title)]);
     for(const r of responses){const group=r.answers[q.id]??{rows:[]};if(group.none)tab.addRow([r.id,...(named?[r.snapshot.employeeNo,r.snapshot.name]:[]),'','是',...q.fields.map(()=> '')]);else (group.rows??[]).forEach((row,n)=>tab.addRow([r.id,...(named?[r.snapshot.employeeNo,r.snapshot.name]:[]),n+1,'否',...q.fields.map(f=>clean(row[f.id]))]));}decorate(tab);
   }
   if(named){const corrections=book.addWorksheet('管理员更正记录');corrections.addRow(['答卷编号','工号','姓名','更正内容','原因','经办管理员','记录时间']);for(const r of responses)for(const c of r.corrections??[])corrections.addRow([r.id,r.snapshot.employeeNo,r.snapshot.name,c.content,c.reason,c.username,date(c.created_at)]);decorate(corrections);}
 }
 await book.xlsx.writeFile(file);
}
async function pdf(campaign,r,file,font){
 const doc=new PDFDocument({size:'A4',margin:44,bufferPages:true,info:{Title:campaign.title,Author:'天瑞内部问卷'}});const out=createWriteStream(file);doc.pipe(out);doc.registerFont('Chinese',font);doc.font('Chinese');
 const bottom=()=>doc.page.height-doc.page.margins.bottom;
 const ensure=h=>{if(doc.y+h>bottom())doc.addPage();};
 const heading=(title,size=13)=>{doc.fontSize(size);ensure(doc.heightOfString(title)+100);doc.moveDown(.6);doc.fillColor('#155c4c').text(title);doc.fillColor('#263831').moveDown(.35);};
 const text=s=>{doc.fontSize(10.5).fillColor('#263831').text(clean(s)||'—',{lineGap:3});doc.moveDown(.35);};
 doc.fillColor('#155c4c').fontSize(19).text(campaign.title,{align:'center'});doc.moveDown(.5);doc.fontSize(9).fillColor('#64756e').text(`申报编号：${r.id}`,{align:'center'});doc.moveDown();
 if(!r.valid){doc.fillColor('#b43d37').fontSize(13).text('此答卷已作废');text(`作废原因：${r.void_reason??''}`);}
 heading('本人信息');text(`姓名：${r.snapshot.name}    工号：${r.snapshot.employeeNo||'未分配'}`);text(`部门：${r.snapshot.department||'未填写'}`);if(r.identity_unverified)text('身份来源：自主填写（未校验姓名工号）');text(`提交时间：${date(r.submitted_at)}`);
 for(const q of campaign.questions){heading(q.title);if(q.type==='statement'){text(q.description??'');continue;}if(q.type==='repeater'){const g=r.answers[q.id]??{};if(g.none)text('无');else if(!g.rows?.length)text('未填写');else for(let i=0;i<g.rows.length;i++){ensure(80);doc.fontSize(10).fillColor('#155c4c').text(`记录 ${i+1}`);for(const f of q.fields)text(`${f.title}：${clean(g.rows[i][f.id])}`);doc.moveDown(.3);}}else text(r.answers[q.id]);}
 if(campaign.requires_signature){heading('本人承诺');text(campaign.consent_text);text('员工已勾选确认上述本人承诺。');ensure(140);doc.fontSize(11).text('填表人签名：');doc.moveDown(.3);if(r.signature){const image=Buffer.from(r.signature.split(',')[1],'base64');doc.image(image,doc.x,doc.y,{fit:[260,85]});doc.y+=95;}text(`签署时间：${date(r.submitted_at)}`);}
 if(r.corrections?.length){doc.addPage();heading('管理员更正记录（附页）',17);text('本页是管理员记录的更正附记。原签名仅对应原始申报，不表示员工已确认下列更正。');for(const c of r.corrections){heading(`${c.username} · ${date(c.created_at)}`);text(`更正内容：${c.content}`);text(`更正原因：${c.reason}`);}}
 const pages=doc.bufferedPageRange();for(let i=pages.start;i<pages.start+pages.count;i++){doc.switchToPage(i);const old=doc.page.margins.bottom;doc.page.margins.bottom=0;doc.font('Chinese').fontSize(8).fillColor('#718078').text(`内部申报资料    第 ${i+1} / ${pages.count} 页`,44,doc.page.height-28,{align:'center',lineBreak:false});doc.page.margins.bottom=old;}
 doc.end();await finished(out);
}
async function run(){
 const p=workerData;await mkdir(p.outputDir,{recursive:true});
 const filename=`${p.jobId}.${['xlsx','participants'].includes(p.format)?'xlsx':p.format==='pdf'?'pdf':'zip'}`;const output=path.join(p.outputDir,filename);
 if(p.format==='xlsx'||p.format==='participants'){await excel(p,output);progress(1,1);}
 else{
  const font=await readFile(p.fontPath);
  if(p.format==='pdf'){await pdf(p.campaign,p.responses[0],output,font);progress(1,1);}
  else{const temp=path.join(p.outputDir,`${p.jobId}-parts`);await mkdir(temp,{recursive:true});try{for(let i=0;i<p.responses.length;i++){const r=p.responses[i];await pdf(p.campaign,r,path.join(temp,`${safe(r.snapshot.employeeNo)}_${safe(r.snapshot.name)}_${r.id.slice(0,8)}.pdf`),font);progress(i+1,p.responses.length);}const stream=createWriteStream(output);const zip=new yazl.ZipFile();const end=finished(stream);zip.on('error',e=>stream.destroy(e));zip.outputStream.pipe(stream);for(const name of await readdir(temp))zip.addFile(path.join(temp,name),name);zip.end();await end;}finally{await rm(temp,{recursive:true,force:true});}}
 }
 parentPort?.postMessage({done:true,fileName:filename});
}
run().catch(()=>{parentPort?.postMessage({failed:true,error:'生成失败，请检查字体、文件目录和资源后重试'});process.exitCode=1;});
