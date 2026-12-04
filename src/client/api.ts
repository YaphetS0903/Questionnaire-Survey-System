let csrf='';
export const setCsrf=(value:string)=>{csrf=value;};
export async function api<T=any>(url:string,options:RequestInit={}):Promise<T>{
  const headers=new Headers(options.headers);if(options.body&&typeof options.body==='string')headers.set('Content-Type','application/json');if(csrf)headers.set('X-CSRF-Token',csrf);
  const response=await fetch('/api'+url,{...options,headers,credentials:'same-origin'});
  const result=await response.json().catch(()=>({error:'服务返回内容无效'}));
  if(!response.ok){if(response.status===401&&url.startsWith('/admin')&&!url.endsWith('/login'))window.dispatchEvent(new Event('session-expired'));throw new Error(result.error??'操作未完成');}return result;
}
export const post=(url:string,data:unknown={})=>api(url,{method:'POST',body:JSON.stringify(data)});
export const dateText=(value:unknown)=>value?new Date(String(value)).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'未设置';
export const dayText=(value:unknown)=>value?new Date(String(value)).toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai'}):'—';
