import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
export interface Queryable { query<T=any>(sql:string,params?:any[]):Promise<T[]>; }
export interface Database extends Queryable { transaction<T>(fn:(tx:Queryable)=>Promise<T>):Promise<T>; close():Promise<void>; }
export async function connectDatabase(url:string|undefined,directory:string):Promise<Database>{
  if(url){
    const pool=new pg.Pool({connectionString:url,max:10});
    return {query:async(sql,params)=>(await pool.query(sql,params)).rows,transaction:async fn=>{const c=await pool.connect();try{await c.query('BEGIN');const result=await fn({query:async(sql,params)=>(await c.query(sql,params)).rows});await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}},close:()=>pool.end()};
  }
  const p=await PGlite.create(directory,{relaxedDurability:false});
  return {query:async<T>(sql:string,params?:any[]) => (await p.query<T>(sql,params)).rows,transaction:async fn=>{const result=await p.transaction(tx=>fn({query:async<T>(sql:string,params?:any[])=>(await tx.query<T>(sql,params)).rows}));await p.syncToFs();return result;},close:()=>p.close()};
}
export async function migrate(db:Database){
  const ddl=`
  CREATE TABLE IF NOT EXISTS admins(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE);
  ALTER TABLE admins ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
  CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admins(id), csrf TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL);
  CREATE TABLE IF NOT EXISTS employees(id TEXT PRIMARY KEY, employee_no TEXT NOT NULL UNIQUE, name TEXT NOT NULL, department TEXT NOT NULL, position TEXT NOT NULL DEFAULT '', joined_at TEXT NOT NULL DEFAULT '', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS questionnaires(id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL CHECK(mode IN ('named','anonymous')), questions JSONB NOT NULL, requires_signature BOOLEAN NOT NULL DEFAULT FALSE, consent_text TEXT NOT NULL DEFAULT '', source_id TEXT, version INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  ALTER TABLE questionnaires ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
  ALTER TABLE questionnaires ADD COLUMN IF NOT EXISTS deleted_by TEXT REFERENCES admins(id);
  CREATE TABLE IF NOT EXISTS survey_templates(id TEXT PRIMARY KEY, title TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL CHECK(mode IN ('named','anonymous')), questions JSONB NOT NULL, requires_signature BOOLEAN NOT NULL DEFAULT FALSE, consent_text TEXT NOT NULL DEFAULT '', source_id TEXT REFERENCES questionnaires(id), created_by TEXT NOT NULL REFERENCES admins(id), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS campaigns(id TEXT PRIMARY KEY, public_id TEXT NOT NULL UNIQUE, questionnaire_id TEXT NOT NULL UNIQUE REFERENCES questionnaires(id), title TEXT NOT NULL, description TEXT NOT NULL, mode TEXT NOT NULL, questions JSONB NOT NULL, consent_text TEXT NOT NULL, requires_signature BOOLEAN NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','closed')), deadline TIMESTAMPTZ, published_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS participants(campaign_id TEXT NOT NULL REFERENCES campaigns(id), employee_id TEXT NOT NULL REFERENCES employees(id), snapshot JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','submitted')), PRIMARY KEY(campaign_id,employee_id));
  ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS verify_identity BOOLEAN NOT NULL DEFAULT TRUE;
  CREATE TABLE IF NOT EXISTS registrations(campaign_id TEXT NOT NULL REFERENCES campaigns(id), employee_id TEXT NOT NULL, entry_key TEXT NOT NULL, snapshot JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','submitted')), fill_version INTEGER NOT NULL DEFAULT 0, refill_required BOOLEAN NOT NULL DEFAULT FALSE, refill_reason TEXT, PRIMARY KEY(campaign_id,employee_id), UNIQUE(campaign_id,entry_key));
  ALTER TABLE participants ADD COLUMN IF NOT EXISTS fill_version INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE participants ADD COLUMN IF NOT EXISTS refill_required BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE participants ADD COLUMN IF NOT EXISTS refill_reason TEXT;
  CREATE TABLE IF NOT EXISTS responses(id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES campaigns(id), mode TEXT NOT NULL CHECK(mode IN ('named','anonymous')), employee_id TEXT REFERENCES employees(id), answers JSONB NOT NULL, signature TEXT, submitted_at TIMESTAMPTZ, submitted_day DATE NOT NULL DEFAULT CURRENT_DATE, valid BOOLEAN NOT NULL DEFAULT TRUE, void_reason TEXT, void_admin TEXT REFERENCES admins(id), void_at TIMESTAMPTZ, CHECK((mode='anonymous' AND employee_id IS NULL AND signature IS NULL AND submitted_at IS NULL) OR (mode='named' AND employee_id IS NOT NULL AND submitted_at IS NOT NULL)));
  CREATE UNIQUE INDEX IF NOT EXISTS one_valid_named_response ON responses(campaign_id,employee_id) WHERE valid=TRUE AND mode='named';
  ALTER TABLE responses ADD COLUMN IF NOT EXISTS returned_for_refill BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE responses ADD COLUMN IF NOT EXISTS registration_id TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_valid_registered_response ON responses(campaign_id,registration_id) WHERE valid=TRUE AND mode='named';
  CREATE INDEX IF NOT EXISTS responses_campaign ON responses(campaign_id);
  CREATE TABLE IF NOT EXISTS corrections(id TEXT PRIMARY KEY, response_id TEXT NOT NULL REFERENCES responses(id), content TEXT NOT NULL, reason TEXT NOT NULL, admin_id TEXT NOT NULL REFERENCES admins(id), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS export_jobs(id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES campaigns(id), admin_id TEXT NOT NULL REFERENCES admins(id), format TEXT NOT NULL CHECK(format IN ('xlsx','pdf_zip','pdf','participants')), response_id TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','completed','failed')), progress INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, file_name TEXT, error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), completed_at TIMESTAMPTZ);
  ALTER TABLE export_jobs ADD COLUMN IF NOT EXISTS participant_status TEXT NOT NULL DEFAULT 'all';
  CREATE TABLE IF NOT EXISTS audit_events(id TEXT PRIMARY KEY, admin_id TEXT REFERENCES admins(id), action TEXT NOT NULL, object_id TEXT, detail TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  `;
  // pg supports a multi-statement migration; the application never interpolates user values into it.
  for(const statement of ddl.split(';').filter(s=>s.trim()))await db.query(statement);
  const [identityConstraint]=await db.query("SELECT 1 FROM pg_constraint WHERE conrelid='responses'::regclass AND conname='responses_identity_guard'");
  if(!identityConstraint)await db.transaction(async tx=>{
    await tx.query('ALTER TABLE responses DROP CONSTRAINT IF EXISTS responses_check');
    await tx.query("ALTER TABLE responses ADD CONSTRAINT responses_identity_guard CHECK((mode='anonymous' AND employee_id IS NULL AND registration_id IS NULL AND signature IS NULL AND submitted_at IS NULL) OR (mode='named' AND submitted_at IS NOT NULL AND ((employee_id IS NOT NULL AND registration_id IS NULL) OR (employee_id IS NULL AND registration_id IS NOT NULL))))");
    await tx.query('ALTER TABLE responses ADD CONSTRAINT responses_registration_fkey FOREIGN KEY(campaign_id,registration_id) REFERENCES registrations(campaign_id,employee_id)');
  });
  await db.query("UPDATE export_jobs SET status='failed',error='服务重新启动，请重试导出' WHERE status='running'");
}
