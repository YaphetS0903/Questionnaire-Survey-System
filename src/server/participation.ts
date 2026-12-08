import type { Queryable } from './db.js';

// Registered newcomers stay outside the official employee roster and its completion denominator.
export async function participationList(db:Queryable,campaignId:string){
  return db.query(`SELECT snapshot,status,refill_required,refill_reason,FALSE identity_unverified FROM participants WHERE campaign_id=$1
    UNION ALL SELECT snapshot,status,refill_required,refill_reason,TRUE identity_unverified FROM registrations WHERE campaign_id=$1
    ORDER BY identity_unverified,snapshot`,[campaignId]);
}
export const responseIdentityJoin=`LEFT JOIN participants p ON p.campaign_id=r.campaign_id AND p.employee_id=r.employee_id LEFT JOIN registrations g ON g.campaign_id=r.campaign_id AND g.employee_id=r.registration_id`;
