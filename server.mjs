import http from 'node:http';
import net from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chromium } from '/app/node_modules/playwright/index.mjs';

const publicOrigin=new URL(process.env.PUBLIC_ORIGIN||'http://127.0.0.1:8933').origin;
const apiToken=process.env.MCP_AUTH_TOKEN;
if(!apiToken||apiToken.length<32)throw new Error('Set MCP_AUTH_TOKEN to a random secret of at least 32 characters');
const proxyOptions=process.env.BROWSER_PROXY?{proxy:{server:process.env.BROWSER_PROXY,bypass:'<-loopback>'}}:{};
function authorized(req){const a=Buffer.from(req.headers.authorization||''),b=Buffer.from('Bearer '+apiToken);return a.length===b.length&&timingSafeEqual(a,b);}
const sessions = new Map();
const links=new Map();
const linkTTL=30*60_000;
const linkBase=publicOrigin+'/browser-files/';
function pruneLinks(){for(const [k,v] of links)if(v.expires<=Date.now())links.delete(k);}
function makeLink(buf,name,mime='application/octet-stream'){pruneLinks();let total=0;for(const v of links.values())total+=v.buf.length;if(links.size>=64||total+buf.length>64*1024*1024)throw new Error('Temporary link quota reached');const key=randomBytes(32).toString('hex');const expires=Date.now()+linkTTL;links.set(key,{buf,name,mime,expires});return {url:linkBase+key,expiresAt:new Date(expires).toISOString()};}
setInterval(pruneLinks,30000).unref();
const maxFile=8*1024*1024, maxTotal=32*1024*1024;
const profileDir=process.env.PROFILE_DIR||'/tmp/browser-pool-profiles';
await fs.mkdir(profileDir,{recursive:true,mode:0o700});
function filename(n){if(typeof n!=='string'|| !/^[\w .()-]{1,120}$/.test(n)||n==='.'||n==='..') throw new Error('Invalid filename');return n;}
function locator(page,step){return step.selector?page.locator(step.selector):page.getByRole(step.role,{name:step.name,exact:true});}
async function put(session,name,buf){name=filename(name);if(buf.length>maxFile)throw new Error('File exceeds 8 MiB');let total=0;for(const [k,v] of session.files)if(k!==name)total+=v.length;if(total+buf.length>maxTotal||(!session.files.has(name)&&session.files.size>=32))throw new Error('Session file quota exceeded');session.files.set(name,buf);return {name,bytes:buf.length};}

