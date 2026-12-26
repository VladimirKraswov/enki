// Public search in the installed Enki Chromium, not the user's tabs/profile.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {createRequire} from 'node:module';

export function resultLink(raw){
  try{
    let url=new URL(raw);
    if(url.hostname==='www.bing.com'&&url.pathname==='/ck/a'){
      const target=url.searchParams.get('u');
      if(!target?.startsWith('a1')||target.length>8192)return;
      url=new URL(Buffer.from(target.slice(2),'base64url').toString('utf8'));
    }
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.href.length>4096||url.hostname==='www.bing.com')return;
    return url.href;
  }catch{return undefined;}
}
export function browserResults(rows,count){
  const links=new Set(),results=[];
  for(const row of rows){
    const url=resultLink(row.url),title=typeof row.title==='string'?row.title.trim().slice(0,512):'';
    if(!url||!title||links.has(url))continue;
    links.add(url);results.push({title,url,snippet:String(row.snippet??'').slice(0,2000)});
    if(results.length>=count)break;
  }
  return results;
}
function browserRoot(){
  if(process.env.ENKI_PROFILE_DIR)return path.join(process.env.ENKI_PROFILE_DIR,'browser-runtime');
  const root=path.resolve(import.meta.dirname,'../../browser-runtime');
  if(process.platform==='win32'&&!fs.existsSync(path.join(root,'current','package.json')))return path.join(os.homedir(),'.enki','browser-runtime');
  return root;
}
export async function browserSearch(query,count,signal,{root=browserRoot()}={}){
  signal.throwIfAborted();
  const support=path.join(root,'current');
  if(!fs.existsSync(path.join(support,'package.json')))throw Error('browser_unavailable');
  process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'browsers');
  const {chromium}=createRequire(path.join(support,'package.json'))('playwright');
  let browser,context;
  const close=()=>{if(browser)void browser.close().catch(()=>{});};
  signal.addEventListener('abort',close,{once:true});
  try{
    browser=await chromium.launch({headless:true,chromiumSandbox:true,timeout:8000});
    signal.throwIfAborted();context=await browser.newContext({acceptDownloads:false,serviceWorkers:'block'});
    // Search only, no target-page fetches, credentials, downloads or arbitrary navigations.
    await context.route('**/*',route=>{
      const u=new URL(route.request().url());
      return u.protocol==='https:'&&(u.hostname==='www.bing.com'||(!route.request().isNavigationRequest()&&['r.bing.com','th.bing.com','vcf.bing.com'].includes(u.hostname)))&&['document','script','stylesheet','xhr','fetch','image','font','other'].includes(route.request().resourceType())?route.continue():route.abort();
    });
    const page=await context.newPage();
    const url=new URL('https://www.bing.com/search');url.searchParams.set('q',query);
    const response=await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:8000});
    if(!response)throw Error('invalid_response');
    if(response.status()>=400)throw Error('http_'+response.status());
    if(new URL(page.url()).pathname!=='/search')throw Error('browser_challenge');
    const entries=page.locator('li.b_algo h2 a');
    try{await entries.first().waitFor({state:'attached',timeout:3500});}catch{throw Error('browser_no_verified_results');}
    if(/captcha|sign in|verify you are human/i.test(await page.title())||await page.locator('form[action*="captcha"],iframe[src*="captcha"],#b_captcha').count())throw Error('browser_challenge');
    const rows=await page.locator('li.b_algo').evaluateAll(nodes=>nodes.slice(0,30).map(n=>({title:n.querySelector('h2 a')?.textContent?.slice(0,512),url:n.querySelector('h2 a')?.href?.slice(0,8192),snippet:n.querySelector('.b_caption p')?.textContent?.slice(0,2000)})));
    signal.throwIfAborted();const results=browserResults(rows,count);
    if(!results.length)throw Error('browser_no_verified_results');
    return results;
  }finally{signal.removeEventListener('abort',close);if(context)await context.close().catch(()=>{});if(browser)await browser.close().catch(()=>{});}
}
