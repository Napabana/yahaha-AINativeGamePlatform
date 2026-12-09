const MOUNTAIN='a2543dec-846f-440b-a101-6029d7ee54c1', BIKE='df418895-9b6f-4d1d-9e6a-7f2e37a5e0ce';
const W=640,H=360,L=520,TAU=Math.PI*2;
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v)), mod=(x,m)=>((x%m)+m)%m;
const keys=['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Space'];
export const touchRegions=[{key:keys[0],x:16,y:309,w:45,h:39},{key:keys[1],x:65,y:309,w:45,h:39},{key:keys[3],x:480,y:309,w:44,h:39},{key:keys[4],x:528,y:309,w:44,h:39},{key:keys[2],x:576,y:309,w:48,h:39}];
function hash(n){const v=Math.sin(n*127.1+311.7)*43758.5453;return v-Math.floor(v);}
function poly(c,color,...p){c.fillStyle=color;c.beginPath();c.moveTo(p[0],p[1]);for(let i=2;i<p.length;i+=2)c.lineTo(p[i],p[i+1]);c.closePath();c.fill();}
function line(c,col,w,...p){c.strokeStyle=col;c.lineWidth=w;c.beginPath();c.moveTo(p[0],p[1]);for(let i=2;i<p.length;i+=2)c.lineTo(p[i],p[i+1]);c.stroke();}
function txt(c,s,x,y,size,color,align='left',font='sans-serif',weight=700){c.font=`${weight} ${size}px ${font}`;c.textAlign=align;c.textBaseline='alphabetic';c.fillStyle=color;c.fillText(s,x,y);}
function curve(s){let a=s/L*TAU;return 29*Math.cos(a+.55)+12*Math.cos(2*a+.9)+6*Math.sin(3*a-.75);}
function hill(s){let a=s/L*TAU;return 2.1*Math.sin(a-.4)+1.1*Math.sin(2*a+.48);}
const gateAt=[120,290], gateBox=[[-.35,.35],[.25,.8]];
const t=(c,s,x,y,n,col,al)=>txt(c,s,x,y,n,col,al,'monospace',700);