const ttl = 15 * 60_000;
const maxSessions = Math.max(1,Math.min(4,Number(process.env.MAX_SESSIONS)||1));
let browserPromise;
let opening = 0;
const controlLinks=new Map();
const controlBase=publicOrigin+'/browser-control/';
const controlTTL=900000;
let displayCounter=100+Math.floor(Math.random()*500);
function delay(ms){return new Promise(r=>setTimeout(r,ms));}
function proc(cmd,args){const p=spawn(cmd,args,{stdio:['ignore','pipe','pipe']});p.stdout.on('data',d=>console.log(cmd,String(d).trim()));p.stderr.on('data',d=>console.error(cmd,String(d).trim()));p.on('error',e=>console.error(cmd,e.message));p.on('exit',(c,s)=>console.log(cmd,'exit',c,s));return p;}
async function readyPort(port,rfb=false){const deadline=Date.now()+20000;while(Date.now()<deadline){if(await new Promise(resolve=>{const c=net.connect(port,'127.0.0.1');let done=false;const finish=v=>{if(done)return;done=true;c.destroy();resolve(v)};c.setTimeout(800,()=>finish(false));c.on('error',()=>finish(false));c.on('close',()=>finish(false));c.on('connect',()=>{if(!rfb)finish(true)});c.on('data',d=>finish(d.toString().startsWith('RFB ')));}))return;await delay(200);}throw new Error('VNC startup timed out on '+port+(rfb?' (RFB)':''));}
function stopControl(session){const c=session.control;if(!c)return;clearTimeout(c.timer);controlLinks.delete(c.key);for(const socket of c.sockets)socket.destroy();c.vnc?.kill();c.ws?.kill();session.control=null;session.last=Date.now();}
async function dispose(session){stopControl(session);await session.context.close().catch(()=>{});await session.headed?.close().catch(()=>{});session.xvfb?.kill();if(session.auth)await fs.rm(session.auth,{recursive:true,force:true});}
async function startControl(session){
  if(session.control&&session.control.expires<=Date.now())stopControl(session);
  if(session.control)return {url:controlBase+session.control.key+'/',expiresAt:new Date(session.control.expires).toISOString()};
  if(!session.headed){
    const state=await session.context.storageState({indexedDB:true});
    const old=session.context;const urls=old.pages().map(p=>p.url());const active=old.pages().indexOf(session.page);
    const display=++displayCounter;const auth=await fs.mkdtemp('/tmp/pool-xauth-');const authFile=path.join(auth,'authority');await fs.writeFile(authFile,'',{mode:0o600});execFileSync('xauth',['-f',authFile,'add',':'+display,'.',randomBytes(16).toString('hex')]);const xvfb=proc('Xvfb',[':'+display,'-screen','0','1280x800x24','-nolisten','tcp','-auth',authFile]);
    let headed,context;
    try{
      for(let i=0;i<40;i++){try{await fs.stat('/tmp/.X11-unix/X'+display);break;}catch{await delay(100);}}
      headed=await chromium.launch({headless:false,channel:'chromium',env:{...process.env,DISPLAY:':'+display,XAUTHORITY:authFile},...proxyOptions,args:['--disable-quic','--disable-gpu','--disable-extensions','--window-size=1280,800','--kiosk','--no-first-run']});
      context=await headed.newContext({acceptDownloads:true,serviceWorkers:'block',storageState:state,viewport:null});
      await context.route('**/*',route=>{try{publicUrl(route.request().url());}catch{return route.abort();}return route.continue();});
      const pages=[];for(const url of urls){const p=await context.newPage();pages.push(p);if(url!=='about:blank')await p.goto(publicUrl(url),{waitUntil:'domcontentloaded',timeout:8500}).catch(()=>{});}
      session.context=context;session.headed=headed;session.xvfb=xvfb;session.display=display;session.auth=auth;session.authFile=authFile;session.crashed=new WeakSet();pages.forEach(p=>trackPage(session,p));session.page=pages[active]||pages[0];await session.page.bringToFront();await old.close();
    }catch(e){await context?.close().catch(()=>{});await headed?.close().catch(()=>{});xvfb.kill();await fs.rm(auth,{recursive:true,force:true});throw e;}
  }
  const port=5900+session.display,wsport=6900+session.display;
  const vnc=proc('x11vnc',['-display',':'+session.display,'-auth',session.authFile,'-localhost','-rfbport',String(port),'-forever','-shared','-nopw','-noshm','-noxdamage','-noxfixes','-noxrecord','-nolookup','-threads','-rfbwait','2000','-nosel','-noclipboard','-noipv6','-wait','30']);
  let ws;
  try{await readyPort(port,true);ws=proc('websockify',['127.0.0.1:'+wsport,'127.0.0.1:'+port]);await readyPort(wsport);}catch(e){vnc.kill();ws?.kill();throw e;}
  const key=randomBytes(32).toString('hex'),expires=Date.now()+controlTTL;
  const c={key,expires,vnc,ws,wsport,sockets:new Set()};session.control=c;controlLinks.set(key,session);c.timer=setTimeout(()=>stopControl(session),controlTTL);c.timer.unref();vnc.once('exit',()=>{if(session.control===c)stopControl(session)});ws.once('exit',()=>{if(session.control===c)stopControl(session)});
  return {url:controlBase+key+'/',expiresAt:new Date(expires).toISOString(),seconds:900};
}
const tools = [
  ...['vnc_open','vnc_close','vnc_status'].map(name=>({name,description:{vnc_open:'Open a private HTTPS noVNC link for the user to control this session with mouse and keyboard for 15 minutes. Requires session token. First use migrates tabs and cookies/localStorage/IndexedDB to a dedicated graphical browser, reloading pages; unsaved form state may be lost. Returns url, expiresAt. Share only the control URL with the intended user; never share session or profile token. Automatic page_batch actions pause during manual control. Call vnc_close to resume; do not use automated input while the user is in control.',vnc_close:'Immediately revoke this session noVNC link, disconnect its viewer and resume automated page_batch actions in the same graphical browser. Does not close browser or discard tabs. Requires session token.',vnc_status:'Check whether the session manual control link is active and its absolute expiry time. Requires session token. Does not extend expiry.'}[name],inputSchema:{type:'object',properties:{token:{type:'string'}},required:['token']}})),
  {name:'session_open', description:'Create an isolated browser session. Keep the token private and reuse it across calls.', inputSchema:{type:'object',properties:{profile:{type:'string',description:'Optional secret 32-character profile key for restoring saved login state'}}}},
  {name:'session_close', description:'Close your session and release its memory.', inputSchema:{type:'object',properties:{token:{type:'string'}},required:['token']}},
  {name:'page_batch', description:'Run actions on your session in order. Actions: goto, inspect, click, fill, press, read, update_tab, new_tab, list_tabs, close_tab, screenshot, evaluate(script), wait(selector or ms), scroll(x,y), upload(selector,filename), download(selector or role/name), file_list, file_get(filename,offset,length), file_put(filename,data base64), file_delete(filename), profile_save, profile_delete, file_link(filename), link_revoke(url). Screenshots automatically include a temporary HTTPS link valid for 30 minutes. file_link creates a temporary download URL for session files. File limit 8 MiB, total 32 MiB. profile_save returns a secret key. Keep it private. Use exact accessible labels from inspect. Sessions keep cookies, storage and tabs until closed or idle for 15 minutes.', inputSchema:{type:'object',properties:{token:{type:'string'},actions:{type:'array',minItems:1,maxItems:8,items:{type:'object',properties:{op:{enum:['goto','inspect','click','fill','press','read','update_tab','new_tab','list_tabs','close_tab','screenshot','evaluate','wait','scroll','upload','download','file_list','file_get','file_put','file_delete','profile_save','profile_delete','file_link','link_revoke']},url:{type:'string'},role:{enum:['button','link','textbox','searchbox','combobox','checkbox','tab','menuitem']},name:{type:'string'},value:{type:'string'},key:{type:'string'},selector:{type:'string'},index:{type:'integer'},filename:{type:'string'},data:{type:'string'},script:{type:'string'},ms:{type:'integer'},x:{type:'integer'},y:{type:'integer'},offset:{type:'integer'},length:{type:'integer'},fullPage:{type:'boolean'}},required:['op'],additionalProperties:false}}},required:['token','actions']}},
];

