export type Mode = 'named' | 'anonymous';
export type QuestionType = 'short_text' | 'long_text' | 'single' | 'multiple' | 'number' | 'date' | 'rating' | 'repeater' | 'statement';
export interface Question {
  id: string;
  type: QuestionType;
  title: string;
  description?: string;
  required?: boolean;
  options?: string[];
  min?: number;
  max?: number;
  fields?: Question[];
  allowNone?: boolean;
  prefill?: 'position' | 'joinedAt';
}
export interface SurveyDraft {
  title: string;
  description: string;
  mode: Mode;
  questions: Question[];
  requiresSignature: boolean;
  consentText: string;
}
export type Answers = Record<string, unknown>;
export interface EmployeeSnapshot { id: string; employeeNo: string; name: string; department: string; position: string; joinedAt: string; identityVerified?: boolean; }
export const QUESTION_LABELS: Record<QuestionType,string> = {
  short_text:'单行填空', long_text:'多行填空', single:'单选题', multiple:'多选题', number:'数字', date:'日期', rating:'评分', repeater:'重复明细', statement:'说明文字',
};
export class DomainError extends Error { constructor(message:string, public status=400) { super(message); } }
export function validateDraft(input: unknown): SurveyDraft {
  if(!input || typeof input!=='object') throw new DomainError('问卷配置不完整');
  const s=input as SurveyDraft;
  if(typeof s.title!=='string'||!s.title.trim()||s.title.length>150) throw new DomainError('请填写150字以内的问卷标题');
  if(!['named','anonymous'].includes(s.mode)) throw new DomainError('请选择填写模式');
  if(!Array.isArray(s.questions)||s.questions.length<1||s.questions.length>100) throw new DomainError('问卷需要1至100道题目');
  const ids=new Set<string>();
  function check(q:Question,nested=false){
    if(!q||typeof q.id!=='string'||!q.id||q.id.length>100||ids.has(q.id)) throw new DomainError('题目编号重复或无效');
    ids.add(q.id);
    if(!Object.hasOwn(QUESTION_LABELS,q.type)||typeof q.title!=='string'||!q.title.trim()||q.title.length>500) throw new DomainError('请补全题目名称与题型');
    if(q.description && (typeof q.description!=='string'||q.description.length>10000)) throw new DomainError('题目说明过长');
    if(['single','multiple'].includes(q.type) && (!Array.isArray(q.options)||q.options.length<2||q.options.length>50||q.options.some(o=>typeof o!=='string'||!o.trim()||o.length>500)||new Set(q.options).size!==q.options.length)) throw new DomainError('选择题需要2至50个不重复的有效选项');
    if(q.type==='repeater'){
      if(nested) throw new DomainError('首版支持一层重复明细');
      if(!Array.isArray(q.fields)||!q.fields.length||q.fields.length>15) throw new DomainError('请为明细组配置1至15个字段');
      q.fields.forEach(f=>check(f,true));
    }
    if(q.min!==undefined && !Number.isFinite(q.min) || q.max!==undefined && !Number.isFinite(q.max)) throw new DomainError('题目范围需要有效数字');
    if(q.min!==undefined&&q.max!==undefined&&q.min>q.max) throw new DomainError('最小值不能大于最大值');
    if(q.type==='rating'&&(!Number.isInteger(q.min??1)||!Number.isInteger(q.max??5)||(q.min??1)<1||(q.max??5)>10))throw new DomainError('评分范围需要是1至10之间的整数');
    if(s.mode==='anonymous' && /^(你的|您的|本人|员工)?(姓名|工号|员工号|手机号|联系电话|身份证号)$/.test(q.title.trim())) throw new DomainError('匿名问卷请移除直接身份信息题目');
  }
  s.questions.forEach(q=>check(q));
  if(s.mode==='anonymous'&&s.requiresSignature) throw new DomainError('匿名问卷不能启用签名');
  if(s.requiresSignature && (typeof s.consentText!=='string'||!s.consentText.trim())) throw new DomainError('启用签名时请填写本人承诺');
  return {title:s.title.trim(),description:String(s.description??'').slice(0,20000),mode:s.mode,questions:s.questions,requiresSignature:!!s.requiresSignature,consentText:String(s.consentText??'').slice(0,20000)};
}
export function validateAnswers(questions:Question[],raw:unknown):Answers {
  if(!raw||typeof raw!=='object'||Array.isArray(raw)) throw new DomainError('请填写问卷内容');
  const result:Answers={};
  const isEmpty=(v:unknown)=>v===undefined||v===null||typeof v==='string'&&!v.trim()||Array.isArray(v)&&!v.length;
  for(const q of questions){
    const v=(raw as Answers)[q.id];
    if(q.type==='statement') continue;
    if(q.type==='repeater'){
      if(v && typeof v==='object' && !Array.isArray(v) && (v as any).none===true){
        if(!q.allowNone) throw new DomainError(`${q.title}不能选择无`);
        result[q.id]={none:true,rows:[]}; continue;
      }
      const rows=v&&typeof v==='object'&&!Array.isArray(v)?(v as any).rows:undefined;
      if(!Array.isArray(rows)||!rows.length){ if(q.required)throw new DomainError(`请填写“${q.title}”或明确选择无`);result[q.id]={none:false,rows:[]};continue; }
      if(rows.length>200) throw new DomainError('单组明细最多200条，请联系管理员协助登记');
      result[q.id]={none:false,rows:rows.map(r=>validateAnswers(q.fields??[],r))}; continue;
    }
    if(isEmpty(v)){if(q.required)throw new DomainError(`请完成“${q.title}”`);result[q.id]=q.type==='multiple'?[]:'';continue;}
    if(q.type==='single'){if(typeof v!=='string'||!q.options?.includes(v))throw new DomainError(`${q.title}选项无效`);result[q.id]=v;}
    else if(q.type==='multiple'){
      if(!Array.isArray(v)||v.some(x=>typeof x!=='string'||!q.options?.includes(x))||new Set(v).size!==v.length)throw new DomainError(`${q.title}选项无效`);
      if(q.min!==undefined&&v.length<q.min||q.max!==undefined&&v.length>q.max)throw new DomainError(`${q.title}所选数量不符合要求`);result[q.id]=v;
    } else if(q.type==='number'||q.type==='rating'){
      const n=typeof v==='number'?v:typeof v==='string'&&v.trim()?Number(v):NaN;
      const min=q.type==='rating'?(q.min??1):q.min,max=q.type==='rating'?(q.max??5):q.max;
      if(!Number.isFinite(n)||min!==undefined&&n<min||max!==undefined&&n>max||q.type==='rating'&&!Number.isInteger(n))throw new DomainError(`${q.title}数值不符合要求`);result[q.id]=n;
    } else {
      if(typeof v!=='string'||v.length>20000)throw new DomainError(`${q.title}内容过长或无效`);
      if(q.type==='date'&&(!/^\d{4}-\d{2}-\d{2}$/.test(v)||Number.isNaN(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v))throw new DomainError(`${q.title}日期无效`);
      result[q.id]=v.trim();
    }
  }
  return result;
}
