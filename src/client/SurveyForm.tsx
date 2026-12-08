import { useEffect,useRef,useState } from 'react';
import { Check,CheckCircle2,ClipboardCheck,Plus,Trash2,Eraser,ShieldCheck,LockKeyhole,RefreshCw } from 'lucide-react';
import type { Answers,Question,SurveyDraft } from '../shared/survey';
import { validateAnswers } from '../shared/survey';
import { api,post,dateText } from './api';

export function Signature({value,onChange}:{value:string;onChange:(v:string)=>void}){
 const ref=useRef<HTMLCanvasElement>(null),drawing=useRef(false);
 useEffect(()=>{if(!value){const c=ref.current;c?.getContext('2d')?.clearRect(0,0,c.width,c.height);}},[value]);
 const position=(e:React.PointerEvent<HTMLCanvasElement>)=>{const c=ref.current!,r=c.getBoundingClientRect();return[(e.clientX-r.left)*c.width/r.width,(e.clientY-r.top)*c.height/r.height];};
 return <div className="signature"><div className="signature-tools"><span>请手写完整姓名，勿画点或线</span><button type="button" className="text-button" onClick={()=>onChange('')}><Eraser size={15}/>重签</button></div><canvas ref={ref} width={720} height={240} aria-label="手写签名区域" onPointerDown={e=>{drawing.current=true;e.currentTarget.setPointerCapture(e.pointerId);const ctx=ref.current!.getContext('2d')!;ctx.beginPath();const[x,y]=position(e);ctx.moveTo(x,y);ctx.lineWidth=3.5;ctx.lineCap='round';ctx.lineJoin='round';ctx.strokeStyle='#172e27';ctx.lineTo(x+.2,y+.2);ctx.stroke();}} onPointerMove={e=>{if(!drawing.current)return;const ctx=ref.current!.getContext('2d')!;const[x,y]=position(e);ctx.lineTo(x,y);ctx.stroke();}} onPointerUp={()=>{if(drawing.current){drawing.current=false;onChange(ref.current!.toDataURL('image/png'));}}} onPointerCancel={()=>{drawing.current=false;onChange(ref.current!.toDataURL('image/png'));}}/><div className="signature-line"/></div>;
}
function Input({q,value,onChange,name}:{q:Question;value:any;onChange:(v:any)=>void;name?:string}){
 if(q.type==='statement')return <p className="preserve">{q.description}</p>;
 if(q.type==='single'||q.type==='multiple')return <div className="option-list">{q.options?.map(option=><label key={option} className="option"><input type={q.type==='single'?'radio':'checkbox'} name={name??q.id} checked={q.type==='single'?value===option:Array.isArray(value)&&value.includes(option)} onChange={()=>q.type==='single'?onChange(option):onChange((Array.isArray(value)?value:[]).includes(option)?value.filter((x:string)=>x!==option):[...(Array.isArray(value)?value:[]),option])}/><span>{option}</span></label>)}</div>;
 if(q.type==='rating'){const min=q.min??1,max=q.max??5;return <div className="rating">{Array.from({length:Math.min(10,max-min+1)},(_,i)=>min+i).map(n=><button key={n} type="button" aria-pressed={Number(value)===n} className={Number(value)===n?'selected':''} onClick={()=>onChange(n)}>{n}</button>)}</div>;}
 if(q.type==='long_text')return <textarea rows={3} value={value??''} onChange={e=>onChange(e.target.value)} placeholder="请填写" maxLength={20000}/>;
 return <input type={q.type==='date'?'date':q.type==='number'?'number':'text'} value={value??''} min={q.min} max={q.max} onChange={e=>onChange(e.target.value)} placeholder="请填写" maxLength={20000}/>;
}
export function QuestionInput({q,value,onChange,index}:{q:Question;value:any;onChange:(v:any)=>void;index:number}){
 const group=value&&typeof value==='object'?value:{none:false,rows:[]};
 return <section className="question-box"><div className="question-heading"><span className="question-index">{index+1}</span><h3>{q.title}{q.required&&<em>*</em>}</h3></div>{q.description&&q.type!=='statement'&&<p className="question-help preserve">{q.description}</p>}
 {q.type!=='repeater'?<Input q={q} value={value} onChange={onChange}/>:<>
 {q.allowNone&&<div className="group-choice"><button type="button" className={value&&group.none!==true?'selected':''} onClick={()=>onChange({none:false,rows:group.rows?.length?group.rows:[{}]})}>有，需要登记</button><button type="button" className={group.none?'selected':''} onClick={()=>onChange({none:true,rows:group.rows??[]})}>无相关情况</button></div>}
 {!group.none&&<>{(group.rows??[]).map((row:Answers,r:number)=><div className="repeat-record" key={r}><div className="record-top"><strong>记录 {r+1}</strong><button type="button" className="text-button danger-text" aria-label={`删除记录${r+1}`} onClick={()=>onChange({none:false,rows:group.rows.filter((_:any,i:number)=>i!==r)})}><Trash2 size={15}/>删除</button></div>{q.fields?.map(f=><label className="field" key={f.id}><span>{f.title}{f.required&&<em>*</em>}</span><Input q={f} name={`${q.id}_${r}_${f.id}`} value={row[f.id]} onChange={v=>onChange({none:false,rows:group.rows.map((item:Answers,i:number)=>i===r?{...item,[f.id]:v}:item)})}/></label>)}</div>)}<button type="button" className="add-record" onClick={()=>onChange({none:false,rows:[...(group.rows??[]),{}]})}><Plus size={17}/>添加一条记录</button></>}
 </>}
 </section>;
}
export function FormBody({survey,employee,onSubmit,preview=false}:{survey:SurveyDraft;employee?:any;onSubmit:(v:{answers:Answers;signature:string;consentConfirmed:boolean})=>Promise<void>;preview?:boolean}){
 const [answers,setAnswers]=useState<Answers>(()=>Object.fromEntries(survey.questions.filter(q=>q.prefill).map(q=>[q.id,employee?.[q.prefill!]??'']))),[signature,setSignature]=useState(''),[consent,setConsent]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const answerable=survey.questions.filter(q=>q.type!=='statement'),completed=answerable.filter(q=>{const v=answers[q.id] as any;if(v===undefined||v===''||Array.isArray(v)&&!v.length)return false;try{validateAnswers([{...q,required:true}],{[q.id]:v});return true;}catch{return false;}}).length;
 return <form onSubmit={async e=>{e.preventDefault();setError('');try{const cleaned=validateAnswers(survey.questions,answers);if(survey.requiresSignature&&(!signature||!consent))throw Error('请确认本人承诺并完成手写签名');setBusy(true);await onSubmit({answers:cleaned,signature,consentConfirmed:consent});}catch(err){setError((err as Error).message);}finally{setBusy(false);}}}>
 <div className="fill-progress"><span>已填写 {completed} / {answerable.length} 项</span><div className="progress"><i style={{width:`${answerable.length?completed/answerable.length*100:0}%`}}/></div></div>
 {survey.mode==='anonymous'?<div className="notice"><ShieldCheck size={20}/><div><strong>匿名作答</strong><p>参与名单仅记录是否完成，与答卷分开保存。请勿在答案中填写可直接识别本人的信息。</p></div></div>:employee&&<div className="verified-person"><span className="verified-icon"><Check size={20}/></span><div><strong>{employee.name} <small>{employee.employeeNo}</small></strong><p>{employee.department}</p></div><span className={'badge '+(employee.identityVerified===false?'amber':'green')}>{employee.identityVerified===false?'自主填写 · 未校验':'名单已核对'}</span></div>}
 {survey.questions.map((q,index)=><QuestionInput key={q.id} q={q} index={index} value={answers[q.id]} onChange={v=>setAnswers(a=>({...a,[q.id]:v}))}/>)}
 {survey.requiresSignature&&<section className="question-box"><h3>本人承诺与签名 <em>*</em></h3><p className="consent-copy preserve">{survey.consentText}</p><label className="check-row"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/><span>我已阅读并确认上述本人承诺</span></label><p className="question-help">签名不规范会被管理员退回重填。</p><Signature value={signature} onChange={setSignature}/></section>}
 {error&&<div className="error-message" role="alert">{error}</div>}<div className="submit-area"><button className="btn primary large" disabled={busy}>{busy?'正在提交…':preview?'完成试填检查':'确认提交'}</button><p><LockKeyhole size={13}/>{preview?'试填数据不会进入正式统计':'提交后锁定，实名信息填错请联系管理员协助更正'}</p></div>
 </form>;
}
export function PublicSurvey({publicId}:{publicId:string}){
 const [survey,setSurvey]=useState<any>(),[name,setName]=useState(''),[employeeNo,setEmployeeNo]=useState(''),[department,setDepartment]=useState(''),[identity,setIdentity]=useState<any>(),[done,setDone]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const loadSurvey=()=>api('/public/surveys/'+publicId).then(setSurvey).catch(e=>setError(e.message));
 useEffect(()=>{setIdentity(undefined);setDone(false);setError('');void loadSurvey();},[publicId]);
 const closed=survey&&(survey.state!=='open'||survey.deadline&&new Date(survey.deadline).getTime()<=Date.now());
 const recheck=()=>{setDone(false);setIdentity(undefined);setError('');void loadSurvey();};
 return <div className="public-shell"><header className="public-brand"><span className="brand-mark"><ClipboardCheck size={23}/></span><strong>天瑞问卷</strong><span>公司内部调查</span></header><main className="public-main">
  {done?<div className="completion"><div className="completion-icon"><CheckCircle2 size={48}/></div><span className="eyebrow">填写完成</span><h1>感谢您的认真填写</h1><p>本轮问卷已成功提交，请勿重复填写。</p>{survey?.mode==='anonymous'?<p>您的参与状态与匿名答卷分开保存。</p>:<><p>如管理员通知您重填，请重新核对首次填写的姓名、工号和部门。</p><button className="btn" onClick={recheck}>重新核对填写状态</button></>}<div className="completion-title">{survey?.title}</div></div>:<>
   {survey&&<div className="survey-intro"><div className="inline-badges"><span className={'badge '+(survey.mode==='anonymous'?'purple':'green')}>{survey.mode==='anonymous'?'匿名问卷':'实名问卷'}</span><span className="muted">{closed?'本轮已停止收集':survey.deadline?'截止 '+dateText(survey.deadline):'请及时完成填写'}</span></div><h1>{survey.title}</h1><p className="preserve">{survey.description}</p></div>}
   {!survey?error?<div className="error-message">{error}</div>:<div className="loading">正在加载问卷…</div>:closed&&survey.mode==='anonymous'?<div className="empty-state"><LockKeyhole size={40}/><h2>本轮问卷已停止收集</h2><p>如有疑问，请联系指定管理员。</p></div>:!identity?<form className="identity-card" onSubmit={async e=>{e.preventDefault();setError('');setBusy(true);try{const result=await post('/public/surveys/'+publicId+'/verify',{name,employeeNo,department});if(result.submitted)setDone(true);else setIdentity(result);}catch(e){setError((e as Error).message);void loadSurvey();}finally{setBusy(false);}}}>
    {closed&&<div className="notice"><LockKeyhole size={20}/><p>本轮已停止收集，仅管理员退回的员工可重填。请先填写与首次登记一致的信息。</p></div>}
    <div className="identity-heading"><ShieldCheck size={23}/><div><h2>{survey.verifyIdentity===false?'填写您的基本信息':'先核对您的员工信息'}</h2><p>{survey.verifyIdentity===false?'本问卷未开启名单校验，暂无工号也可填写。':'请填写与本轮花名册一致的姓名和工号。'}</p></div></div>
    <label className="field"><span>姓名</span><input required maxLength={100} autoComplete="name" value={name} onChange={e=>setName(e.target.value)} placeholder="请输入本人姓名"/></label>
    <label className="field"><span>工号{survey.verifyIdentity===false&&<small>选填，暂无工号可留空</small>}</span><input required={survey.verifyIdentity!==false} maxLength={80} autoComplete="off" value={employeeNo} onChange={e=>setEmployeeNo(e.target.value)} placeholder="请输入完整工号，保留前导零"/></label>
    {survey.verifyIdentity===false&&<label className="field"><span>部门<small>选填，同名员工请尽量填写</small></span><input maxLength={200} value={department} onChange={e=>setDepartment(e.target.value)} placeholder="请输入所在部门"/></label>}
    {error&&<div className="error-message" role="alert">{error}</div>}<button className="btn primary large" disabled={busy}>{busy?'正在处理…':survey.verifyIdentity===false?'开始填写':'核对并开始填写'}</button><p className="identity-note">{survey.verifyIdentity===false?'姓名、工号和部门用于识别本轮参与状态，请保持前后填写一致。无工号时无法严格区分同名人员，未校验记录会单独标注。':''}{survey.mode==='anonymous'?'身份信息与参与状态分开保存，不直接关联匿名答卷。':'本问卷为实名申报，填写内容仅向指定管理员开放。'}</p>
   </form>:<>
    {identity.refill&&<div className="notice refill-notice" role="status"><RefreshCw size={22}/><div><strong>管理员已退回，请重新填写并签名</strong><p className="preserve">退回原因：{identity.refill.reason}</p></div></div>}
    <FormBody key={identity.token} survey={survey} employee={identity.employee} onSubmit={async values=>{await post('/public/surveys/'+publicId+'/submit',{...values,token:identity.token});setDone(true);setIdentity(undefined);window.scrollTo({top:0,behavior:'smooth'});}}/>
   </>}
  </>}
 </main><footer className="public-footer">天瑞问卷 · 公司内部使用</footer></div>;
}