function browser() {
  browserPromise ??= chromium.launch({
    headless:true, channel:"chromium",
    ...proxyOptions,
    args:['--disable-quic','--disable-gpu','--disable-extensions'],
  }).then(instance => {
    instance.on('disconnected', () => { browserPromise = undefined; for(const [key,session] of sessions){if(!session.headed){sessions.delete(key);void dispose(session).catch(()=>{});}} });
    return instance;
  }).catch(error => { browserPromise = undefined; throw error; });
  return browserPromise;
}

function publicUrl(input) {
  const url = new URL(input);
  const host = url.hostname;
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password ||
      !host.includes('.') || /^\d/.test(host.split('.').at(-1)) ||
      /\.(localhost|local|internal|test|invalid|lan|home|onion)$/i.test(host.replace(/\.$/, ''))) {
    throw new Error('Use an HTTP(S) URL with a public domain.');
  }
  return url.href;
}

function trackPage(session,page){
  page.on('crash',()=>{session.crashed.add(page);});
  return page;
}
async function trackedPage(session){return trackPage(session,await session.context.newPage());}
async function action(session, step) {
  const page = session.page;
  switch (step.op) {
    case 'file_link': {const name=filename(step.filename),buf=session.files.get(name);if(!buf)throw new Error('File not found');const link=makeLink(buf,name);session.links.add(link.url.slice(linkBase.length));return {...link,name,bytes:buf.length};}
    case 'link_revoke': {const url=String(step.url||'');if(!url.startsWith(linkBase))throw new Error('Invalid link');const key=url.slice(linkBase.length);if(!/^[a-f0-9]{64}$/.test(key)||!session.links.has(key))throw new Error('Link not owned by session');session.links.delete(key);return {revoked:links.delete(key)};}
    case 'screenshot': {
      const buf=await page.screenshot({type:'jpeg',quality:65,fullPage:!!step.fullPage,timeout:5000});
      if(buf.length>maxFile)throw new Error('Screenshot too large');
      const info=await put(session,step.filename||'screenshot.jpg',buf);
      const link=makeLink(buf,info.name,'image/jpeg');session.links.add(link.url.slice(linkBase.length));return {...info,...link,image:buf.length<=512000?buf.toString('base64'):undefined,mimeType:'image/jpeg'};
    }
    case 'evaluate': {
      if(typeof step.script!=='string'||step.script.length>8000)throw new Error('Provide JavaScript up to 8000 characters');
      let timer;try{
        const result=await Promise.race([page.evaluate(step.script),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Evaluation timed out')),3000);})]);
        return {value:JSON.stringify(result??null).slice(0,20000)};
      }catch(e){if(e.message==='Evaluation timed out'){await page.close({runBeforeUnload:false}).catch(()=>{});session.page=await trackedPage(session);}throw e;}finally{clearTimeout(timer);}
    }
    case 'wait': if(step.selector)await page.locator(step.selector).first().waitFor({timeout:Math.min(8000,Math.max(1,step.ms||5000))});else await page.waitForTimeout(Math.min(8000,Math.max(0,step.ms||1000)));return {ready:true};
    case 'scroll': await page.mouse.wheel(Math.max(-5000,Math.min(5000,step.x||0)),Math.max(-5000,Math.min(5000,step.y??600)));return {scrolled:true};
    case 'file_list': return [...session.files].map(([name,b])=>({name,bytes:b.length}));
    case 'file_put': {
      if(typeof step.data!=='string'||step.data.length>Math.ceil(maxFile/3)*4||!/^[A-Za-z0-9+/]*={0,2}$/.test(step.data))throw new Error('Provide valid base64');
      return put(session,step.filename,Buffer.from(step.data,'base64'));
    }
    case 'file_get': {
      const b=session.files.get(filename(step.filename));if(!b)throw new Error('File not found');
      const offset=Math.min(b.length,Math.max(0,step.offset||0)),end=Math.min(b.length,offset+Math.min(65536,Math.max(1,step.length||32768)));
      return {filename:step.filename,bytes:b.length,offset,nextOffset:end<b.length?end:null,data:b.subarray(offset,end).toString('base64')};
    }
    case 'file_delete': return {deleted:session.files.delete(filename(step.filename))};
    case 'upload': {
      const name=filename(step.filename),buffer=session.files.get(name);if(!buffer)throw new Error('File not found');
      await page.locator(step.selector||'input[type=file]').setInputFiles({name,mimeType:'application/octet-stream',buffer},{timeout:5000});return {uploaded:name,bytes:buffer.length};
    }
    case 'download': {
      const [d]=await Promise.all([page.waitForEvent('download',{timeout:8000}),locator(page,step).click({timeout:5000})]);
      const name=filename(step.filename||d.suggestedFilename().replace(/[^\w .()-]/g,'_'));
      const stream=await d.createReadStream();let chunks=[],size=0;
      try{for await(const chunk of stream){size+=chunk.length;if(size>maxFile){await d.cancel();throw new Error('Download exceeds 8 MiB');}chunks.push(chunk);}return await put(session,name,Buffer.concat(chunks));}finally{await d.delete().catch(()=>{});}
    }
    case 'profile_save': {
      const key=session.profile||randomBytes(24).toString('base64url');
      const state=JSON.stringify(await session.context.storageState({indexedDB:true}));
      if(Buffer.byteLength(state)>16*1024*1024)throw new Error('Profile exceeds 16 MiB');
      const files=await fs.readdir(profileDir);if(!session.profile&&files.length>=20)throw new Error('Profile quota exceeded');
      await fs.writeFile(path.join(profileDir,key),state,{mode:0o600});session.profile=key;return {profile:key};
    }
    case 'profile_delete': if(session.profile){await fs.rm(path.join(profileDir,session.profile),{force:true});session.profile=null;}return {deleted:true};
    case 'goto':
      await page.goto(publicUrl(step.url), {waitUntil:'domcontentloaded',timeout:8500});
      return {url:page.url(),title:await page.title()};
    case 'inspect': return {url:page.url(), snapshot:(await page.locator('body').ariaSnapshot({timeout:4000})).slice(0,10000)};
    case 'read': return (await page.locator(step.selector || 'body').innerText({timeout:4000})).slice(0,5000);
    case 'click':
    case 'fill':
    case 'press': {
      if(step.op==='click'&&Number.isFinite(step.x)&&Number.isFinite(step.y)){await page.mouse.click(step.x,step.y);return {url:page.url()};}
      if (!step.selector&&(!step.role || typeof step.name !== 'string')) throw new Error('Provide selector or exact role and name.');
      const item = locator(page,step);
      if (step.op === 'click') await item.click({timeout:4000});
      if (step.op === 'fill') await item.fill(step.value,{timeout:4000});
      if (step.op === 'press') await item.press(step.key,{timeout:4000});
      return {url:page.url()};
    }
    case 'list_tabs':
      return {tabs:session.context.pages().map((p,index)=>({index,url:p.url(),active:p===session.page,crashed:session.crashed.has(p)}))};
    case 'close_tab': {
      const tabs=session.context.pages();
      const tab=tabs[step.index??tabs.indexOf(session.page)];
      if(!tab)throw new Error('Tab index unavailable.');
      if(tab===session.page)session.page=tabs.find(p=>p!==tab&&!session.crashed.has(p))||await trackedPage(session);
      await tab.close({runBeforeUnload:false});
      return {closed:true,index:session.context.pages().indexOf(session.page)};
    }
    case 'new_tab':
      if (session.context.pages().length >= 3) throw new Error('Session tab limit reached.');
      session.page = await trackedPage(session);
      if(step.url)await session.page.goto(publicUrl(step.url),{waitUntil:'domcontentloaded',timeout:8500});
      return {index:session.context.pages().indexOf(session.page)};
    case 'update_tab': {
      const tab = session.context.pages()[step.index];
      if (!tab) throw new Error('Tab index unavailable.');
      session.page = tab;
      return {index:step.index,url:tab.url()};
    }
    default: throw new Error('Unknown action.');
  }
}

async function run(name,args) {
  if (name === 'session_open') {
    if (sessions.size + opening >= maxSessions) throw new Error('Browser session limit reached.');
    opening++;
    let context;
    try {
      let storageState;
      if(args.profile){if(!/^[A-Za-z0-9_-]{32}$/.test(args.profile))throw new Error('Invalid profile key');storageState=JSON.parse(await fs.readFile(path.join(profileDir,args.profile),'utf8'));}
      context = await (await browser()).newContext({acceptDownloads:true,serviceWorkers:'block',storageState});
      await context.route('**/*', route => {
        try { publicUrl(route.request().url()); } catch { return route.abort(); }
        return route.continue();
      });
      const page = await context.newPage();
      const token = randomBytes(24).toString('base64url');
      const session={context,page,last:Date.now(),busy:false,files:new Map(),links:new Set(),crashed:new WeakSet(),profile:args.profile||null};trackPage(session,page);sessions.set(token,session);
      return {token,idleTimeoutSeconds:ttl/1000,maxTabs:3};
    } catch (error) {
      await context?.close().catch(()=>{});
      throw error;
    } finally { opening--; }
  }
  const session = sessions.get(args.token);
  if (!session) throw new Error('Unknown or expired session.');
  if (session.busy) throw new Error('Session is already processing a request.');
  session.busy = true;
  try {
    if (name === 'session_close') {
      sessions.delete(args.token);
      await dispose(session);
      return {closed:true};
    }
    if(name==='vnc_open')return await startControl(session);
    if(name==='vnc_close'){stopControl(session);return {closed:true};}
    if(name==='vnc_status')return {active:!!session.control,expiresAt:session.control?new Date(session.control.expires).toISOString():null};
    if(session.control)throw new Error('Manual control active; call vnc_close first.');
    if (!Array.isArray(args.actions) || args.actions.length < 1 || args.actions.length > 8) throw new Error('Supply 1–8 actions.');
    const results=[];
    const deadline=Date.now()+14000;
    for (const step of args.actions) {
      if (Date.now() > deadline) return {results, stopped:'Batch time budget reached.'};
      try {
        if(session.crashed.has(session.page)&&!['list_tabs','close_tab','update_tab','new_tab','profile_save','profile_delete'].includes(step.op)){
          const old=session.page, url=old.url();
          session.page=session.context.pages().find(p=>p!==old&&!session.crashed.has(p))||await trackedPage(session);
          await old.close().catch(()=>{});
          if(session.page.url()==='about:blank'&&url!=='about:blank'&&step.op!=='goto')await session.page.goto(publicUrl(url),{waitUntil:'domcontentloaded',timeout:8500});
        }
        results.push(await action(session,step));
      }
      catch (error) { return {results, failedAt:results.length, error:error.message.slice(0,400)}; }
    }
    return {results};
  } finally {session.last=Date.now();session.busy=false;}
}

setInterval(() => {
  for (const [token,session] of sessions) {
    if (!session.busy && !session.control && Date.now()-session.last > ttl) {
      sessions.delete(token);
      void dispose(session).catch(()=>{});
    }
  }
}, 30000).unref();

const server=http.createServer(async (req,res)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;
  const matchControl=/^\/browser-control\/([a-f0-9]{64})\/(.*)$/.exec(pathname);
  if(matchControl){
    const session=controlLinks.get(matchControl[1]);const c=session?.control;
    if(!c||c.expires<=Date.now()){res.writeHead(404,{'Cache-Control':'no-store'}).end();return;}
    if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405).end();return;}
    const headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' "+publicOrigin.replace(/^http/,'ws')+"; img-src 'self' data:; frame-ancestors 'none'"};
    const asset=matchControl[2];
    if(!asset){res.writeHead(200,{...headers,'Content-Type':'text/html; charset=utf-8'});res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Browser control</title><style>body{margin:0;background:#111;color:white;font:16px sans-serif}#screen{height:92vh}#status{padding:10px}</style><div id="status">Connecting...</div><div id="screen"></div><script type="module">import RFB from "./core/rfb.js";const r=new RFB(document.getElementById("screen"),(location.protocol==="https:"?"wss://":"ws://")+location.host+location.pathname+"ws");r.scaleViewport=true;r.addEventListener("connect",()=>statusText("Connected • 15-minute link"));r.addEventListener("disconnect",()=>statusText("Disconnected"));function statusText(t){document.getElementById("status").textContent=t}</script>');return;}
    if(!/^(core|vendor)\/[a-zA-Z0-9_./-]+\.js$/.test(asset)||asset.includes('..')){res.writeHead(404).end();return;}
    try{const b=await fs.readFile(path.join('/usr/share/novnc',asset));res.writeHead(200,{...headers,'Content-Type':'application/javascript'});res.end(b);}catch{res.writeHead(404).end();}return;
  }
  if(req.method==='GET'||req.method==='HEAD'){
    const match=/^\/browser-files\/([a-f0-9]{64})$/.exec(new URL(req.url,'http://localhost').pathname);
    const item=match&&links.get(match[1]);
    if(!item||item.expires<=Date.now()){if(match)links.delete(match[1]);res.writeHead(404,{'Cache-Control':'no-store'}).end();return;}
    res.writeHead(200,{'Content-Type':item.mime,'Content-Length':item.buf.length,'Content-Disposition':(item.mime==='image/jpeg'?'inline':'attachment')+'; filename="'+item.name+'"','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox",'Referrer-Policy':'no-referrer'});
    res.end(req.method==='HEAD'?undefined:item.buf);return;
  }
  if (req.url!== '/mcp' || req.method!== 'POST') {res.writeHead(405).end();return;}
  if(!authorized(req)){res.writeHead(401,{'WWW-Authenticate':'Bearer','Cache-Control':'no-store'}).end();return;}
  let raw='';
  try {
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length>12000000) {res.writeHead(413).end();return;}
    }
    const message=JSON.parse(raw);
    if (!Object.hasOwn(message,'id')) {res.writeHead(202).end();return;}
    const reply={jsonrpc:'2.0',id:message.id};
    switch (message.method) {
      case 'initialize': reply.result={protocolVersion:'2025-03-26',serverInfo:{name:'browser-pool',version:'1.4.0'},capabilities:{tools:{}}};break;
      case 'tools/list': reply.result={tools};break;
      case 'ping': reply.result={};break;
      case 'tools/call':
        try {
          if (!tools.some(t=>t.name===message.params?.name)) throw new Error('Unknown tool.');
          const value=await run(message.params.name,message.params.arguments??{});
          const images=[];for(const item of value.results||[]){if(item?.image){images.push({type:'image',data:item.image,mimeType:item.mimeType});delete item.image;}}reply.result={content:[{type:'text',text:JSON.stringify(value)},...images],...(value.error?{isError:true}:{})};
        } catch(error) {
          reply.result={isError:true,content:[{type:'text',text:error.message.slice(0,400)}]};
        }
        break;
      default: reply.error={code:-32601,message:'Method unavailable.'};
    }
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(reply));
  } catch {if (!res.headersSent) res.writeHead(400).end();}
});
server.on('upgrade',(req,socket,head)=>{
  const m=/^\/browser-control\/([a-f0-9]{64})\/ws$/.exec(req.url);const c=m&&controlLinks.get(m[1])?.control;
  if(!c||c.expires<=Date.now()||req.headers.origin!==publicOrigin||c.sockets.size){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;}
  const upstream=net.connect(c.wsport,'127.0.0.1');c.sockets.add(socket);
  const cleanup=()=>{c.sockets.delete(socket);socket.destroy();upstream.destroy();};socket.on('error',cleanup);socket.on('close',cleanup);upstream.on('error',cleanup);upstream.on('close',cleanup);
  upstream.on('connect',()=>{upstream.write('GET /websockify HTTP/1.1\r\n'+Object.entries(req.headers).map(([k,v])=>k+': '+v).join('\r\n')+'\r\n\r\n');if(head.length)upstream.write(head);socket.pipe(upstream).pipe(socket);});
});
server.listen(8933,'0.0.0.0');
