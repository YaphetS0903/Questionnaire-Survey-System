import 'dotenv/config';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { connectDatabase, migrate } from './db.js';
import { createApp } from './app.js';
import { randomToken } from './auth.js';

const rootDir=process.cwd(),isProd=process.env.NODE_ENV==='production',dataDir=path.resolve(process.env.DATA_DIR??'.data');
await mkdir(dataDir,{recursive:true,mode:0o700});
const secretsPath=path.join(dataDir,'runtime-secrets.json');let saved:{secret:string;adminPassword:string};
try{saved=JSON.parse(await readFile(secretsPath,'utf8'));}catch{saved={secret:randomToken(),adminPassword:randomToken()};await writeFile(secretsPath,JSON.stringify(saved),{mode:0o600});}
if(isProd&&(!process.env.DATABASE_URL||!process.env.SESSION_SECRET||!process.env.ADMIN_PASSWORD))throw new Error('生产环境必须配置DATABASE_URL、SESSION_SECRET和ADMIN_PASSWORD');
if(process.env.SESSION_COOKIE_SECURE!==undefined&&!['true','false'].includes(process.env.SESSION_COOKIE_SECURE))throw new Error('SESSION_COOKIE_SECURE只能配置true或false');
const adminUsername=process.env.ADMIN_USERNAME??'admin',adminPassword=process.env.ADMIN_PASSWORD||saved.adminPassword;
if(adminPassword.length<12)throw new Error('管理员密码至少12个字符');
const db=await connectDatabase(process.env.DATABASE_URL||undefined,path.join(dataDir,'database'));await migrate(db);
const server=await createApp(db,{rootDir,dataDir,secret:process.env.SESSION_SECRET||saved.secret,adminUsername,adminPassword,publicOrigin:process.env.PUBLIC_ORIGIN??'http://127.0.0.1:5173,http://127.0.0.1:3001',isProd,trustProxy:process.env.TRUST_PROXY==='1',secureCookies:process.env.SESSION_COOKIE_SECURE===undefined?isProd:process.env.SESSION_COOKIE_SECURE==='true',fontPath:path.resolve(process.env.PDF_FONT_PATH??'assets/fonts/NotoSansCJKsc-Regular.otf')});
if(!isProd&&server.initialAdminCreated){const secretDir=path.join(rootDir,'.secrets');await mkdir(secretDir,{recursive:true,mode:0o700});const access=path.join(secretDir,'admin-access.txt');await writeFile(access,`本地管理账号：${adminUsername}\n本地初始密码：${adminPassword}\n修改密码后以新密码为准。仅用于本地开发，生产环境应设置独立密码。\n`,{mode:0o600});await chmod(access,0o600);}
const port=Number(process.env.PORT??3001),host=process.env.HOST??'127.0.0.1';
const listener=server.app.listen(port,host,()=>console.log(`Survey server: http://${host}:${port}`));
let stopping=false;const stop=()=>{if(stopping)return;stopping=true;listener.close(()=>void server.close().then(()=>process.exit(0)));};process.on('SIGINT',stop);process.on('SIGTERM',stop);
