const TAU=Math.PI*2;
function p(c,col,...a){c.beginPath();c.moveTo(a[0],a[1]);for(let j=2;j<a.length;j+=2)c.lineTo(a[j],a[j+1]);c.closePath();c.fillStyle=col;c.fill();}
function l(c,col,w,...a){c.beginPath();c.moveTo(a[0],a[1]);for(let j=2;j<a.length;j+=2)c.lineTo(a[j],a[j+1]);c.strokeStyle=col;c.lineWidth=w;c.lineJoin='round';c.stroke();}
function oval(c,x,y,w,h,col){c.beginPath();c.ellipse(x,y,w,h,0,0,TAU);c.fillStyle=col;c.fill();}
export function prepare(image){
 const base={im:image,color:'#eda857',x:0,y:0,w:image?.width||1,h:image?.height||1};
 if(!image||typeof OffscreenCanvas==='undefined')return base;
 try{
   const w=300,h=Math.max(1,Math.round(w*image.height/image.width)), cn=new OffscreenCanvas(w,h), c=cn.getContext('2d',{willReadFrequently:true});
   c.drawImage(image,0,0,w,h);const im=c.getImageData(0,0,w,h),d=im.data, seen=new Uint8Array(w*h),queue=new Int32Array(w*h);let n=0;
   const refs=[0,w-1,(h-1)*w,w*h-1,Math.floor(w*.5),w*(h-1)+Math.floor(w*.5)].map(i=>[d[i*4],d[i*4+1],d[i*4+2]]);
   function add(i){if(seen[i])return;seen[i]=1;const j=i*4; if(d[j+3]<25||refs.some(a=>(d[j]-a[0])**2+(d[j+1]-a[1])**2+(d[j+2]-a[2])**2<75**2)){queue[n++]=i;d[j+3]=0;}}
   for(let x=0;x<w;x++){add(x);add((h-1)*w+x);}for(let y=0;y<h;y++){add(y*w);add(y*w+w-1);}
   for(let j=0;j<n;j++){const i=queue[j],x=i%w;if(x>0)add(i-1);if(x<w-1)add(i+1);if(i>=w)add(i-w);if(i<w*(h-1))add(i+w);}
   let x0=w,y0=h,x1=0,y1=0,num=0;const hist=new Map();
   for(let y=2;y<h-2;y++)for(let x=2;x<w-2;x++){const j=(y*w+x)*4;if(d[j+3]<45)continue;num++;x0=Math.min(x,x0);x1=Math.max(x,x1);y0=Math.min(y,y0);y1=Math.max(y,y1);const r=d[j],g=d[j+1],b=d[j+2];if(Math.max(r,g,b)-Math.min(r,g,b)>45&&Math.max(r,g,b)>100){const k=(r>>5)*64+(g>>5)*8+(b>>5),v=hist.get(k)||[0,0,0,0];v[0]++;v[1]+=r;v[2]+=g;v[3]+=b;hist.set(k,v);}}
   const top=[...hist.values()].sort((a,b)=>b[0]-a[0])[0];if(top){const [n,r,g,b]=top;base.color=`rgb(${r/n|0},${g/n|0},${b/n|0})`;}
   if(num>w*h*.055&&num<w*h*.9&&x1-x0>30&&y1-y0>20){c.putImageData(im,0,0);return {im:cn,color:base.color,x:x0,y:y0,w:x1-x0+1,h:y1-y0+1,cut:true};}return base;
 }catch{return base;}
}
function tire(c){p(c,'#111823',-8,-28,6,-28,10,-20,9,-7,6,0,-5,0,-9,-6,-10,-18);p(c,'#2d3742',-6,-25,-1,-26,0,-4,-3,-2,-6,-8);l(c,'#46525b',.9,-4,-18,0,-15,5,-16);l(c,'#46525b',.9,-4,-11,0,-8,5,-9);}
function rider(c,col){
 p(c,'#141d29',-12,-46,-18,-39,-20,-29,-16,-19,-10,-22,-8,-29,8,-29,10,-22,16,-19,20,-29,18,-39,12,-46);
 p(c,'#344655',-11,-48,11,-48,17,-40,14,-30,9,-26,-9,-26,-14,-30,-17,-40);p(c,col,-14,-43,-8,-45,-9,-34,-15,-33,-19,-38);p(c,col,14,-43,8,-45,9,-34,15,-33,19,-38);
 p(c,'#d1e0dc',-9,-42,9,-42,6,-39,-8,-37);p(c,'#25313f',-8,-37,7,-39,9,-32,0,-28,-8,-32);
 oval(c,0,-49,10.2,11,'#131d2b');oval(c,-.8,-51,8.6,8.2,col);p(c,'#dce6e2',-5,-57,4,-58,7,-55,0,-54,-6,-51,-8,-52);p(c,'#263748',-9,-50,-4,-47,7,-48,10,-51,8,-44,2,-40,-5,-41,-9,-45);l(c,'#718a96',1,-7,-48,-2,-46,5,-47,8,-48);
}
export function rival(c,x,y,scale,col,turn){
 c.save();c.translate(x,y);c.scale(scale*.74,scale*.74);oval(c,0,-1,21,4,'rgba(11,20,26,.45)');c.rotate(turn*.58);tire(c);l(c,'#77888d',2,-14,-35,14,-35);rider(c,col);p(c,col,-16,-29,16,-29,12,-18,7,-14,-7,-14,-12,-18);p(c,'#ff6153',-9,-24,9,-24,5,-20,-5,-20);oval(c,9,-13,3,2,'#acb6ae');c.restore();
}
export function player(c,skin,x,y,lean,brake,boost,v,tick){
 c.save();c.translate(x,y);const a=Math.abs(lean),side=lean<0?-1:1;
 oval(c,0,-.5,26+8*a,5,'rgba(10,18,24,.50)');oval(c,0,-.5,17,3,'rgba(10,18,24,.38)');
 c.rotate(lean*.38);c.translate(0,v>.1?Math.sin(tick*(boost?.9:.62))*(boost?.8:.36):0);
 if(boost){const f=Math.sin(tick*2.5)*3;c.save();c.globalCompositeOperation='lighter';for(const dx of [-12,12]){oval(c,dx,-7,6,5,'rgba(33,153,255,.35)');p(c,'#288cee',dx-4,-11,dx-1,7,dx+1,14+f,dx+4,-8);p(c,'#80f0ff',dx-2,-11,dx,9+f,dx+2,-10);p(c,'#fffce5',dx-1,-11,dx,1,dx+1,-11);}c.restore();}
 tire(c);l(c,'#849398',2,side*4,-8,side*15,-15,side*16,-30);l(c,'#485e69',3,-16,-36,16,-36);oval(c,-19,-36,4,2,'#283d4b');oval(c,19,-36,4,2,'#283d4b');
 rider(c,skin.color);
 // Rear assembly frames the original painted bodywork. The photograph's apparent width grows with yaw.
 const tail=17-a*2; p(c,'#111a27',-tail,-30,-13,-15,-7,-12,7,-12,13,-16,tail,-30,8,-35,-8,-35);
 p(c,skin.color,-tail,-30,-10,-33,10,-33,tail,-30,12,-20,-11,-20);
 l(c,'#f0eee0',1.2,-15,-27,-8,-30,-2,-28);l(c,'#e9e9d8',1.2,15,-27,8,-30,3,-28);
 c.save();c.scale(side,1);
 const start=-9+a*5, edge=17+a*16;
 p(c,'#23303b',start,-33,12,-36,edge,-32,edge-3,-20,10+a*4,-13,start,-19);
 if(skin.im){c.save();if(!skin.cut){c.beginPath();c.moveTo(start,-32);c.lineTo(edge-7,-34);c.lineTo(edge,-29);c.lineTo(edge-4,-20);c.lineTo(start+4,-17);c.closePath();c.clip();}
   const width=25+23*a, height=18+7*a; c.drawImage(skin.im,skin.x,skin.y,skin.w,skin.h,edge-width+1,-35-a*3,width,height);c.restore();}
 if(a>.19){c.globalAlpha=Math.min(1,(a-.19)*2.8);p(c,'#f1ead3',edge-16,-26,edge-3,-27,edge-7,-18,edge-18,-17);c.save();c.translate(edge-10.6,-20);c.scale(side,1);c.fillStyle='#202b34';c.textAlign='center';c.font='italic 900 7px sans-serif';c.fillText('27',0,0);c.restore();c.globalAlpha=1;}
 c.restore();
 p(c,'#27313a',-10,-21,10,-21,8,-15,4,-13,-4,-13,-8,-15);
 if(brake){c.save();c.shadowColor='#ff402d';c.shadowBlur=13;oval(c,0,-21,10.5,3,'#ff422f');c.restore();}
 p(c,brake?'#ff5b45':'#cc443a',-10,-23,10,-23,7,-19,3,-18,-3,-18,-7,-19);l(c,brake?'#fff4c2':'#ff9480',1,-6,-21,6,-21);
 oval(c,-12,-13,4,2.7,'#7c8e91');oval(c,12,-13,4,2.7,'#7c8e91');oval(c,-12,-13,2.6,1.65,'#18212a');oval(c,12,-13,2.6,1.65,'#18212a');
 c.fillStyle='#f6ebcd';c.font='900 5.5px monospace';c.textAlign='center';c.textBaseline='alphabetic';c.fillText('27',0,-14);c.restore();
}