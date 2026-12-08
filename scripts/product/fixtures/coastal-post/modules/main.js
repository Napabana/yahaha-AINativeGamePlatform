export function createGame({assets,modules}) {
 const dog=assets['38b9bdaa-046e-4600-b85d-84a0c7f05ba8'];
 const art=modules['modules/coast.js'];
 let x,face,t,walk,moving,phase,age,acc,grain,waves,confetti,left,right,lang='zh-CN';
 const pointers=new Map();
 function reset(seed=12){
  x=516;face=1;t=walk=age=acc=0;moving=left=right=false;phase='playing';pointers.clear();
  let s=(Number(seed)||0)^0x7f4a7c15;const r=()=>{s^=s<<13;s^=s>>>17;s^=s<<5;return(s>>>0)/4294967296};
  grain=Array.from({length:3700},()=>[r()*960,r()*540,.35+r()*1.55,.3+r()*.85,r()]);
  waves=Array.from({length:120},()=>[r()*1000,259+r()*191,9+r()*53,.3+r()*.7,r()*6.28]).sort((a,b)=>a[1]-b[1]);
  confetti=Array.from({length:23},()=>[r()*2-1,r(),r(),r()*6.28]);
 }
 function pointerDown(px,py,id=0){const a=px*1.5,b=py*1.5;if(b>=461&&b<=529){if(a>=46&&a<=222)pointers.set(id,-1);else if(a>=738&&a<=914)pointers.set(id,1);else if(a>367&&a<593&&(phase==='win'||phase==='lose'))reset();}}
 function pointerUp(id=0){pointers.delete(id);}
 function update(dt,held,pressed){
  const h=k=>held?.has(k)||pressed?.has(k), p=k=>pressed?.has(k);
  if(p('KeyR')||((phase==='win'||phase==='lose')&&(p('Enter')||p('Space')))){reset();return 'playing';}
  left=!!(h('ArrowLeft')||[...pointers.values()].includes(-1));right=!!(h('ArrowRight')||[...pointers.values()].includes(1));
  acc+=Math.min(.25,Math.max(0,dt||0))*30;
  while(acc>=.999999){acc-=1;t++;
   if(phase==='playing'){
    const dir=+right-+left;moving=dir!==0;
    if(dir){face=dir;x+=dir*4;walk++;
     if(x<192){phase='fall';age=0;moving=false;}
     else if(x>=808){x=808;phase='deliver';age=0;moving=false;}
    }
   }else{age++;if(phase==='fall'&&age>=18){phase='lose';age=0;}if(phase==='deliver'&&age>=22){phase='win';age=0;}}
  }
  return phase==='win'||phase==='lose'?phase:'playing';
 }
 function draw(c,{language='zh-CN',theme='light'}={}){
  lang=language;const zh=lang!=='en',dark=theme==='dark';
  c.save();c.scale(2/3,2/3);c.lineJoin='round';c.lineCap='round';
  const P=art.palette(dark);
  art.background(c,P,t,waves,zh);
  art.bridge(c,P);art.post(c,P,zh);
  if(phase!=='lose'){
   const a=phase==='fall'?age/18:0,bob=moving?Math.abs(Math.sin(walk*.61))*3:0;
   c.save();c.translate(x-a*12,330+70*a*a-bob);c.scale(face,1);c.rotate(a*-.36);
   c.fillStyle='rgba(44,32,31,.22)';if(!a){c.beginPath();c.ellipse(-3,0,29,4,0,0,Math.PI*2);c.fill();}
   if(dog){const size=96/Math.max(dog.width||96,dog.height||96),w=(dog.width||96)*size,h=(dog.height||96)*size;c.drawImage(dog,-w/2,-h,w,h);}else art.pup(c);
   if(phase==='playing'||phase==='fall')art.mail(c,34,-36,-.16,.9);
   c.restore();
  }
  if(phase==='deliver'){
   const a=age/22;
   art.mail(c,842+28*a,294-34*Math.sin(a*Math.PI)-3*a,-.16+a*.32,1-.52*a);
  }
  if(phase==='win')art.burst(c,confetti,age,870,291,false);
  if(phase==='lose')art.burst(c,confetti,age,177,395,true);
  art.finish(c,P,grain,zh,phase,x,left,right);
  c.restore();
 }
 reset();return {reset,update,draw,pointerDown,pointerUp,pointerCancel:pointerUp};
}
