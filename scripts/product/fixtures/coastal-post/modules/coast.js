export function palette(d){return d?{paper:'#ddd0b4',sky:'#9aa7a5',ink:'#203742',red:'#aa454a',sea:'#284c65',deep:'#173748',foam:'#b7d5cb',sand:'#9e896c',pale:'#eee1c2',wood:'#9f7051',light:'#f9eacc',panel:'#d7c6a6'}:{paper:'#f8edd7',sky:'#f4e8d0',ink:'#243e49',red:'#b84449',sea:'#416e85',deep:'#244e68',foam:'#d3e6d9',sand:'#b39b78',pale:'#fff3da',wood:'#ad7955',light:'#fff7e5',panel:'#efe0c3'};}
const tau=Math.PI*2;
function shape(c,p,f,s,w=1){c.beginPath();c.moveTo(...p[0]);for(let i=1;i<p.length;i++)c.lineTo(...p[i]);c.closePath();if(f){c.fillStyle=f;c.fill();}if(s){c.strokeStyle=s;c.lineWidth=w;c.stroke();}}
function line(c,p,k,w=1){c.beginPath();c.moveTo(...p[0]);for(let i=1;i<p.length;i++)c.lineTo(...p[i]);c.strokeStyle=k;c.lineWidth=w;c.stroke();}
function ell(c,x,y,a,b,f,s){c.beginPath();c.ellipse(x,y,a,b,0,0,tau);if(f){c.fillStyle=f;c.fill();}if(s){c.strokeStyle=s;c.lineWidth=1;c.stroke();}}
function text(c,s,x,y,n,color,{weight=500,font='sans-serif',align='left'}={}){c.textAlign=align;c.textBaseline='alphabetic';c.font=`${weight} ${n}px ${font}`;c.fillStyle=color;c.fillText(s,x,y);}
function wave(c,x,y,w,k,h=3){c.beginPath();c.moveTo(x,y);c.bezierCurveTo(x+w*.26,y-h,x+w*.30,y+h*.58,x+w*.55,y);c.quadraticCurveTo(x+w*.83,y-h*.69,x+w,y-.8);c.strokeStyle=k;c.stroke();}
export function background(c,p,t,waves,zh){
 c.fillStyle=p.sky;c.fillRect(0,0,960,540);
 // Fine illustrated page rules and a coastal postmark.
 line(c,[[32,48],[32,25],[928,25],[928,48]],p.ink,.9);
 c.fillStyle=p.paper;c.fillRect(53,13,185,28);
 text(c,'C O A S T A L   P O S T   /   0 1',63,31,11,p.ink,{weight:800});
 c.save();c.translate(886,77);c.rotate(.13);c.globalAlpha=.80;
 ell(c,0,0,30,30,null,p.red);ell(c,0,0,25,25,null,p.red);
 text(c,'AIR MAIL',0,-4,8,p.red,{weight:800,align:'center'});text(c,'★  01  ★',0,11,10,p.red,{align:'center'});
 for(let j=0;j<3;j++)wave(c,-95,j*7-6,59,p.red,4);c.restore();
 // Sun print, thin cloud scraps and distant gulls.
 ell(c,635,133,44,43,'#dcab70');
 c.save();c.beginPath();c.ellipse(635,133,44,43,0,0,tau);c.clip();for(let j=91;j<178;j+=4)line(c,[[589,j],[681,j-4]],'rgba(127,65,62,.20)',.8);c.restore();
 for(const [X,Y,S] of [[500,92,1],[67,189,1.23],[560,174,1.4],[254,155,.69],[695,182,.54]]){
  c.save();c.translate(X,Y);c.scale(S,1);shape(c,[[0,10],[19,6],[39,7],[46,4],[59,3],[76,7],[95,8],[116,11],[91,14],[15,13]],p.light);line(c,[[21,16],[92,16]],'rgba(94,100,91,.23)',.8);c.restore();
 }
 for(const [x,y,s] of [[435,119,1],[463,106,.67],[538,147,.78],[704,105,.66],[293,204,.8]]){
  c.beginPath();c.moveTo(x-12*s,y-3*s);c.quadraticCurveTo(x-5*s,y-5*s,x,y+2*s);c.quadraticCurveTo(x+4*s,y-6*s,x+12*s,y-4*s);c.strokeStyle=p.ink;c.lineWidth=1.5;c.stroke();
 }
 text(c,zh?'海边邮局':'Seaside Post',55,106,zh?55:58,p.ink,{font:'Georgia, serif',weight:800});
 line(c,[[58,122],[97,122]],p.red,3);
 text(c,zh?'小 狗 送 信':'T H E   P U P   C O U R I E R',108,127,13,p.red,{weight:800});
 text(c,zh?'沿栈桥向右，把信送到灯塔。':'Follow the pier right to deliver the letter.',57,153,zh?16:15,p.ink);
 shape(c,[[0,244],[40,235],[81,230],[108,218],[139,231],[161,232],[186,243],[213,247],[238,254],[0,269]],'#839c98');
 shape(c,[[0,247],[47,244],[74,237],[112,241],[148,248],[204,251],[225,263],[0,266]],'#668988');
 shape(c,[[570,255],[605,244],[636,245],[672,233],[706,234],[736,249],[786,255],[850,240],[960,236],[960,278]],'#819a99');
 shape(c,[[0,253],[87,251],[176,254],[305,248],[426,252],[513,249],[653,251],[758,251],[860,246],[960,250],[960,464],[0,464]],p.sea);
 for(let j=0;j<5;j++){
  const y=277+j*41;shape(c,[[0,y+4],[187,y-5],[306,y-2],[449,y+7],[636,y-8],[774,y+1],[960,y-5],[960,y+12],[764,y+17],[642,y+8],[480,y+21],[287,y+13],[133,y+18],[0,y+13]],j%2?'rgba(173,205,190,.09)':'rgba(16,50,68,.13)');
 }
 for(const [x,y,w,s,b] of waves){const xx=(x+t*s*.67+35)%1040-54;const yy=y+Math.sin(t*.061+b)*1.4;c.globalAlpha=.28+s*.42;c.lineWidth=y>373?1.5:1;wave(c,xx,yy,w,p.foam,2+s*3);if(s>.79)wave(c,xx+7,yy+5,w*.39,p.foam,2);}
 c.globalAlpha=1;
 // Fixed swell and diagonal pencil shading near the bottom of the print.
 for(let j=0;j<7;j++){c.lineWidth=1.5;wave(c,12+j*135,429+Math.sin(j*2.1)*12,71+j%3*14,p.foam,5);}
}
export function bridge(c,p){
 // Headland and rock strata behind the landing.
 shape(c,[[761,342],[783,320],[833,309],[868,309],[907,288],[934,291],[960,283],[960,457],[910,450],[884,434],[839,429],[817,410],[779,401],[763,378]],p.sand,p.ink,1.5);
 shape(c,[[777,346],[842,323],[868,327],[907,304],[960,298],[960,338],[932,351],[893,340],[851,364],[827,355],[802,369]],'#a7a47c');
 shape(c,[[779,376],[805,365],[825,375],[842,358],[875,366],[900,349],[930,358],[960,345],[960,390],[932,390],[912,407],[874,390],[856,400],[820,389],[808,396]],'#817d69');
 shape(c,[[802,399],[843,399],[861,406],[896,404],[929,419],[960,408],[960,455],[922,451],[884,430],[838,426]],'#646d66');
 for(let i=0;i<38;i++){let x=815+(i*37)%144,y=371+(i*19)%55;line(c,[[x,y],[x+6,y-9]],'rgba(43,53,55,.29)',1);}
 for(let i=0;i<7;i++){c.lineWidth=1.2;wave(c,786+i*22,423+i*3.3,29,p.foam,4);}
 for(const x of [219,351,495,638,778]){
  ell(c,x,420-(x%4)*4,22,4,'rgba(18,46,59,.30)');
  shape(c,[[x-7,343],[x+8,344],[x+6,413-x%4*4],[x-5,419-x%4*4]],'#76543f',p.ink,1.7);
  line(c,[[x-2,352],[x-3,380],[x,409-x%4*4]],'#b58a64',1.4);
  c.lineWidth=1.2;wave(c,x-18,415-x%4*4,31,p.foam,3);
 }
 shape(c,[[229,368],[232,360],[343,393],[350,400],[344,405]],'#8c6349',p.ink,1);
 shape(c,[[502,393],[632,355],[636,361],[501,404]],'#8c6349',p.ink,1);
 shape(c,[[180,345],[191,338],[187,332],[202,330],[840,327],[851,341],[840,362],[661,366],[524,362],[377,368],[263,362],[195,365],[199,359],[180,357],[189,351]],'#79523e',p.ink,2);
 shape(c,[[192,330],[203,319],[843,318],[851,333],[835,349],[478,351],[298,347],[203,352],[188,348],[193,341],[181,338]],p.wood,p.ink,2);
 c.save();c.beginPath();c.moveTo(181,338);c.lineTo(192,330);c.lineTo(203,319);c.lineTo(843,318);c.lineTo(851,333);c.lineTo(835,349);c.lineTo(478,351);c.lineTo(298,347);c.lineTo(203,352);c.lineTo(188,348);c.lineTo(193,341);c.closePath();c.clip();
 for(let i=0;i<25;i++){
  const x=194+i*27,y=319+i%3;shape(c,[[x,y-3],[x+28,y-2],[x+18,354],[x-8,355]],['#b7845d','#aa7351','#bf9065','#a87556'][i%4]);
  line(c,[[x,y],[x-3,333],[x-9,352]],'#604437',1.35);line(c,[[x+2,y],[x-1,332],[x-7,349]],'#dcab7e',.75);
  line(c,[[x+10,323],[x+9,333],[x+6,340]],'rgba(99,56,38,.35)',1);ell(c,x+3,324,1.6,1.1,p.ink);ell(c,x-2,343,1.6,1.1,p.ink);
 }
 c.restore();line(c,[[207,355],[296,352],[477,356],[832,354]],'#b37d56',1.7);
 // Broken fragment and the rope-tied marker at the last board.
 shape(c,[[140,362],[154,356],[166,358],[155,363],[160,367],[143,369]],'#ae805e',p.ink,1);
 shape(c,[[213,321],[211,291],[220,288],[224,320]],'#9b6b4e',p.ink,1.3);
 line(c,[[210,307],[225,304]],'#e7cd9a',2.2);line(c,[[211,311],[225,308]],'#e7cd9a',2);
}
export function post(c,p,zh){
 // Carved shadow and shell of the tower, with hand-cut alternating bands.
 ell(c,818,333,58,8,'rgba(31,49,52,.26)');
 const shell=[[774,322],[785,158],[826,158],[844,322],[824,331],[788,331]];
 shape(c,shell,p.pale,p.ink,2);
 c.save();c.beginPath();c.moveTo(...shell[0]);for(const v of shell.slice(1))c.lineTo(...v);c.closePath();c.clip();
 for(const y of [168,222,276])shape(c,[[773,y+2],[798,y],[830,y+1],[848,y-2],[848,y+24],[820,y+28],[788,y+26],[770,y+27]],p.red);
 shape(c,[[814,153],[835,151],[849,329],[823,333],[822,293]],'rgba(43,58,63,.15)');
 for(let i=0;i<55;i++){const y=158+i*3.2,x=826+i*.29;line(c,[[x,y],[x+9,y-6]],'rgba(51,56,56,.25)',.75);}
 c.restore();shape(c,shell,null,p.ink,1.7);
 shape(c,[[794,209],[793,195],[801,189],[810,193],[811,209]],p.ink);shape(c,[[797,206],[797,196],[802,193],[807,196],[808,206]],'#d5b47c');line(c,[[802,194],[802,206]],p.ink,1);line(c,[[797,201],[808,201]],p.ink,1);
 // Lantern gallery and facets of its glass.
 shape(c,[[772,151],[840,151],[835,162],[776,164]],p.red,p.ink,1.5);
 shape(c,[[782,150],[784,119],[827,119],[832,151]],'#d9d5a5',p.ink,1.9);
 shape(c,[[793,149],[795,122],[814,122],[818,149]],'#efcd83');
 shape(c,[[797,143],[807,121],[813,122],[804,143]],'#fff0bf');
 for(const x of [785,795,816,827])line(c,[[x,120],[x+(x>811?2:-1),151]],p.ink,1.5);
 line(c,[[773,145],[840,145]],p.ink,1.3);for(let j=0;j<9;j++)line(c,[[774+j*8,145],[774+j*8,152]],p.ink,.9);
 shape(c,[[775,120],[789,105],[804,94],[820,103],[835,118],[822,121],[792,122]],p.red,p.ink,1.7);
 shape(c,[[784,117],[794,106],[804,99],[798,116]],'#d26d5f');
 line(c,[[804,94],[804,86]],p.ink,1.7);ell(c,804,85,3,3,p.red,p.ink);
 // The landing is level with the courier's feet.
 shape(c,[[786,326],[787,302],[791,291],[799,285],[811,284],[822,291],[827,302],[828,327]],'#eee0bd',p.ink,1.7);
 shape(c,[[792,325],[792,302],[796,294],[804,290],[811,291],[819,297],[822,325]],'#314e56',p.ink,1);
 line(c,[[799,300],[799,323]],'#617879',1);line(c,[[816,299],[816,323]],'#203b46',1);ell(c,814,312,2,2,'#e3b170');
 shape(c,[[785,325],[828,325],[833,330],[782,332]],'#a78f72',p.ink,1.4);
 // Hanging paper sign and letter slot.
 line(c,[[833,252],[883,251],[883,263]],p.ink,2);line(c,[[849,252],[849,263]],p.ink,1);
 shape(c,[[841,261],[892,260],[893,279],[840,281]],p.light,p.ink,1.2);
 text(c,zh?'海边邮局':'POST OFFICE',866,273,zh?10:7.5,p.red,{weight:800,align:'center'});
 shape(c,[[867,301],[872,301],[873,329],[868,330]],'#775640',p.ink,1);
 shape(c,[[857,284],[880,283],[883,307],[860,308]],p.red,p.ink,1.3);
 line(c,[[863,291],[877,291]],p.ink,3);ell(c,871,300,2,2,'#ebba80');
 // Wind-bent dune grass at the far end of the jetty.
 for(let i=0;i<12;i++){let x=907+i*3.6,y=334+Math.sin(i*.74)*4;line(c,[[x,y],[x-2,y-7],[x-7-(i%3)*2,y-12-(i*7)%9]],i%2?'#546959':'#667b61',1.35);}
}
export function mail(c,x,y,a=0,s=1){
 c.save();c.translate(x,y);c.rotate(a);c.scale(s,s);
 shape(c,[[-13,-8],[13,-8],[14,8],[-13,9]],'#fff2d6','#6e5548',1.25);
 line(c,[[-12,8],[-3,0],[3,0],[13,7]],'#b98a69',.8);
 line(c,[[-12,-7],[0,2],[13,-7]],'#846653',.95);
 shape(c,[[6,-6],[11,-6],[11,-2],[6,-2]],'#b84457');ell(c,9,-3,3,2,null,'#80554c');c.restore();
}
export function pup(c){
 ell(c,-12,-28,26,18,'#faf1df','#22323b');ell(c,17,-47,22,20,'#faf1df','#22323b');ell(c,4,-47,9,16,'#273038');ell(c,25,-50,2,2,'#252b31');ell(c,37,-42,5,4,'#252b31');line(c,[[-26,-31],[-42,-37],[-46,-47]],'#252b31',6);line(c,[[-21,-20],[-22,-3]],'#273038',8);line(c,[[11,-20],[14,-3]],'#273038',8);line(c,[[1,-36],[20,-28]],'#c43d75',5);
}
export function burst(c,items,a,x,y,water){
 if(water&&a<42){c.save();c.globalAlpha=Math.max(0,1-a/42);for(let i=0;i<3;i++)ell(c,x,y+4,13+i*9+a*1.25,2+i*2+a*.13,null,'#e0f0de');c.restore();}
 if(a>39)return;
 for(const [dx,k,s,rot] of items){const u=a+4,v=(water?1.6:.78)*dx*u*(1+k),h=u*(2+k*(water?3:2))-u*u*(water?.138:.088);if(water&&h<0)continue;c.save();c.globalAlpha=Math.max(0,1-a/40);c.translate(x+v,y-h);c.rotate(rot+u*.09);shape(c,[[0,-2-s*4],[2+s*2,1],[-1,2+s*3],[-2,0]],water?s>.4?'#e9f5e2':'#90bdbb':s>.5?'#d59d62':'#bb4c58');c.restore();}
}
function button(c,p,x,dir,down,zh){
 const base=473, y=base+(down?4:0);
 shape(c,[[x,base+5],[x+161,base+5],[x+167,base+45],[x+6,base+48]],p.ink);
 shape(c,[[x,y],[x+161,y-1],[x+166,y+40],[x+5,y+43]],down?p.red:p.light,p.ink,1.6);
 const fg=down?p.light:p.ink;
 ell(c,x+27,y+21,14,13,down?'#963b41':p.panel);
 line(c,[[x+27-dir*7,y+21],[x+27+dir*7,y+21]],fg,2);
 line(c,[[x+27+dir*2,y+16],[x+27+dir*7,y+21],[x+27+dir*2,y+26]],fg,2);
 text(c,zh?(dir<0?'向左走':'向右走'):(dir<0?'WALK LEFT':'WALK RIGHT'),x+49,y+25,zh?16:13,fg,{weight:800});
}
export function finish(c,p,grain,zh,phase,x,left,right){
 // A torn-off control strip, printed like a parcel waybill.
 shape(c,[[0,461],[23,456],[46,459],[83,454],[139,457],[193,454],[264,458],[347,455],[406,458],[477,454],[554,457],[617,454],[688,458],[748,455],[826,458],[886,454],[960,457],[960,540],[0,540]],p.panel,p.ink,1.2);
 button(c,p,53,-1,left,zh);button(c,p,740,1,right,zh);
 const done=phase==='win'||phase==='lose';
 if(done){
  shape(c,[[373,472],[584,474],[588,514],[371,516]],p.light,p.red,1.2);
  text(c,zh?'再玩一次  ·  R':'PLAY AGAIN  ·  R',480,500,15,p.red,{weight:800,align:'center'});
 }else{
  text(c,zh?'断 桥':'PIER END',354,481,10,p.ink,{weight:700,align:'center'});
  text(c,zh?'灯 塔':'LIGHTHOUSE',605,481,10,p.ink,{weight:700,align:'center'});
  c.setLineDash([3,5]);line(c,[[354,497],[605,497]],p.ink,1.15);c.setLineDash([]);
  ell(c,354,497,4,4,p.panel,p.ink);ell(c,605,497,4,4,p.red,p.ink);
  mail(c,354+251*Math.max(0,Math.min(1,(x-192)/616)),497,-.11,.72);
  text(c,zh?'按住方向键或屏幕按钮':'HOLD AN ARROW KEY OR ON-SCREEN BUTTON',480,524,10,p.ink,{align:'center',weight:600});
 }
 if(done){
  shape(c,[[328,173],[631,171],[637,246],[334,250]],'rgba(29,49,55,.23)');
  shape(c,[[324,167],[630,165],[633,239],[328,244]],p.light,p.ink,1.5);
  line(c,[[335,175],[621,173],[624,232],[337,236],[335,175]],p.red,.85);
  const good=phase==='win';
  text(c,good?(zh?'送信成功':'Letter delivered!'):(zh?'落海了':'Splash!'),480,206,27,p.ink,{font:'Georgia, serif',weight:800,align:'center'});
  text(c,good?(zh?'灯塔邮局已收到来信。':'The lighthouse has your letter.'):(zh?'小心断桥，试着往灯塔走。':'Watch the gap. Head for the lighthouse.'),480,227,12,p.red,{weight:700,align:'center'});
 }
 c.save();
 for(const [x,y,w,h,k] of grain){c.globalAlpha=.035+k*.16;c.fillStyle=k>.53?'#fff7e2':'#473526';c.fillRect(x,y,w,h);}
 c.restore();
}