export function createGame({assets,modules}){
 const bike=modules['modules/garage.js']; const skin=bike.prepare(assets[BIKE]); const mountains=assets[MOUNTAIN];
 let tick,s,x,v,lean,cam,boost,cool,mask,status,seed,notice,noticeEnd,brake,controls,bots,puffs,prevSpace,drag,started;
 const pointers=new Map(), taps=new Set();
 function reset(n=27){seed=Number(n)||0;tick=s=x=v=lean=cam=boost=cool=mask=0;status='playing';notice='ready';noticeEnd=150;brake=drag=started=prevSpace=false;controls=[];puffs=[];pointers.clear();taps.clear();bots=[{s:29,x:-.55,v:1.23,h:'#ffd064'},{s:49,x:.53,v:1.31,h:'#c4a3ff'},{s:67,x:-.18,v:1.38,h:'#83e4ec'}].map((o,i)=>({...o,s:o.s+hash(seed+i)*5,phase:hash(seed*9+i)*TAU}));}
 function touch(id,px,py,phase='down'){
   if(phase==='up'||phase==='cancel'){pointers.delete(id);return;}
   const key=touchRegions.find(r=>px>=r.x&&px<r.x+r.w&&py>=r.y&&py<r.y+r.h)?.key;
   const old=pointers.get(id); if(key){pointers.set(id,key);if(old!==key)taps.add(key);}else pointers.delete(id);
 }
 function say(k,n=110){notice=k;noticeEnd=tick+n;}
 function update(dt,held=new Set(),pressed=new Set()){
   const has=k=>held.has(k)||[...pointers.values()].includes(k); const hit=k=>pressed.has(k)||taps.has(k);
   if(status!=='playing'){if(hit('Enter')||hit('KeyR')||taps.has('ArrowUp'))reset(seed);return status;}
   if(hit('KeyR')){reset(seed);return status;}
   tick++; controls=keys.filter(k=>has(k)||hit(k)); taps.clear();
   const active=k=>controls.includes(k), steer=Number(active('ArrowRight'))-Number(active('ArrowLeft'));
   x=clamp(x+steer,-64,64); lean+=(steer*(.46+.54*Math.min(v,1.5)/1.5)-lean)*.23; cam+=(x/40-cam)*.13;
   const nitro=active('Space'); if(cool>0)cool--;
   if(nitro&&!prevSpace&&cool===0){boost=45;cool=240;if(notice==='ready')noticeEnd=0;}
   prevSpace=nitro; brake=active('ArrowDown'); drag=Math.abs(x)>48;
   if(brake)v=Math.max(0,v-.04);else if(boost>0)v=2.1;else if(active('ArrowUp'))v=Math.min(1.5,v+.015);else v=clamp(v-.002,0,1.5);
   if(drag)v=Math.min(.55,v);
   if(v>0&&!started){started=true;if(notice==='ready')noticeEnd=tick;}
   const old=s; s+=v;
   const a=Math.floor(old/L),b=Math.floor(s/L);
   for(let i=0;i<2;i++){
     let g=a*L+gateAt[i]; if(g<=old)g+=L;
     if(g<=s&&!(mask&(1<<i))){const [lo,hi]=gateBox[i];if(x>=Math.round(lo*40)&&x<=Math.round(hi*40)){mask|=1<<i;say(i===0?'one':'two',95);}else say(i===0?'miss1':'miss2',145);}
   }
   if(b>a){if(mask===3)status='win';else say('lap',145);}
   if(boost>0)boost--;
   for(const o of bots){o.s+=o.v+.10*Math.sin(o.s*.016+o.phase)+.07*Math.sin(o.s*.041);o.x=.51*Math.sin(o.s*.027+o.phase)+.23*Math.sin(o.s*.071+o.phase*2);}
   if((drag||boost>0&&!brake||brake&&v>.26)&&v>.12){for(let i=0;i<2;i++)puffs.push({tick,dx:(hash(tick*3+i+seed)-.5)*26,k:drag?0:boost>0&&!brake?1:2});}
   puffs=puffs.filter(p=>tick-p.tick<24);
   if(tick>=1800&&status!=='win')status='lose'; return status;
 }
 function draw(c,{language='zh-CN',theme='dark'}={}){
   const zh=language!=='en', light=theme==='light', tr=(a,b)=>zh?a:b, ice='#85f4f5', acid='#ffa557', ink='#101b28';
   const base=light?'rgba(243,247,235,.93)':'rgba(13,24,35,.94)', fg=light?'#152637':'#f4f6eb', mute=light?'#42576a':'#9bb9c6';
   const active=k=>controls.includes(k), pulse=(Math.sin(tick*.16)+1)/2;
   c.save();c.setTransform(1,0,0,1,0,0);c.clearRect(0,0,W,H);
   const tangent=(curve(s+.5)-curve(s-.5)), slope=hill(s+.5)-hill(s-.5), horizon=127+clamp(slope*112,-10,10), shake=boost&&v>1.8?Math.sin(tick*3)*1.3:0;
   function project(q){const d=q-s,z=d+6.4,k=255/z;const bend=curve(q)-curve(s)-tangent*d;return {x:320+k*(bend-cam*4.65)+shake,y:horizon+k*(4.03-(hill(q)-hill(s)-slope*d)),w:k*4.65,k};}
   const sky=c.createLinearGradient(0,0,0,209);sky.addColorStop(0,'#527f9a');sky.addColorStop(.63,'#a9bdc0');sky.addColorStop(1,'#d6c9ae');c.fillStyle=sky;c.fillRect(0,0,W,H);
   if(mountains){const shift=clamp(-tangent*22-cam*11,-38,38); const dw=728,dh=dw*mountains.height/mountains.width;c.save();c.globalAlpha=.97;c.drawImage(mountains,-44+shift,horizon-15-dh*.55,dw,dh);c.restore();}
   let haze=c.createLinearGradient(0,horizon-77,0,horizon+28);haze.addColorStop(0,'rgba(205,225,225,0)');haze.addColorStop(1,'rgba(174,199,201,.43)');c.fillStyle=haze;c.fillRect(0,horizon-77,W,110);
   const far=project(s+306); const ridge=horizon+12;
   poly(c,'#466674',0,ridge+18,0,ridge-3,35,ridge-12,65,ridge-32,91,ridge-27,120,ridge-39,149,ridge-26,172,ridge-29,205,ridge-13,237,ridge-4,290,ridge+20,640,ridge+37,640,260,0,260);
   poly(c,'#55747a',0,ridge+45,354,ridge+28,400,ridge+11,434,ridge-5,457,ridge-6,483,ridge-16,510,ridge-24,535,ridge-20,570,ridge-40,598,ridge-26,618,ridge-31,640,ridge-49,640,280,0,271);
   poly(c,'#263f44',0,ridge+46,63,ridge+27,122,ridge+24,181,ridge+9,246,ridge+15,far.x,ridge+7,400,ridge+21,485,ridge+11,552,ridge+16,640,ridge-4,640,360,0,360);
   // World-space props share projection and depth ordering with the asphalt.
   const near=s-3.65, max=s+300, entities=[];
   for(let q=Math.floor(near/5)*5;q<max;q+=5){if(q<near)continue;const j=Math.floor(q/5),u=hash(mod(j,104)+seed*.1);
     if(u>.22)entities.push({q,kind:'tree',side:-1,pos:1.63+u*2.2,r:u});
     if(u<.83)entities.push({q:q+.8,kind:'tree',side:1,pos:1.85+hash(j+4)*2.45,r:1-u});
     if(j%3===0)entities.push({q,kind:'marker',side:(j%6===0?1:-1),pos:1.3,r:u});
     if(u<.35)entities.push({q:q+.4,kind:'rock',side:1,pos:1.41+u,r:u});
   }
   for(let lap=Math.floor(near/L);lap<=Math.floor(max/L);lap++){
     for(let i=0;i<2;i++)entities.push({q:lap*L+gateAt[i],kind:'gate',i});
     entities.push({q:lap*L,kind:'finish'});
     for(const q of [55,211,385,405,460])entities.push({q:lap*L+q,kind:'sign',side:q===211?-1:1,pos:1.45,r:q});
   }
   for(const o of bots){let d=mod(o.s-s+4,L)-4;if(d>-3.45&&d<max-s)entities.push({q:s+d,kind:'bot',o});}
   const props=entities.filter(e=>e.q>=near&&e.q<=max).sort((a,b)=>b.q-a.q);let ei=0;
   function strip(a,b,l,r,col){poly(c,col,b.x+l*b.w,b.y,b.x+r*b.w,b.y,a.x+r*a.w,a.y+.4,a.x+l*a.w,a.y+.4);}
   function prop(e){const p=project(e.q), k=p.k, y=p.y, xp=p.x+(e.side||0)*(e.pos||0)*p.w, mist=clamp((e.q-s-45)/350,0,.69); c.save();c.globalAlpha=1-mist;
     if(e.kind==='tree'){
       const h=k*(2.3+e.r*2.4), w=h*(.22+e.r*.12);poly(c,'#25383a',xp-h*.045,y,xp+h*.065,y,xp+h*.03,y-h*.64,xp-h*.024,y-h*.64);
       for(let i=0;i<4;i++){let b=y-h*(.19+i*.19),ww=w*(1-i*.16);poly(c,i%2?'#28474a':'#213a40',xp-ww,b,xp-ww*.42,b-h*.19,xp+h*.026+i*.47,b-h*.28,xp+ww*.39,b-h*.16,xp+ww,b-h*.015,xp+ww*.28,b-h*.04,xp-ww*.23,b+h*.02);poly(c,'#3e5e5a',xp-h*.015,b-h*.26,xp+ww*.39,b-h*.16,xp+ww,b-h*.015,xp+ww*.16,b-h*.064);}
     }else if(e.kind==='rock'){
       const r=k*(.56+e.r);poly(c,'#56605d',xp-r,y,xp-r*.53,y-r*.65,xp+r*.24,y-r*.83,xp+r*.88,y-r*.42,xp+r,y,xp+r*.12,y+r*.13);poly(c,'#838782',xp-r*.53,y-r*.65,xp+r*.24,y-r*.83,xp+r*.88,y-r*.42,xp-r*.11,y-r*.34);
     }else if(e.kind==='marker'){
       c.fillStyle='#e3e3d4';c.fillRect(xp-k*.047,y-k*.54,k*.094,k*.54);c.fillStyle='#ef644d';c.fillRect(xp-k*.053,y-k*.48,k*.106,k*.13);
     }else if(e.kind==='sign'){
       c.fillStyle='#cad3c7';c.fillRect(xp-k*.035,y-k*.9,k*.07,k*.9); const ww=k*.86,top=y-k*1.18;
       c.fillStyle='#25313b';c.fillRect(xp-ww*.5,top,ww,k*.46);c.strokeStyle=acid;c.lineWidth=k*.03;c.strokeRect(xp-ww*.5,top,ww,k*.46);
       const dir=e.r===55?1:-1;for(let i=-1;i<=1;i++)line(c,acid,k*.065,xp+k*(i*.23-.075*dir),top+k*.09,xp+k*(i*.23+.045*dir),top+k*.225,xp+k*(i*.23-.075*dir),top+k*.36);
     }else if(e.kind==='bot'){
       const xx=p.x+e.o.x*p.w, size=k/40;bike.rival(c,xx,y,size,e.o.h,Math.cos(e.o.s*.027+e.o.phase)*.37);
     }else{
       const fin=e.kind==='finish', done=fin?mask===3:!!(mask&(1<<e.i)), col=done?ice:fin?'#fcf2d6':'#ffb66b';
       const box=fin?[-1,1]:gateBox[e.i], l=p.x+box[0]*p.w,r=p.x+box[1]*p.w, top=y-k*(fin?2.55:2.35), beam=k*.39, post=k*.095;
       if(fin){const n=18,w=(r-l)/n;for(let j=0;j<n;j++)for(let m=0;m<2;m++){c.fillStyle=(j+m)%2?'#252837':'#eeeee0';c.fillRect(l+j*w,y-1.2*m*k*.14,w+.3,k*.15+.4);}}
       else {c.fillStyle=done?'rgba(91,245,239,.21)':'rgba(255,173,91,.25)';c.fillRect(l,y-k*.11,r-l,k*.19);line(c,col,Math.max(.8,k*.035),l,y,r,y);}
       for(const xx of [l,r]){line(c,'#1b2932',post*1.6,xx,y,xx,top);line(c,col,post,xx,y,xx,top);line(c,'#f6f1d4',post*.48,xx,y-k*.16,xx,y-k*.38);}
       poly(c,'#1b2b39',l-post,top,l+beam*.26,top-beam*.11,r+post,top-beam*.11,r+post,top+beam,l-post,top+beam);
       line(c,col,Math.max(.7,k*.035),l,top,r,top);line(c,col,Math.max(.6,k*.025),l,top+beam,r,top+beam);
       if(k>3) t(c,fin?'F I N I S H':`${done?'✓': '◆'}  0${e.i+1}`, (l+r)/2,top+beam*.76,beam*.73,col,'center');
     } c.restore();
   }
   let last=max, aa=project(last);
   while(last>near){const q=Math.max(near,Math.min(last-.001,Math.floor((last-.001)/2)*2)),bb=project(q), j=Math.floor((last+q)/4), parity=mod(j,2), fog=clamp((q-s-30)/310,0,.72);
     if(bb.y>=aa.y-.4){
       poly(c,parity?'#405852':'#435c54',0,aa.y,W,aa.y,W,bb.y+.7,0,bb.y+.7);
       strip(bb,aa,-2.1,-1.2,parity?'#626557':'#5d6254');strip(bb,aa,1.2,1.9,parity?'#696b61':'#62685e');
       strip(bb,aa,-1,1,parity?'#363c47':'#393f49');
       strip(bb,aa,-.985,-.58,'#343944');strip(bb,aa,.59,.985,'#373c46');
       strip(bb,aa,-1.2,-1,parity?'#d85144':'#eee6cb');strip(bb,aa,1,1.2,parity?'#d85144':'#eee6cb');
       strip(bb,aa,-1.005,-.986,'#e9dec3');strip(bb,aa,.986,1.005,'#e9dec3');
       if(mod(j,4)<2)strip(bb,aa,-.014,.014,'#d8c9a2');
       if(mod(j,5)===0){const u=hash(j+seed)*1.65-.825;strip(bb,aa,u,u+.035,'#313741');}
       if(fog>0){c.fillStyle=`rgba(123,154,160,${fog})`;c.fillRect(0,aa.y,640,Math.max(.1,bb.y-aa.y+.3));}
       if(mod(j,32)>=10&&mod(j,32)<29){const ay=aa.y-aa.k*.52,by=bb.y-bb.k*.52;
         line(c,'#192e35',Math.max(1,bb.k*.085),aa.x-aa.w*1.37,ay+aa.k*.045,bb.x-bb.w*1.37,by+bb.k*.045);
         line(c,'#a6b7b5',Math.max(.7,bb.k*.05),aa.x-aa.w*1.37,ay,bb.x-bb.w*1.37,by);
         if(!parity)line(c,'#a8aba1',Math.max(.7,bb.k*.045),bb.x-bb.w*1.37,by,bb.x-bb.w*1.37,bb.y);
       }
     }
     while(ei<props.length&&props[ei].q>=q)prop(props[ei++]);last=q;aa=bb;
   }
   const p=project(s), px=p.x+x/40*p.w, py=p.y;
   if(v>1.66){for(let i=0;i<21;i++){const f=mod(hash(i+72)+tick*.046,1), xx=320+(hash(i+11)-.5)*1200, yy=horizon+(hash(i+50)*.7+.3)*238;const start=.2+f*.86;line(c,`rgba(199,243,255,${f*.27})`,.55+f,320+(xx-320)*start,horizon+(yy-horizon)*start,320+(xx-320)*(start+.07+f*.07),horizon+(yy-horizon)*(start+.07+f*.07));}}
   for(const f of puffs){const age=tick-f.tick, r=2+age*(f.k===0?.48:.13);c.fillStyle=f.k===0?`rgba(191,149,105,${.39*(1-age/24)})`:f.k===1?`rgba(122,230,255,${.43*(1-age/24)})`:`rgba(244,207,165,${.26*(1-age/24)})`;c.beginPath();c.ellipse(px+f.dx*(.4+age*.055)+lean*age*.65,py+age*.94,r,r*.48,0,0,TAU);c.fill();}
   bike.player(c,skin,px,py,lean,brake,boost>0&&!brake,v,tick);
   const vign=c.createRadialGradient(320,175,85,320,177,363);vign.addColorStop(0,'rgba(7,16,25,0)');vign.addColorStop(1,'rgba(7,16,25,.52)');c.fillStyle=vign;c.fillRect(0,0,W,H);
   function panel(x,y,w,h,bg=base){poly(c,bg,x+7,y,x+w,y,x+w,y+h-7,x+w-7,y+h,x,y+h,x,y+7);}
   panel(16,13,168,61);line(c,acid,2,23,14,87,14);line(c,light?'#70898e':'#45616d',1,95,14,177,14);
   txt(c,tr('风线','WINDLINE'),27,45,zh?26:23,fg);t(c,'27',170,46,29,acid,'right');t(c,'ALPINE CIRCUIT   /   520 M',28,63,9,mute);
   panel(255,13,130,57); const time=Math.max(0,60-tick/30), urgent=time<10;
   t(c,tr('剩余时间','TIME LEFT'),320,29,9,mute,'center');t(c,time.toFixed(2).padStart(5,'0'),320,54,26,urgent?'#ff735d':fg,'center');
   c.fillStyle=light?'#c6d1cf':'#304a54';c.fillRect(271,60,98,2);c.fillStyle=urgent?'#ff735d':light?'#41717a':ice;c.fillRect(271,60,98*time/60,2);
   panel(459,13,165,65);t(c,tr('检查门','CHECKPOINTS'),472,30,9,mute);t(c,`${(mask&1?1:0)+(mask&2?1:0)} / 2`,611,31,14,fg,'right');
   for(let i=0;i<2;i++){const gx=472+i*71, on=mask&(1<<i);poly(c,on?(light?'#257a78':'#225b60'):(light?'#d7dfdc':'#273e4b'),gx+4,39,gx+64,39,gx+64,61,gx+60,65,gx,65,gx,43);t(c,`${on?'✓':'◇'}  0${i+1}`,gx+32,56,12,on?ice:fg,'center');}
   // progress and boost telemetry
   panel(16,246,141,55);const prog=mod(s,L)/L;
   t(c,`${tr('圈数','LAP')} ${String(Math.floor(s/L)+1).padStart(2,'0')}`,26,261,10,fg);t(c,`${Math.floor(mod(s,L))}M`,146,261,9,mute,'right');
   line(c,light?'#a0b4b3':'#3c575f',2,27,270,145,270);line(c,acid,2,27,270,27+118*prog,270);for(let i=0;i<2;i++){const xx=27+118*gateAt[i]/L;poly(c,mask&(1<<i)?(light?'#187b7c':ice):mute,xx,267,xx+3,270,xx,273,xx-3,270);}
   t(c,'N₂O',26,290,10,fg);const n=boost?boost/45:1-cool/240;for(let i=0;i<10;i++){const xx=54+i*9;poly(c,n*10>i?(boost?acid:light?'#408282':ice):(light?'#bdcdcb':'#324852'),xx+2,283,xx+8,283,xx+6,290,xx,290);}
   panel(511,224,113,77);const acx=567,acy=271;for(let j=0;j<=24;j++){const a=Math.PI*(1.13+j/24*.74), lit=j/24<=v/2.1, inner=j%4===0?37:40;line(c,lit?(boost?acid:light?'#327d87':ice):(light?'#aabaa9':'#46626a'),j%4===0?1.8:1,acx+Math.cos(a)*inner,acy+Math.sin(a)*inner,acx+Math.cos(a)*45,acy+Math.sin(a)*45);}
   const ang=Math.PI*(1.13+.74*v/2.1);line(c,boost?acid:fg,1.5,acx+Math.cos(ang)*33,acy+Math.sin(ang)*33,acx+Math.cos(ang)*45,acy+Math.sin(ang)*45);
   t(c,String(Math.round(v*108)).padStart(3,'0'),567,275,30,fg,'center');t(c,'KM/H',567,289,9,mute,'center');
   for(const r of touchRegions){const on=active(r.key), xx=r.x,yy=r.y, mid=xx+r.w/2;panel(xx,yy,r.w,r.h,on?(r.key==='Space'?'#b04f23':'#216569'):base);const cc=on?'#fffcef':fg;line(c,on?ice:(light?'#8fa8a8':'#63828b'),1,xx+7,yy+.5,xx+r.w-5,yy+.5);
     if(r.key==='Space'){poly(c,cc,mid+2,yy+7,mid-5,yy+16,mid,yy+16,mid-2,yy+24,mid+7,yy+13,mid+2,yy+13);}
     else {c.save();c.translate(mid,yy+15);c.rotate(r.key==='ArrowLeft'?-Math.PI/2:r.key==='ArrowRight'?Math.PI/2:r.key==='ArrowDown'?Math.PI:0);line(c,cc,2,-6,2,0,-4,6,2);c.restore();}
     const labels={ArrowLeft:tr('左压','LEFT'),ArrowRight:tr('右压','RIGHT'),ArrowUp:tr('油门','GAS'),ArrowDown:tr('刹车','BRAKE'),Space:tr('氮气','NITRO')};t(c,labels[r.key],mid,yy+32,8,on?cc:mute,'center');
   }
   if(tick<noticeEnd&&status==='playing'){
     const msgs={ready:[tr('驶入风线','RIDE THE RIDGE'),tr('↑ 起跑 · 穿过双门再冲线','↑ START  /  CLEAR BOTH GATES')],one:[tr('01 号门已通过','GATE 01 CLEARED'),tr('下一道门在右侧','NEXT GATE ON THE RIGHT')],two:[tr('02 号门已通过','GATE 02 CLEARED'),mask===3?tr('双门齐备 · 冲向终点','BOTH STAMPS  /  RACE TO FINISH'):tr('绕回山区 · 补过 01 门','LOOP BACK FOR GATE 01')],miss1:[tr('漏过 01 号门','MISSED GATE 01'),tr('下一圈走中央通行带','TAKE THE CENTER ON THE NEXT LAP')],miss2:[tr('漏过 02 号门','MISSED GATE 02'),tr('下一圈靠右通过','TAKE THE RIGHT ON THE NEXT LAP')],lap:[tr('检查门未齐 · 继续绕行','CHECKPOINTS MISSING'),tr('已通过的门会保留','STAMPS CARRY OVER') ]};
     const m=msgs[notice], good=notice==='one'||notice==='two';panel(16,88,194,43);line(c,good?ice:acid,2,23,89,63,89);txt(c,m[0],26,108,12,fg);t(c,m[1],26,122,8,mute);
   }
   if(status==='playing'&&(drag&&v>.08||boost>0&&!brake)){
     const msg=drag?tr('驶出路肩  /  减速','OFF SHOULDER  /  SLOW'):tr('氮气喷射','NITRO ACTIVE');panel(238,316,164,24);t(c,msg,320,332,10,drag?acid:(light?'#276c79':ice),'center');
   }else if(status==='playing'){t(c,tr('山脊公路  /  第 27 号车','RIDGE ROAD  /  RIDER 27'),320,340,8,'#e2eae0','center');}
   if(status!=='playing'){
     c.fillStyle='rgba(6,14,22,.56)';c.fillRect(0,79,W,224);panel(164,97,312,192);line(c,status==='win'?ice:acid,3,172,98,468,98);
     t(c,status==='win'?'//  RUN COMPLETE':'//  RUN CLOSED',320,124,11,mute,'center');txt(c,status==='win'?tr('冲线成功','RIDGE CONQUERED'):tr('挑战超时','TIME EXPIRED'),320,166,zh?35:27,fg,'center');
     t(c,status==='win'?tr(`双门认证   剩余 ${time.toFixed(2)} 秒`,`2 / 2 GATES   ·   ${time.toFixed(2)} S LEFT`):tr('60 秒内通过两座门后冲线','CLEAR TWO GATES AND FINISH IN 60 S'),320,197,11,mute,'center');
     panel(212,217,216,39,status==='win'?'#276068':'#8e452b'); t(c,tr('回车 / 油门键  ·  再跑一次','ENTER / GAS BUTTON  ·  RETRY'),320,242,11,'#fff4df','center');
   }
   c.restore();
 }
 reset();return {reset,update,draw,touch,touchRegions};
}