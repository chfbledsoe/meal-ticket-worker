const { chromium } = require('playwright');
const fs = require('fs'), assert = require('node:assert/strict');
const B='http://localhost:8787', D='/tmp/claude-0/s/561064084241/scratchpad/';
(async()=>{
  const call=async(m,p,b,pin)=>(await fetch(B+p,{method:m,headers:{'content-type':'application/json','x-staff-pin':pin||''},body:b?JSON.stringify(b):undefined})).json();
  const today=new Date().toLocaleDateString('en-CA',{timeZone:'America/New_York'});
  const g=await call('POST','/api/groups',{name:'Cam',headcount:1,meals:[{date:today,meal:'Lunch',location:'Terrace Dining'}],roster:[{name:'Cam Test'}]},'9999');
  const id=g.tickets[0].id; fs.writeFileSync(D+'url.txt',B+'/t/'+id);
  require('child_process').execSync(`python3 - <<'PY'
import sys
sys.path.insert(0,'/home/claude/v2')
PY`);
  // render QR with node qrcode-generator -> PNG via PIL
  const qrcode=require('/home/claude/v2/node_modules/qrcode-generator');
  const q=qrcode(0,'M'); q.addData(B+'/t/'+id); q.make(); const n=q.getModuleCount();
  fs.writeFileSync(D+'m.json',JSON.stringify({n,rows:Array.from({length:n},(_,r)=>Array.from({length:n},(_,c)=>q.isDark(r,c)?1:0).join(''))}));
  require('child_process').execSync(`python3 -c "
import json
from PIL import Image
m=json.load(open('${D}m.json'));n=m['n'];k=12;mg=4
im=Image.new('RGB',((n+2*mg)*k,(n+2*mg)*k),'white')
px=im.load()
for r,row in enumerate(m['rows']):
  for c,ch in enumerate(row):
    if ch=='1':
      for y in range(k):
        for x in range(k): px[(c+mg)*k+x,(r+mg)*k+y]=(0,0,0)
im=im.resize((640,480)) if False else im.crop((0,0,im.width,im.height))
bg=Image.new('RGB',(640,480),(200,200,200)); im=im.resize((400,400)); bg.paste(im,(120,40))
import io
buf=b''
for i in range(30):
  b=io.BytesIO(); bg.save(b,'JPEG',quality=85); buf+=b.getvalue()
open('${D}cam.mjpeg','wb').write(buf)"`);
  const browser=await chromium.launch({args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--use-file-for-fake-video-capture='+D+'cam.mjpeg']});
  const ctx=await browser.newContext({permissions:['camera'],viewport:{width:390,height:844}});
  const p=await ctx.newPage(); const errs=[]; p.on('pageerror',e=>errs.push(e.message));
  await p.goto(B+'/'); await p.fill('#pinInput','9999'); await p.click('#loginForm button');
  await p.waitForSelector('#appView:not(.hidden)');
  await p.selectOption('#stRoom','Terrace Dining'); await p.selectOption('#stMeal','Lunch');
  await p.click('#camBtn');
  await p.waitForSelector('#result.ok',{timeout:15000});
  console.log('camera scan OK:', (await p.textContent('#result')).replace(/\s+/g,' ').slice(0,120));
  await p.screenshot({path:D+'shots/12-cam.png'});
  console.log(errs.length?errs:'no page errors'); await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
