import { useEffect,useState } from 'react';
import { Check,FileCheck2,Search } from 'lucide-react';
import { api,post } from './api';
import { Badge,Empty,Modal } from './components';

type TemplateSummary={id:string;title:string;description:string;mode:string;requiresSignature:boolean;questionCount:number;repeaterCount:number;builtin:boolean};
export function TemplatePicker({onClose,onCreated,notify}:{onClose:()=>void;onCreated:(id:string)=>void;notify:(message:string)=>void}){
 const [templates,setTemplates]=useState<TemplateSummary[]>([]),[selected,setSelected]=useState<TemplateSummary>(),[search,setSearch]=useState(''),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{api('/admin/templates').then(setTemplates).catch(e=>setError(e.message)).finally(()=>setLoading(false));},[]);
 const shown=templates.filter(t=>(t.title+' '+t.description).includes(search));
 return <Modal title="选择问卷模板" wide onClose={()=>{if(!busy)onClose();}}>
  <p className="help-text">先选择模板，再确认创建。模板只复制题目和填写设置，不包含员工名单、答卷或签名。</p>
  <div className="search template-search"><Search size={17}/><input aria-label="搜索模板" placeholder="搜索模板名称或说明" value={search} onChange={e=>setSearch(e.target.value)}/></div>
  {error&&<div className="error-message" role="alert">{error}</div>}
  {loading?<div className="loading">正在加载模板…</div>:shown.length?<div className="template-grid">{shown.map(template=><button type="button" key={template.id} className={'template-option '+(selected?.id===template.id?'selected':'')} aria-pressed={selected?.id===template.id} disabled={busy} onClick={()=>setSelected(template)}>
   <div className="template-option-top"><FileCheck2 size={22}/><span className="badge neutral">{template.builtin?'内置模板':'自定义模板'}</span>{selected?.id===template.id&&<Check size={19}/>}</div>
   <strong>{template.title}</strong><p>{template.description||'未填写模板说明'}</p>
   <div className="inline-badges"><Badge mode={template.mode}/><span>{template.questionCount} 道题</span>{template.repeaterCount>0&&<span>{template.repeaterCount} 组明细</span>}{template.requiresSignature&&<span>需签名</span>}</div>
  </button>)}</div>:<Empty title="没有找到匹配的模板" description="试试其他关键词。编辑好的问卷可以保存为新模板。"/>}
  <div className="template-selection">{selected?<>已选择：<strong>{selected.title}</strong></>:'请选择一个模板'}</div>
  <div className="modal-actions"><button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button><button type="button" className="btn primary" disabled={busy||!selected} onClick={async()=>{if(!selected)return;setBusy(true);setError('');try{const result=await post('/admin/questionnaires',{template:selected.id});notify('已根据模板创建问卷草稿');onCreated(result.id);}catch(e){setError((e as Error).message);setBusy(false);}}}>{busy?'正在创建…':'使用所选模板创建问卷'}</button></div>
 </Modal>;
}
export function SaveTemplateModal({questionnaireId,title,description,onClose,notify}:{questionnaireId:string;title:string;description:string;onClose:()=>void;notify:(message:string)=>void}){
 const [name,setName]=useState(title),[summary,setSummary]=useState(description),[busy,setBusy]=useState(false),[error,setError]=useState('');
 return <Modal title="保存为问卷模板" onClose={()=>{if(!busy)onClose();}}><form onSubmit={async e=>{e.preventDefault();setBusy(true);setError('');try{await post('/admin/questionnaires/'+questionnaireId+'/save-template',{title:name,description:summary});notify('模板已保存，下次可在“选择模板”中使用');onClose();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}}>
  <p className="help-text">保存当前题目、填写模式和签名设置，方便以后复用。员工名单和已有答卷不会进入模板。</p>
  <label className="field"><span>模板名称</span><input required maxLength={150} value={name} onChange={e=>setName(e.target.value)} placeholder="请输入便于识别的模板名称"/></label>
  <label className="field"><span>模板说明</span><textarea rows={4} maxLength={20000} value={summary} onChange={e=>setSummary(e.target.value)} placeholder="说明适用场景与填写对象"/></label>
  {error&&<div className="error-message" role="alert">{error}</div>}
  <div className="modal-actions"><button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button><button className="btn primary" disabled={busy||!name.trim()}>{busy?'正在保存…':'保存模板'}</button></div>
 </form></Modal>;
}
