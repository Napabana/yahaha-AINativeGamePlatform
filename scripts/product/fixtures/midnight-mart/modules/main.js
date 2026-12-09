const ids=['4d6d08c8-1569-4179-82a8-b6401d0ea383','95c51b7d-1e4c-4cec-b352-6de7dcd8be81','ac2dc9c1-0a7c-41ae-8128-d0791fdf2e8a'];
const names=[['阿洛','A-Luo'],['小乔','Qiao'],['老马','Ma'],['阿圆','A-Yuan']];
const jobs=[['急性子兼职','Impatient clerk'],['爱较真的收银员','Stickler cashier'],['爱搭话的邻店来客','Chatty neighbor'],['护夜宵的顾客','Snack guardian']];
const colors=['#ffba75','#9b9cf4','#7cdbca','#f5a1c8'];
const options=[[['展开 23:52 作废小票','Open the 23:52 void slip'],['翻群聊和门口记录','Check chat and door times'],['数广告里的冰块','Count the ice in the ad']],[['放大收银台旁的保冷袋','Zoom in on the cooler bag'],['对照冷柜空位和袋口','Compare shelf and open bag'],['放大广告里的红罐','Zoom in on the red ad can']],[['问小乔：小票能证明吗？','Ask Qiao: Does the slip prove it?'],['问店长：你亲眼看见了？','Ask manager: Did you see it?'],['问：是冰块喝了可乐吗？','Ask: Did the ice drink it?']],names];
const stages=[['翻小票 / 查记录','Check the records'],['放大看细节','Zoom in on details'],['问一句实话','Ask for the truth'],['指出拿走可乐的人','Name the culprit']];
function prepNotes(img){
 if(!img||typeof OffscreenCanvas==='undefined')return img;
 try{const can=new OffscreenCanvas(img.width,img.height),c=can.getContext('2d',{willReadFrequently:true});c.drawImage(img,0,0);const im=c.getImageData(0,0,can.width,can.height),d=im.data;for(let j=0;j<d.length;j+=4)if(Math.max(d[j],d[j+1],d[j+2])-Math.min(d[j],d[j+1],d[j+2])<19)d[j+3]=0;c.putImageData(im,0,0);return can;}catch{return img;}
}
export function createGame({assets={}}={}){
 const [raw,ad,store]=ids.map(id=>assets[id]),notes=prepNotes(raw);
 let s;
 function reset(seed){s={stage:0,sel:0,energy:3,record:-1,detail:-1,answer:-1,status:'playing',msg:'',tick:0,flash:0};}
 reset(0);
 function advance(){s.stage++;s.sel=0;s.msg='';}
 function penalty(msg){s.msg=msg;s.energy--;if(!s.energy)s.status='lose';}
 function update(dt,held,pressed){
  if(s.status!=='playing')return s.status;
  s.tick++;if(s.flash)s.flash--;
  const hit=k=>pressed&&pressed.has(k),n=s.stage===3?4:3;
  if(hit('ArrowLeft'))s.sel=Math.max(0,s.sel-1);
  if(hit('ArrowRight'))s.sel=Math.min(n-1,s.sel+1);
  if(hit('Enter')||hit('NumpadEnter')){
   const i=s.sel;s.flash=14;
   if(s.stage===3){if(i===1){s.msg='confession';s.status='win';}else penalty(['wrong0','','wrong2','wrong3'][i]);}
   else if(i===2){if(s.stage===2)penalty('ice');else s.msg=s.stage===0?'adIce':'adCan';}
   else{if(s.stage===0)s.record=i;if(s.stage===1)s.detail=i;if(s.stage===2)s.answer=i;advance();}
  }
  return s.status;
 }
 function draw(c,{language='zh-CN',theme='dark'}={}){
  const en=language==='en',light=theme==='light',T=(z,e)=>en?e:z,L=a=>a[en?1:0];
  const bg=light?'#e9eee9':'#101821',panel=light?'#fffdf4':'#1c2834',ink=light?'#17262d':'#f8f1df',muted=light?'#405862':'#a7bec6',edge=light?'#a9bbba':'#394958',accent=light?'#006a59':'#8ff1d3',warn=light?'#a22f38':'#ff9d91';
  const box=(x,y,w,h,r,f,st)=>{c.beginPath();c.roundRect(x,y,w,h,r);if(f){c.fillStyle=f;c.fill();}if(st){c.strokeStyle=st;c.lineWidth=1;c.stroke();}};
  const text=(str,x,y,sz,col=ink,w=500,align='left',max)=>{c.font=`${w} ${sz}px ${en?'system-ui, sans-serif':'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'}`;c.textAlign=align;c.textBaseline='middle';c.fillStyle=col;if(max)c.fillText(str,x,y,max);else c.fillText(str,x,y);};
  const line=(x,y,a,b,col,w=1)=>{c.beginPath();c.moveTo(x,y);c.lineTo(a,b);c.lineWidth=w;c.strokeStyle=col;c.stroke();};
  const dot=(x,y,r,f)=>{c.beginPath();c.arc(x,y,r,0,Math.PI*2);c.fillStyle=f;c.fill();};
  function crop(img,x,y,w,h,r){if(!img)return;const q=Math.max(w/img.width,h/img.height);c.save();box(x,y,w,h,r);c.clip();c.drawImage(img,x+(w-img.width*q)/2,y+(h-img.height*q)/2,img.width*q,img.height*q);c.restore();}
  function poly(points,col){c.beginPath();points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fillStyle=col;c.fill();}
  function starHalf(x,y,side,f){c.save();c.translate(x,y);c.scale(side,1);poly([[0,-5],[2,-2],[5,-1],[3,1],[3.4,5],[0,3]],f);c.restore();}
  function paper(x,y,angle,w,h,f,pin,ls){c.save();c.translate(x,y);c.rotate(angle);box(2,3,w,h,2,'#06152572');box(0,0,w,h,2,f);dot(w*.55,1,3.2,pin);ls.forEach((a,i)=>text(a,6,12+i*11,9,'#362d2b',700,'left',w-11));c.restore();}
  function portrait(x,y,i){c.save();c.translate(x,y);box(0,0,32,32,8,colors[i]);c.beginPath();c.roundRect(0,0,32,32,8);c.clip();dot(16,33,13,['#744270','#414d7e','#254956','#773a53'][i]);if(i===1)box(7,6,18,19,6,'#272439');if(i===3)dot(23,8,6,'#51304b');box(9,7,14,17,6,['#f5c099','#faceb1','#db9d75','#f4bd92'][i]);if(i===0){poly([[7,14],[7,8],[11,4],[25,5],[22,12],[17,10],[12,14]],'#483044');line(7,10,25,10,'#744270',3);}if(i===1){poly([[8,12],[7,8],[11,4],[20,4],[24,9],[23,13],[17,9],[13,11]],'#272439');box(9,13,7,5,1,null,'#35314d');box(17,13,7,5,1,null,'#35314d');}if(i===2){box(7,6,17,6,2,'#284c53');line(6,11,25,11,'#284c53',2);line(14,19,19,19,'#5f3e37',2);}if(i===3)poly([[8,14],[8,7],[13,4],[22,6],[25,11],[21,13],[17,9],[12,14]],'#51304b');dot(13,15,1,'#24232c');dot(20,15,1,'#24232c');line(15,21,18,21,'#7e4949');c.restore();}
  const feedback={
   adIce:[['冰块只是广告，不是记录。','The ice is an ad, not a record.'],['不扣精力。换一项查查。','No energy lost. Try another option.']],
   adCan:[['广告红罐是经典款，不是失物。','The red can is classic cola, not the missing one.'],['不扣精力。看看现场吧。','No energy lost. Try the scene instead.']],
   ice:[['店长：「冰只会化，不会喝！」','Manager: “Ice melts. It doesn’t drink!”'],['太离谱了，精力 −1。','Wild question. Energy −1.']],
   wrong0:[['阿洛：「我没拿，先看看袋上的名字！」','A-Luo: “Not me. Read the name on the bag!”'],['指认错误，精力 −1。','Wrong guess. Energy −1.']],
   wrong2:[['老马：「不是我。看看罐上的留货贴！」','Ma: “Not me. Check the sticker on the can!”'],['指认错误，精力 −1。','Wrong guess. Energy −1.']],
   wrong3:[['阿圆：「我只带了夜宵。看看袋口吧！」','A-Yuan: “Just my snack. Check the bag!”'],['指认错误，精力 −1。','Wrong guess. Energy −1.']]
  };
  c.save();c.fillStyle=bg;c.fillRect(0,0,640,360);
  box(12,8,34,30,7,accent);c.save();c.translate(29,23);dot(-1,-2,8,light?'#fffdf4':'#142832');dot(2,-4,7,accent);dot(6,3,1.7,light?'#fffdf4':'#142832');c.restore();
  text(T('午夜便利店：谁动了最后一罐冰镇可乐？','MIDNIGHT MART: Who Took the Last Cold Cola?'),54,17,en?16:18,ink,850,'left',426);
  text(T('查一查、看一看、问一句。猜对就赢，乱问或猜错掉一格。','Check, look, ask. Guess right to win. A wild question or wrong guess costs one.'),54,33,en?9:10,muted,600,'left',426);
  box(488,8,140,29,6,panel,edge);text('00:01',498,22,13,accent,850);line(541,14,541,31,edge);text(T('精力','ENERGY'),548,22,9,muted,750);for(let j=0;j<3;j++){let xx=587+j*12;box(xx,17,9,10,2,j<s.energy?accent:bg,edge);box(xx+3,15,3,2,1,j<s.energy?accent:edge);}
  box(12,45,616,111,8,'#356273');
  c.save();box(12,45,616,111,8);c.clip();
  for(let k=0;k<5;k++){box(119+k*99,47,93,107,2,'#9cd1d3','#36596b');for(let r=0;r<3;r++){const y=58+r*31;for(let j=0;j<10;j++)box(122+k*99+j*9,y+(j%2)*3,6,17-(j%2)*3,2,['#c14559','#eec06a','#50827b','#f6e4c6'][(j+r)%4]);line(119+k*99,y+18,211+k*99,y+18,'#516b7c',2);}}
  crop(store,12,45,616,111,0);const g=c.createLinearGradient(12,0,628,0);g.addColorStop(0,'#071825aa');g.addColorStop(.48,'#0718250c');g.addColorStop(1,'#07182579');c.fillStyle=g;c.fillRect(12,45,616,111);c.restore();
  box(18,50,78,101,5,'#791b39');crop(ad,19,51,76,99,4);
  if(!ad){box(36,62,28,57,5,'#cc3350');box(36,62,28,5,2,'#ead4df');line(38,97,62,85,'#fff5e7',4);for(let k=0;k<7;k++)box(25+9*k,119+k%2*5,8,8,2,'#bdedf3');}
  box(19,129,76,20,3,'#240d23ed');text(T('店内广告 · 经典款','AD · CLASSIC'),57,139,8.5,'#fff3df',800,'center');
  if(notes){c.save();c.globalAlpha=.95;c.drawImage(notes,463,46,160,107);c.restore();}
  paper(472,64,-.11,75,40,'#ffbf9c','#5557b6',[T('留到早班','HOLD FOR AM'),T('清点前别拿','Do not take')]);
  paper(537,85,.09,81,52,'#fff1a4','#e4ac38',[T('23:50 停电','23:50 Power out'),T('00:00 来电','00:00 Power on'),T('00:01 发现空位','00:01 Can gone')]);
  if(s.detail<0){
   box(105,56,237,89,7,'#102530ed','#82b3bc');text(T('现场 / 冷柜最里侧','SCENE / BACK OF THE COOLER'),117,70,9.5,'#8ff1d3',850);
   text(T('最后一罐无糖可乐，不见了。','The last sugar-free cola is gone.'),117,89,14,'#fff6e4',800,'left',217);
   text(T('午夜停电十分钟，只亮着应急灯。','The power was out for ten minutes.'),117,110,10.4,'#d8eced',500,'left',216);
   text(T('这罐本来留给早班清点。','Only the emergency lights stayed on.'),117,127,10.4,'#d8eced',500,'left',216);
   box(355,72,72,56,6,'#17303bad','#dffcf0');c.save();c.setLineDash([3,3]);box(379,78,22,35,5,null,'#dffcf0');c.restore();line(359,115,423,115,'#e5e9cb',2);starHalf(390,112,-1,'#ffe49d');text(T('空罐位','EMPTY SLOT'),390,137,9,'#fff7e1',800,'center');
  }else{
   box(104,51,350,99,7,'#112735f5','#8ec8c2');text(T('现场特写 / 留货贴只有这一份','CLOSE-UP / ONE MATCHING HOLD STICKER'),114,62,9,'#a3eed7',850);
   box(113,71,101,55,5,'#233d49','#6d929a');for(let j=0;j<5;j++)line(119,77+j*9,208,77+j*9,'#304e5a');c.save();c.setLineDash([3,3]);box(153,77,24,36,5,'#152a36','#9fced0');c.restore();line(118,115,209,115,'#acc7c6',2);box(155,106,10,10,1,'#fff1a4');starHalf(165,111,-1,'#ae6034');
   line(216,99,248,99,'#8ff1d3',2);poly([[248,95],[254,99],[248,103]],'#8ff1d3');dot(231,99,10,'#15313b');starHalf(231,99,-1,'#ffdf86');starHalf(231,99,1,'#ffdf86');
   box(256,71,187,55,5,'#25394a','#6d929a');box(302,86,91,36,7,'#577b91','#b8e8dc');box(308,80,79,20,8,'#142632','#92c7c4');line(311,116,385,116,'#88aab3');box(336,77,23,34,5,'#20202c','#b8d4d5');box(336,77,23,6,4,'#b1c4c5');box(344,78,7,3,2,null,'#4e6b76');text(T('无糖','ZERO'),347,90,7,'#c3f5dc',850,'center');box(349,96,10,10,1,'#fff1a4');starHalf(349,101,1,'#ae6034');box(372,102,28,15,2,'#fff1a4');text(L(names[1]),386,110,8,'#392f23',850,'center');
   text(T('冷柜空位 · 半颗星','Shelf stub · half star'),164,137,9,'#e8f3ef',700,'center');text(T('保冷袋 · 小乔名牌 / 罐没开','Qiao’s cooler bag / seal intact'),349,137,9.5,'#e8f3ef',700,'center');
  }
  for(let i=0;i<4;i++){const x=12+i*156,active=s.stage===3&&s.sel===i;box(x,162,148,42,6,panel,active?accent:edge);portrait(x+5,167,i);text(L(names[i]),x+43,174,12,ink,850);text(L(jobs[i]),x+43,191,9.3,muted,600,'left',98);text('0'+(i+1),x+137,173,8,active?accent:muted,800,'right');}
  const ended=s.status!=='playing';
  box(12,211,256,122,8,panel,edge);box(275,211,353,122,8,panel,edge);
  if(!ended){
   box(20,218,29,17,4,accent);text(s.stage<3?'0'+(s.stage+1):'03b',34.5,227,9,light?'#fffdf4':'#172631',850,'center');text(L(stages[s.stage]),56,227,13,ink,850);
   options[s.stage].forEach((op,i)=>{const four=s.stage===3,h=four?18:23,y=239+i*(four?21:28);const active=i===s.sel;
    box(20,y,240,h,4,active?(light?'#dbf1e7':'#294b49'):bg,active?accent:edge);text(String.fromCharCode(65+i),31,y+h/2,9,active?accent:muted,850,'center');line(42,y+4,42,y+h-4,active?accent:edge);text(L(op),49,y+h/2,11,ink,active?750:500,'left',185);if(active)text('›',248,y+h/2,13,accent,900,'center');
   });
  }else{
   const win=s.status==='win',cc=win?accent:warn;box(20,219,240,105,6,bg);line(29,229,29,313,cc,3);text(win?T('结案 / 找对了！','CASE CLOSED / SOLVED!'):T('结案 / 精力用完','CASE CLOSED / OUT OF ENERGY'),39,239,13,cc,850,'left',211);
   const arr=win?[T('小乔：「我嘴馋，想下班喝。」','Qiao: “I wanted it after my shift.”'),T('她趁停电把可乐藏进保冷袋。','She took it during the blackout.'),T('她交回了没开封的可乐。','She hands back the unopened can.')]:[T('早班来接手，这次没找出是谁。','The morning crew takes over.'),T('案子先搁着，不揭底。','The case remains unsolved.')];arr.forEach((a,i)=>text(a,39,261+i*17,11,ink,600,'left',211));
  }
  const msg=s.msg&&feedback[s.msg];
  let title, rows=[];
  if(msg&&!ended){title=[T('现场回话','RESPONSE'),s.msg.startsWith('ad')?accent:warn];rows=msg.map(L);if(s.detail>=0)rows.push(T('证物还在上方：半星拼合，袋上有小乔名牌。','Evidence above: matching star halves and Qiao’s tag.'));if(s.record>=0)rows.push(s.record===0?T('存档：23:52 记下作废，00:00 才补打。','Filed: void logged 23:52; printed at 00:00.'):T('存档：群聊自述未核实，三条否认时间异常。','Filed: chat accounts unverified; three timestamps off.'));}
  else if(s.stage===0){title=[T('案情便签 / 三个时间','CASE NOTES / THREE TIMES'),accent];rows=[T('23:50 停电，店里只剩应急灯。','23:50  Power out. Emergency lights only.'),T('00:00 来电，打印机恢复。','00:00  Power returns. The printer comes back on.'),T('00:01 发现冷柜最里侧空了。','00:01  The spot at the back of the cooler is empty.'),T('店长发来消息。四位嫌疑人都在上面。','The manager texts. The four suspects are above.')];}
  else if(s.stage===1&&s.record===1){title=[T('查到 / 群聊和门口时间 · 自述没核实','FOUND / CHAT & DOOR TIMES · UNVERIFIED'),accent];rows=[T('23:51 老马：经过门口看了货架，买烟后走了。','23:51 Ma: Passed the door, looked in, bought smokes and left.'),T('23:52 小乔：一直在收银台，还打印了作废票。','23:52 Qiao: Stayed at the till, says she printed a void slip.'),T('23:53 阿洛：之前在后仓，后来在门口等打卡。','23:53 A-Luo: Left the stockroom, waited to clock out by the door.'),T('23:55 阿圆：停电前结账，拎熟食在门口等车。','23:55 A-Yuan: Paid before the outage, then waited for a ride.'),T('23:58 店长疑听到柜门响；机油印是老马自述。','23:58 Manager heard a possible door sound. Oil mark: Ma’s claim.'),T('三条否认列在 00:01 后，却标 23:02–04，别拿来排先后。','Three denials listed after 00:01 say 23:02–04. Don’t use that order.')];}
  else if(s.stage===1){title=[T('查到 / 作废小票','FOUND / VOID SLIP'),accent];rows=[T('小乔：「23:52 我在打印小票，没离开柜台。」','Qiao: “I printed it at 23:52. I never left the till.”'),T('23:52 备用电只够收银机记下作废。','23:52  Backup power lets the till log the void.'),T('00:00 来电后，打印机才把票补打出来。','00:00  The power returns and the printer prints it.'),T('票不能证明小乔一直在柜台，也不能单凭它定人。','The slip proves neither where Qiao was nor who took the can.')];}
  else{
   title=[ended?T('证物存档','EVIDENCE FILE'):T('证物栏 / 实物比猜测管用','EVIDENCE / LOOK AT WHAT MATCHES'),accent];
   if(s.answer===0)rows.push(T('小乔：「票是来电才出的……我中途离开过柜台。」','Qiao: “It printed when power came back… I did leave the till.”'));
   if(s.answer===1)rows.push(T('店长：「23:58 像是柜门响了。我没看见人。」','Manager: “At 23:58 I heard what might be the door. I saw no one.”'));
   if(ended&&s.status==='lose'&&msg)rows=[...msg.map(L),...rows];
   if(s.status!=='lose'){
    rows.push(s.detail===1?T('空位存根 → 袋口：两半星正好拼成一颗。','Shelf stub → bag: the halves make a whole star.'):T('袋口：无糖罐的半星留货贴，正好对上空位存根。','Open bag: the sugar-free can’s sticker matches the shelf stub.'));
    rows.push(T('只有一张这样的留货贴；罐没开，袋上写着小乔。','Only one such sticker. Can sealed, bag tagged “Qiao”.'));
   }
   if(s.record===0)rows.push(T('存档：23:52 记下作废，00:00 才补打。','Filed: void logged 23:52; printed at 00:00.'));
   if(s.record===1)rows.push(T('存档：群聊自述未核实，三条否认时间异常。','Filed: chat accounts unverified; three timestamps off.'));
  }
  if(s.flash&&msg){c.save();c.globalAlpha=s.flash/24;box(275.5,211.5,352,121,8,null,title[1]);c.restore();}
  text(title[0],287,227,12,title[1],850,'left',329);line(287,236,616,236,edge);
  rows.forEach((r,i)=>{const tight=rows.length>4,y=247+i*(tight?14:19);dot(289,y,1.5,i===0?title[1]:muted);text(r,296,y,en?10:10.6,i===0?ink:muted,i===0?680:550,'left',320);});
  const button=(x,w,k)=>{box(x,339,w,15,4,panel,edge);text(k,x+w/2,347,9,ink,750,'center');};
  if(!ended){button(12,24,'◀');button(39,24,'▶');text(T('选项','SELECT'),70,347,9,muted,750);button(111,42,'Enter');text(T('确认','CONFIRM'),160,347,9,muted,750);}
  else text(T('案件已结算','CASE COMPLETE'),13,347,9,muted,750);
  text(T('冷柜调查  /  午夜班','COOLER INVESTIGATION  /  NIGHT SHIFT'),627,347,9,muted,800,'right');
  c.restore();
 }
 return {reset,update,draw};
}
