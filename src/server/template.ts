import type { SurveyDraft,Question } from '../shared/survey.js';
const field=(id:string,title:string,type:Question['type']='short_text',required=true):Question=>({id,title,type,required});
export const declarationTemplate:SurveyDraft={
  title:'特定关系人及利益冲突申报表',
  mode:'named',requiresSignature:true,
  description:'全体在职员工填写，包括一线操作工、班组长和管理人员。新员工入职当天填写。\n关系包括家里人、亲戚，以及同学、老乡、战友、邻居、朋友、以前的同事、师傅。关系可以用平常的称呼说明，拿不准时请咨询人力资源部。\n每一组没有相关情况时，请明确选择“无”。家里人来公司上班、亲戚的单位开始与公司做生意，或本人岗位、婚姻等情况变化后，30天内重新申报。',
  consentText:'我保证上面填的都是真实情况，没有瞒着不写、没有乱填。以后家里人来公司上班、亲戚的单位开始和公司做生意、或者我自己换了部门岗位，我会在30天内重新填一份交上来。遇到和自己亲属、熟人有关的事，我会主动说出来并回避，不替他们说话、不打招呼、不施加影响。如果因为瞒报、漏报造成后果，我知道要按公司制度承担相应责任。',
  questions:[
    {...field('position','岗位／工种'),prefill:'position'},
    {...field('joinedAt','入职日期','date'),prefill:'joinedAt'},
    {...field('phone','联系电话'),description:'请填写便于人力资源部联系您的电话。'},
    {id:'internal',type:'repeater',title:'本公司里，有没有你的亲属和熟人',description:'包括家里人、亲戚、同学、老乡、战友、邻居、朋友、以前的同事、师傅。有就逐一添加，没有请选择“无”。',required:true,allowNone:true,fields:[field('internal_name','他／她的姓名'),field('internal_relation','他／她是你什么人'),field('internal_work','所在部门、岗位'),{...field('internal_reporting','是否同部门或上下级','single'),options:['是，同部门','是，上下级关系','否']},field('internal_note','备注','long_text',false)]},
    {id:'external',type:'repeater',title:'不在本公司上班，但和公司有生意往来的亲属和熟人',description:'例如供应商、施工队、外包劳务队、运输、租赁、上门维修等单位的老板或负责人是你的亲属或熟人。',required:true,allowNone:true,fields:[field('external_name','他／她的姓名'),field('external_relation','他／她是你什么人'),field('external_company','单位名称'),field('external_business','这家单位和公司做什么生意','long_text'),field('external_note','备注','long_text',false)]},
    {id:'family',type:'repeater',title:'其他主要家里人、亲戚',description:'填父母、配偶、子女、兄弟姐妹及其爱人、叔伯姑舅姨、堂表兄弟姐妹、岳父母或公婆。不在本公司上班、与公司没有业务往来的照样登记。',required:true,allowNone:true,fields:[field('family_name','姓名'),field('family_relation','是你什么人'),field('family_work','在哪里上班／做什么')]},
    {id:'conflict',type:'repeater',title:'你手上正在办的事，有没有牵扯到上面这些人',description:'例如验收供应商、工程结算、厂房出租、招投标、合同审批等。请说明拟采取的回避或处理方式。',required:true,allowNone:true,fields:[field('conflict_task','你正在办的事','long_text'),field('conflict_party','对方单位或对方本人'),field('conflict_relation','和你是什么关系'),field('conflict_action','你打算怎么办','long_text')]},
  ],
};
