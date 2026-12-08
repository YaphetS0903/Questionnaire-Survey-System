import { createHmac, randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { DomainError } from '../shared/survey.js';
export const randomToken=()=>randomBytes(32).toString('base64url');
export const tokenHash=(s:string)=>createHash('sha256').update(s).digest('hex');
export function passwordHash(password:string){const salt=randomBytes(16).toString('hex');return salt+':'+scryptSync(password,salt,64).toString('hex');}
export function verifyPassword(password:string,encoded:string){try{const [salt,hash]=encoded.split(':');const a=scryptSync(password,salt,64),b=Buffer.from(hash,'hex');return a.length===b.length&&timingSafeEqual(a,b);}catch{return false;}}
export function signParticipant(payload:{campaignId:string;employeeId:string;fillVersion?:number;source?:'roster'|'registration'},secret:string){const text=Buffer.from(JSON.stringify({...payload,expires:Date.now()+2*60*60*1000,nonce:randomToken()})).toString('base64url');return text+'.'+createHmac('sha256',secret).update(text).digest('base64url');}
export function readParticipant(token:string,secret:string):{campaignId:string;employeeId:string;fillVersion:number;source:'roster'|'registration'}{
  try{const [text,sig]=token.split('.');const expected=createHmac('sha256',secret).update(text).digest();const actual=Buffer.from(sig,'base64url');if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw Error();const p=JSON.parse(Buffer.from(text,'base64url').toString());if(p.expires<Date.now()||typeof p.campaignId!=='string'||typeof p.employeeId!=='string'||p.source!==undefined&&!['roster','registration'].includes(p.source)||p.fillVersion!==undefined&&(!Number.isInteger(p.fillVersion)||p.fillVersion<0))throw Error();return {...p,fillVersion:p.fillVersion??0,source:p.source??'roster'};}catch{throw new DomainError('填写凭证已失效，请重新核对填写信息',401);}
}
