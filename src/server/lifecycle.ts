import { DomainError } from '../shared/survey.js';
import type { Queryable } from './db.js';

export function ensureQuestionnaireAvailable(questionnaire:any){
  if(!questionnaire)throw new DomainError('问卷不存在',404);
  if(questionnaire.deleted_at)throw new DomainError('这份问卷已删除并暂停使用，请联系管理员或从回收站恢复',410);
}

export async function requireCampaignAvailable(db:Queryable,campaignId:unknown,lock=false){
  const [campaign]=await db.query('SELECT questionnaire_id FROM campaigns WHERE id=$1',[campaignId]);
  if(!campaign)throw new DomainError('问卷不存在',404);
  const [questionnaire]=await db.query('SELECT id,deleted_at FROM questionnaires WHERE id=$1'+(lock?' FOR SHARE':''),[campaign.questionnaire_id]);
  ensureQuestionnaireAvailable(questionnaire);
  return questionnaire;
}
