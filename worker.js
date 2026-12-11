const M15 = 900000, H4 = 14400000, MARKET = "https://api.bybit.com/v5/market/";
const at = ms => new Date(ms + 10800000).toISOString().slice(0, 16).replace("T", " ") + " МСК";
const roundDown = (n, step) => Math.floor(n / step) * step;
const roundUp = (n, step) => Math.ceil(n / step) * step;
const digits = x => Math.max(0, ((String(x).split(".")[1] || "").length));
const nfmt = (x, step) => x.toFixed(digits(step));
function params(e) {
  const num = (k, fallback) => Number(e[k] ?? fallback);
  const c = { balance: num("BALANCE", 240), risk: num("RISK", .5),
    entry: num("ENTRY_FEE", .0605), exit: num("EXIT_FEE", .0605),
    slip: num("SLIP", .03), rr: num("MIN_RR", 2) };
  if (!Object.values(c).every(Number.isFinite) || c.balance <= 0 ||
      !(c.risk > 0 && c.risk <= 2) || c.rr < 1 ||
      [c.entry, c.exit, c.slip].some(x => x < 0 || x >= 1))
    throw Error("Проверь переменные баланса, риска, комиссий и R/R.");
  for (const k of ["risk","entry","exit","slip"]) c[k] /= 100;
  return c;
}
async function market(path, args = {}) {
  const u = new URL(MARKET + path);
  for (const [k,v] of Object.entries({ category:"linear", symbol:"BTCUSDT", ...args })) u.searchParams.set(k,v);
  let r;
  try { r = await fetch(u, {signal:AbortSignal.timeout(10000)}); }
  catch { throw Error("Публичный API Bybit не ответил."); }
  if (!r.ok) throw Error("Bybit: HTTP " + r.status);
  const j = await r.json();
  if (j.retCode !== 0) throw Error("Bybit: retCode " + Number(j.retCode));
  return j;
}
function bars(raw, tf, end) {
  const xs = [...new Map(raw.filter(x => Number(x[0])+tf<=end)
    .map(x => [Number(x[0]), { t:+x[0], o:+x[1], h:+x[2], l:+x[3], c:+x[4] }])).values()].sort((a,b)=>a.t-b.t);
  if (xs.length < 201 || xs.at(-1).t+tf !== Math.floor(end/tf)*tf ||
      xs.some((x,i) => !(x.l>0 && x.l<=Math.min(x.c,x.o) && Math.max(x.c,x.o)<=x.h) || (i && x.t-xs[i-1].t!==tf)))
    throw Error("Рыночные свечи устарели, повреждены или есть пропуск.");
  return xs;
}
function ema(xs,n) {
  let a = xs.slice(0,n).reduce((x,y)=>x+y.c,0)/n;
  const out = [a];
  for (const x of xs.slice(n)) { a+=2/(n+1)*(x.c-a); out.push(a); }
  return out;
}
function setup(h,x,tick) {
  const fast=ema(h,50).at(-1), slow=ema(h,200).at(-1), c4=h.at(-1).c;
  const long=c4>fast && fast>slow, short=c4<fast && fast<slow;
  if (!long && !short) return null;
  const a=x.at(-1), b=x.at(-2), e=ema(x,20), hist=x.slice(-97,-1);
  const nearby=(i)=>[hist[i-2],hist[i-1],hist[i+1],hist[i+2]];
  const ext = hist.slice(2,-2).filter((z,k)=>long
    ? z.h>a.h && nearby(k+2).every(y=>z.h>y.h)
    : z.l<a.l && nearby(k+2).every(y=>z.l<y.l));
  if (!ext.length) return null;
  const buf=Math.max(tick,x.slice(-15,-1).reduce((s,z)=>s+z.h-z.l,0)/14*.15);
  if (long && b.c<=e.at(-2) && a.c>e.at(-1) && a.c>b.h)
    return {long, sl:roundDown(Math.min(...x.slice(-3).map(z=>z.l))-buf,tick),
      tp:roundDown(Math.min(...ext.map(z=>z.h))-tick,tick), trigger:a.c};
  if (short && b.c>=e.at(-2) && a.c<e.at(-1) && a.c<b.l)
    return {long, sl:roundUp(Math.max(...x.slice(-3).map(z=>z.h))+buf,tick),
      tp:roundUp(Math.max(...ext.map(z=>z.l))+tick,tick), trigger:a.c};
  return null;
}
function trendDirection(h) {
  const close=h.at(-1).c, fast=ema(h,50).at(-1), slow=ema(h,200).at(-1);
  return close>fast&&fast>slow?1:close<fast&&fast<slow?-1:0;
}
function breakoutSetup(h,x,tick,bias=trendDirection(h),j=h.length-1,i=x.length-1) {
  if(!bias||i<24)return null;
  const long=bias===1,a=x[i];
  let hi=-Infinity,lo=Infinity,mean=0;
  for(let k=i-24;k<i;k++){
    const b=x[k];hi=Math.max(hi,b.h);lo=Math.min(lo,b.l);mean+=b.h-b.l;
  }
  mean/=24;
  if(!(mean>0&&a.h>a.l))return null;
  const level=long?hi:lo, pad=Math.max(tick,mean*.10);
  if(long?!(a.c>=hi+pad&&a.c-a.o>=.60*mean&&(a.h-a.c)<=(a.h-a.l)/3):
          !(a.c<=lo-pad&&a.o-a.c>=.60*mean&&(a.c-a.l)<=(a.h-a.l)/3))return null;
  let tp=long?Infinity:-Infinity;
  function pivots(candles,first,last,edge){
    // Pivot and both confirmation candles must precede the signal (or be closed 4H candles).
    for(let k=Math.max(2,first);k<=last-2;k++){
      const p=candles[k], n1=candles[k-1], n2=candles[k-2], n3=candles[k+1], n4=candles[k+2];
      if(long&&p.h>=edge+tick*2&&p.h<tp&&p.h>Math.max(n1.h,n2.h,n3.h,n4.h))tp=p.h;
      if(!long&&p.l<=edge-tick*2&&p.l>tp&&p.l<Math.min(n1.l,n2.l,n3.l,n4.l))tp=p.l;
    }
  }
  pivots(x,i-192,i-1,long?a.h:a.l);
  pivots(h,j-119,j,long?a.h:a.l);
  if(!Number.isFinite(tp))return null;
  const buffer=Math.max(tick,mean*.15);
  const sl=long?roundDown(Math.min(level,a.l)-buffer,tick):roundUp(Math.max(level,a.h)+buffer,tick);
  const target=long?roundDown(tp-tick,tick):roundUp(tp+tick,tick);
  return {long,sl,tp:target,trigger:a.c,breakLevel:level,strategy:"BREAKOUT"};
}
function calc(z, price, lot, c) {
  const {long, sl, tp, trigger}=z, d=long?1:-1;
  const [lo,hi]=long?[sl,tp]:[tp,sl];
  const e=price*(1+d*c.slip), stop=sl*(1-d*c.slip);
  if (!(lo<price && price<hi && lo<e && e<hi) || Math.abs(price/trigger-1)>.0025 ||
      (z.breakLevel!==undefined && (long?price<=z.breakLevel:price>=z.breakLevel))) return null;
  const loss=d*(e-stop)+e*c.entry+stop*c.exit;
  const gain=d*(tp-e)-e*c.entry-tp*c.exit;
  const rr=gain/loss, cost=e*(1+c.entry)+Math.max(e,stop,tp)*c.exit;
  const step=Number(lot.qtyStep), cap=Number(lot.maxMktOrderQty);
  const rawQty=Math.min(c.balance*c.risk/loss,c.balance/cost,cap);
  const qty=roundDown(rawQty,step);
  if (!(step>0 && rawQty>=qty && qty>=Number(lot.minOrderQty) &&
        qty*price>=Number(lot.minNotionalValue) && qty>0 && rr>=c.rr)) return null;
  return {qty, step, rr, loss:qty*loss, gain:qty*gain};
}
const scenarioName=z=>z.strategy==="BREAKOUT"?"Пробой":"EMA20";
function explainSetup(h,x,tick,classic,expanded,breakout) {
  const close=h.at(-1).c, a=x.at(-1), prev=x.at(-2);
  const f=ema(h,50).at(-1), s=ema(h,200).at(-1);
  const dir=close>f&&f>s?1:close<f&&f<s?-1:0;
  const n=v=>nfmt(v,tick);
  const parts=["4H: "+(dir===1?"лонг":dir===-1?"шорт":"нет направления")+
    " (закрытие "+n(close)+", EMA50 "+n(f)+", EMA200 "+n(s)+")."];
  if(!dir){
    parts.push("Ход проверки: цена, EMA50 и EMA200 не выстроились в одну сторону. Сетап 15m не оценивается.");
    return parts;
  }
  const short=dir<0, e=ema(x,20), edge=short?prev.l:prev.h;
  if(classic)parts.push("EMA20: формация подтверждена.");
  else if(short?prev.c<e.at(-2):prev.c>e.at(-2))
    parts.push("EMA20: предыдущая свеча не закрылась с нужной стороны средней.");
  else if(short?a.c>=e.at(-1):a.c<=e.at(-1))
    parts.push("EMA20: закрытие 15m "+n(a.c)+" не вернулось "+(short?"ниже":"выше")+" EMA20 "+n(e.at(-1))+".");
  else if(short?a.c>=edge:a.c<=edge)
    parts.push("EMA20: закрытие 15m "+n(a.c)+" не пробило "+(short?"минимум ":"максимум ")+n(edge)+" прошлой свечи.");
  else parts.push("EMA20: подтверждение есть, но впереди нет подходящей цели по структуре.");
  const prev24=x.slice(-25,-1), hi=Math.max(...prev24.map(b=>b.h)), lo=Math.min(...prev24.map(b=>b.l));
  const avg=prev24.reduce((sum,b)=>sum+b.h-b.l,0)/24, pad=Math.max(tick,avg*.10);
  const threshold=short?roundDown(lo-pad,tick):roundUp(hi+pad,tick);
  parts.push("Диапазон 6ч: "+n(lo)+"–"+n(hi)+". Для пробоя "+(short?"вниз":"вверх")+" нужно закрытие "+(short?"не выше ":"не ниже ")+n(threshold)+".");
  if(!expanded)parts.push("Пробой выключен: это справочный уровень.");
  else if(breakout)parts.push("Пробой: формация подтверждена.");
  else if(short?a.c>lo-pad:a.c<hi+pad)
    parts.push("Пробой: закрытие 15m "+n(a.c)+" не дошло до уровня подтверждения.");
  else if(!(a.h>a.l)|| (short?(a.o-a.c)<.60*avg||(a.c-a.l)>(a.h-a.l)/3:
                                      (a.c-a.o)<.60*avg||(a.h-a.c)>(a.h-a.l)/3))
    parts.push("Пробой: уровень пройден, но тело свечи или положение закрытия не подтверждают импульс.");
  else parts.push("Пробой: импульс есть, но впереди нет подходящей цели по структуре.");
  return parts;
}
function explainPlan(z,price,lot,c,tick) {
  const n=v=>nfmt(v,tick), label=scenarioName(z)+": ";
  const long=z.long,d=long?1:-1;
  if(!Number.isFinite(price)||price<=0)return label+"Bybit не вернул подходящую котировку.";
  if(z.breakLevel!==undefined&&(long?price<=z.breakLevel:price>=z.breakLevel))
    return label+"котировка "+n(price)+" вернулась к границе "+n(z.breakLevel)+" или внутрь диапазона.";
  const [lo,hi]=long?[z.sl,z.tp]:[z.tp,z.sl];
  const e=price*(1+d*c.slip), s=z.sl*(1-d*c.slip);
  if(!(lo<price&&price<hi&&lo<e&&e<hi))return label+"котировка "+n(price)+" с учётом проскальзывания вне зоны между SL и TP.";
  const distance=Math.abs(price/z.trigger-1);
  if(distance>.0025)return label+"котировка ушла на "+(distance*100).toFixed(2)+"% от закрытия 15m; предел 0,25%.";
  const loss=d*(e-s)+e*c.entry+s*c.exit, gain=d*(z.tp-e)-e*c.entry-z.tp*c.exit;
  const rr=gain/loss;
  if(rr<c.rr)return label+"чистый R/R "+(rr>0?"1:"+rr.toFixed(2):"не положительный")+"; порог 1:"+c.rr+".";
  const step=Number(lot.qtyStep), minQty=Number(lot.minOrderQty), minValue=Number(lot.minNotionalValue), cap=Number(lot.maxMktOrderQty);
  if(!(step>0&&minQty>=0&&minValue>=0&&cap>0))return label+"нет корректных ограничений объёма от Bybit.";
  const min=Math.max(step,roundUp(Math.max(minQty,minValue/price),step));
  const risk=loss*min,budget=c.balance*c.risk, funds=(e*(1+c.entry)+Math.max(e,s,z.tp)*c.exit)*min;
  const failures=[];
  if(min>cap)failures.push("минимальный объём больше максимума Bybit");
  if(risk>budget+1e-10)failures.push("риск "+risk.toFixed(3)+" USDT выше лимита "+budget.toFixed(3)+" USDT");
  if(funds>c.balance+1e-10)failures.push("нужно "+funds.toFixed(2)+" USDT при "+c.balance.toFixed(2)+" USDT в настройках (1×)");
  return label+"для минимального ордера "+nfmt(min,step)+" BTC "+(failures.length?failures.join("; "):"расчётный объём не проходит после округления до шага Bybit")+".";
}

async function scan(env, detailed=false) {
  const c=params(env);
  const [spec,r15,r4]=await Promise.all([
    market("instruments-info"),market("kline",{interval:15,limit:400}),
    market("kline",{interval:240,limit:400})]);
  const s=spec.result.list[0], t=r15.time;
  if (s?.status!=="Trading" || s.settleCoin!=="USDT") throw Error("BTCUSDT недоступен.");
  if (!(Math.abs(Date.now()-t)<120000)) throw Error("Ответ Bybit устарел.");
  const x=bars(r15.result.list,M15,t), end=x.at(-1).t+M15;
  const h=bars(r4.result.list,H4,end), tick=Number(s.priceFilter.tickSize);
  if (!(tick>0)) throw Error("Нет шага цены.");
  const classic=setup(h,x,tick);
  const expanded=env.SIGNAL_MODE==="expanded";
  const fresh=expanded?breakoutSetup(h,x,tick):null;
  const choices=[classic,fresh].filter(Boolean);
  const no = (reason,tail=[]) => {
    const status="BTCUSDT | "+at(end)+"\nНет сигнала: "+reason;
    const details=detailed?[...explainSetup(h,x,tick,classic,expanded,fresh),...tail]:[];
    return {end,text:null,status,detail:details.length?status+"\n\n"+details.join("\n"):status};
  };
  if (!choices.length) return no(expanded?"нет подтверждённого возврата за EMA20 или пробоя диапазона.":"нет подтверждённого сетапа 4H/15m.");
  const now=r15.result.list.find(a=>+a[0]===end);
  if (!now) throw Error("Нет текущей свечи для проверки отмены.");
  const valid=choices.filter(z=>+now[3]>Math.min(z.sl,z.tp)&&+now[2]<Math.max(z.sl,z.tp));
  const timedOut=()=>choices.filter(z=>!valid.includes(z)).map(z=>{
    const stop=z.long?+now[3]<=z.sl:+now[2]>=z.sl;
    const target=z.long?+now[2]>=z.tp:+now[3]<=z.tp;
    const levels=[stop?"SL "+nfmt(z.sl,tick):"",target?"TP "+nfmt(z.tp,tick):""].filter(Boolean).join(" и ");
    return scenarioName(z)+": после закрытия свечи цена уже коснулась "+levels+".";
  });
  if(!valid.length)return no("свеча уже коснулась SL или TP после подтверждения.",detailed?timedOut():[]);
  const qr=await market("tickers");
  if (!(end<=qr.time && qr.time<end+M15 && Math.abs(Date.now()-qr.time)<120000))
    throw Error("Котировка устарела.");
  const q=qr.result.list[0];
  const planned=valid.map(z=>{
    const price=Number(z.long?q.ask1Price:q.bid1Price);
    return {z,price,p:calc(z,price,s.lotSizeFilter,c)};
  });
  const result=planned.find(x=>x.p);
  if (!result) return no("ни один подтверждённый сетап не прошёл расчёт сделки.",
    detailed?[...timedOut(),...planned.map(x=>explainPlan(x.z,x.price,s.lotSizeFilter,c,tick))]:[]);
  const {z,price,p}=result;
  const text=[
    "BTCUSDT | "+(z.long?"LONG":"SHORT")+" | "+at(end),
    z.strategy==="BREAKOUT"
      ?"Сетап: пробой 6-часового диапазона на 15m по тренду 4H. Граница: "+nfmt(z.breakLevel,tick)
      :"Сетап: возврат за EMA20 на 15m в направлении тренда 4H.",
    "Entry (котировка): "+nfmt(price,tick), "SL: "+nfmt(z.sl,tick),
    "TP: "+nfmt(z.tp,tick), "Объём: "+nfmt(p.qty,p.step)+" BTC при 1×",
    "Чистый R/R 1:"+p.rr.toFixed(2)+" | убыток ~"+p.loss.toFixed(2)+" USDT | прибыль ~"+p.gain.toFixed(2)+" USDT",
    "Отмена до входа: SL/TP уже задет или наступило "+at(end+M15)+". "+
      (z.strategy==="BREAKOUT"?"Если цена вернулась внутрь диапазона, не входи. ":"")+"Если цена ушла, пересчитай.",
    "Funding не учтён. Фактический убыток может быть больше. Ордера только вручную."].join("\n");
  return {end,text,status:text,model:makeRow(end,qr.time,z,p,price,c)};
}
async function tg(e,method,data) {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(e.BOT_TOKEN||"")) throw Error("Добавь BOT_TOKEN как Secret.");
  let r;
  try { r=await fetch("https://api.telegram.org/bot"+e.BOT_TOKEN+"/"+method,{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data),
    signal:AbortSignal.timeout(10000)}); }
  catch { throw Error("Telegram Bot API не ответил."); }
  if (!r.ok) throw Error("Telegram Bot API: HTTP "+r.status);
  const j=await r.json();
  if (!j.ok) throw Error("Telegram отклонил запрос.");
  return j.result;
}
const send = (e,text,extra={}) => {
  if (!/^[1-9]\d{0,15}$/.test(e.CHAT_ID||"")) throw Error("Добавь CHAT_ID своего личного чата.");
  return tg(e,"sendMessage",{chat_id:e.CHAT_ID,text,...extra});
};
const plain=(text,status=200)=>new Response(text,{status,headers:{
  "content-type":"text/plain; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
const form='<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><h2>BTCUSDT private setup</h2><form method="post"><label>Код настройки <input type="password" name="key" required></label> <select name="action"><option value="link">Узнать CHAT_ID</option><option value="test">Тест Telegram и Bybit</option><option value="enable_keyboard">Включить кнопку в Telegram</option><option value="history">Бэктест за 30 дней</option><option value="history7">Бэктест за 7 дней</option><option value="journal">Журнал и CSV</option></select> <button>Запустить</button></form>';
function same(a,b) {
  if (a.length!==b.length) return false;
  let diff=0;
  for(let i=0;i<a.length;i++) diff|=a.charCodeAt(i)^b.charCodeAt(i);
  return diff===0;
}
const DAY=86400000, M1=60000, HORIZON=DAY;
const dayKey=ms=>"sig:"+new Date(ms).toISOString().slice(0,10);
const tags={WAIT:"ожидает входа",OPEN:"открыта (модель)",NO_FILL:"не было входа",CANCEL:"отмена до входа",SL:"стоп",TP:"цель",TIME:"выход по времени"};
function makeRow(end, issued, z, p, price, c) {
  return {end,issued,side:z.long?"LONG":"SHORT",strategy:z.strategy||"EMA20",price,sl:z.sl,tp:z.tp,qty:p.qty,
    entryFee:c.entry,exitFee:c.exit,slip:c.slip,risk:p.loss,state:"WAIT",
    scanAt:Math.ceil((issued+1)/M1)*M1,expire:end+M15};
}
function finish(a,state,t,price) {
  a.state=state;
  a.closed=t;
  if (price===undefined) return;
  const long=a.side==="LONG", d=long?1:-1;
  const execExit=state==="TP"?price:price*(1-d*a.slip);
  const execEntry=a.price*(1+d*a.slip);
  a.pnl=a.qty*(d*(execExit-execEntry)-execEntry*a.entryFee-execExit*a.exitFee);
  a.r=a.pnl/a.risk;
}
function advance(a,bars,tf,knownOpen=false) {
  const long=a.side==="LONG";
  for (const b of bars) {
    if (b.t<a.scanAt) continue;
    if (b.t!==a.scanAt) break; // hold on data gaps, never invent a fill
    const stop=long?b.l<=a.sl:b.h>=a.sl;
    const target=long?b.h>=a.tp:b.l<=a.tp;
    const stopAtOpen=long?b.o<=a.sl:b.o>=a.sl;
    const targetAtOpen=long?b.o>=a.tp:b.o<=a.tp;
    let atOpen=a.state==="OPEN";
    if (a.state==="WAIT") {
      if (b.t>=a.expire) {finish(a,"NO_FILL",a.expire);break;}
      if (stopAtOpen || targetAtOpen) {finish(a,"CANCEL",b.t);break;}
      const fill=knownOpen || (long?b.l<a.price:b.h>a.price);
      if (!fill && (stop||target)) {finish(a,"CANCEL",b.t+tf);break;}
      if (!fill) {a.scanAt=b.t+tf;continue;}
      atOpen=knownOpen || (long?b.o<a.price:b.o>a.price);
      a.state="OPEN";a.opened=b.t;
    }
    // A gap at the open precedes intrabar extremes. Otherwise score ambiguous SL/TP as SL.
    if (atOpen && stopAtOpen) {finish(a,"SL",b.t,b.o);break;}
    if (atOpen && targetAtOpen) {finish(a,"TP",b.t,a.tp);break;}
    if (stop) {finish(a,"SL",b.t+tf,a.sl);break;}
    if (target && atOpen) {finish(a,"TP",b.t+tf,a.tp);break;}
    if (b.t+tf>=a.opened+HORIZON) {finish(a,"TIME",b.t+tf,b.c);break;}
    a.scanAt=b.t+tf;
  }
}
function convert(rows,start,end,tf) {
  const seen=new Map();
  for(const a of rows) {
    const [t,o,h,l,c]=a.map(Number);
    if(t>=start && t+tf<=end && o>0 && c>0 && l<=Math.min(o,c) && h>=Math.max(o,c))
      seen.set(t,{t,o,h,l,c});
  }
  return [...seen.values()].sort((a,b)=>a.t-b.t);
}
async function range(interval,start,end) {
  const tf=interval*M1, pending=[];
  for(let t=start;t<end;t+=1000*tf) {
    pending.push(market("kline",{interval,start:t,end:Math.min(t+1000*tf,end)-1,limit:1000}));
  }
  const sets=await Promise.all(pending);
  return convert(sets.flatMap(s=>s.result.list),start,end,tf);
}
function requireFull(xs,start,end,tf) {
  if(xs.length!==(end-start)/tf || xs.some((b,i)=>b.t!==start+i*tf))
    throw Error("В истории пропущены свечи. Результат не рассчитан.");
}
function sayStats(rows,forward=false) {
  const all=rows.filter(x=>Number.isFinite(x.r)).sort((a,b)=>a.closed-b.closed);
  const sum=all.reduce((s,x)=>s+x.r,0), win=all.filter(x=>x.r>0).length;
  let value=0,peak=0,dd=0;
  if (!forward) for(const x of all) {value+=x.r;peak=Math.max(peak,value);dd=Math.max(dd,peak-value);}
  const count=state=>rows.filter(x=>x.state===state).length;
  return [
    "Записей: "+rows.length+" | закрытых: "+all.length,
    "TP: "+count("TP")+" | SL: "+count("SL")+" | по времени: "+count("TIME"),
    ...(forward?["Без входа: "+(count("NO_FILL")+count("CANCEL"))+" | ожидают: "+count("WAIT")+" | открыты: "+count("OPEN")]:[]),
    all.length?"Доля прибыльных: "+(100*win/all.length).toFixed(1)+"% | средний результат: "+(sum/all.length).toFixed(2)+"R":"Закрытых исходов пока нет.",
    ...(all.length&&!forward?["Сумма: "+sum.toFixed(2)+"R | просадка по закрытым исходам: "+dd.toFixed(2)+"R"]:[])
  ].join("\n");
}
function table(rows) {
  const cols=["Закрытие сигнальной свечи","Сигнал выдан","Сторона","Сценарий","Котировка входа","SL","TP","BTC","Риск USDT","Состояние","Начало свечи входа","Исход зафиксирован","Результат USDT (модель)","Результат R"];
  return [cols.join(";"),...rows.map(x=>[at(x.end),at(x.issued),x.side,x.strategy||"EMA20",x.price,x.sl,x.tp,x.qty,x.risk.toFixed(4),
    tags[x.state]||(x.state==="SKIP"?"пропуск: уже есть позиция":"нет данных"),
    x.opened!==undefined?at(x.opened):"",x.closed!==undefined?at(x.closed):"",
    x.pnl?.toFixed(4)||"",x.r?.toFixed(4)||""].join(";"))].join("\r\n");
}
function renderResults(title,stats,note,rows) {
  // All fields rendered come from numeric data or fixed labels. Escape before inserting.
  const esc=x=>String(x).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
  const csv=encodeURIComponent("\ufeff"+table(rows));
  return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'+
    '<h2>'+esc(title)+'</h2><p>'+esc(note)+'</p><pre>'+esc(stats)+'</pre>'+
    '<p><a download="BTCUSDT.csv" href="data:text/csv;charset=utf-8,'+csv+'">Скачать журнал CSV</a></p><p><a href="/">Назад</a></p>',
    {headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","content-security-policy":"default-src 'none'; frame-ancestors 'none'"}});
}
function simulate(h,x,tick,lot,c,start) {
  const ret=[], ev=ema(x,20), biasCache=new Map();
  let active=null, j=0;
  for(let i=399;i+1<x.length;i++){
    const signal=x[i], end=signal.t+M15, b=x[i+1];
    if(end<start || b.t!==end) continue;
    while(j+1<h.length && h[j+1].t+H4<=end) j++;
    if(j<399 || h[j].t+H4>end) continue;
    if(!biasCache.has(j)){
      const hs=h.slice(j-399,j+1);
      const f=ema(hs,50).at(-1),s=ema(hs,200).at(-1),p=hs.at(-1).c;
      biasCache.set(j,p>f&&f>s?1:p<f&&f<s?-1:0);
    }
    const bias=biasCache.get(j), k=i-19;
    const trigger=bias===1?x[i-1].c<=ev[k-1]&&signal.c>ev[k]&&signal.c>x[i-1].h:
      bias===-1&&x[i-1].c>=ev[k-1]&&signal.c<ev[k]&&signal.c<x[i-1].l;
    if(trigger){
      const zz=setup(h.slice(j-399,j+1),x.slice(i-399,i+1),tick);
      if(zz){
        const p=calc(zz,b.o,lot,c);
        if(p){
          const a=makeRow(end,end,zz,p,b.o,c);a.scanAt=b.t;
          ret.push(a);
          if(active) a.state="SKIP";
          else active=a;
        }
      }
    }
    if(active) {
      advance(active,[b],M15,true);
      if(!["WAIT","OPEN"].includes(active.state)) active=null;
    }
  }
  return ret;
}
async function history(e,days=30) {
  const c=params(e), end=Math.floor(Date.now()/M15)*M15, start=end-days*DAY;
  const hEnd=Math.floor(end/H4)*H4, hStart=Math.floor(start/H4)*H4-400*H4;
  const xStart=start-400*M15;
  const [m,x,h]=await Promise.all([market("instruments-info"),range(15,xStart,end),range(240,hStart,hEnd)]);
  requireFull(x,xStart,end,M15);requireFull(h,hStart,hEnd,H4);
  const instrument=m.result.list[0], tick=Number(instrument?.priceFilter?.tickSize);
  if (!(tick>0)) throw Error("Нет параметров BTCUSDT.");
  const rows=simulate(h,x,tick,instrument.lotSizeFilter,c,start);
  return renderResults("Бэктест BTCUSDT · "+days+" дн.",sayStats(rows),
    at(start)+" → "+at(end)+". Вход по открытию следующей 15m вместо исторического bid/ask. Одна позиция за раз, максимум 24 ч; если внутри свечи порядок SL/TP неизвестен, считаем стоп. Комиссии и заданное проскальзывание учтены, funding нет. Просадка только по закрытым исходам. Это приближение, не обещание доходности.",rows);
}
async function readDay(e,t) {
  return (await e.JOURNAL.get(dayKey(t),"json"))||[];
}
async function journalUpdate(e,newRow) {
  if (!e.JOURNAL) return;
  const now=Date.now(), end=Math.floor(now/M1)*M1;
  const days=[now-2*DAY,now-DAY,now];
  const bucket=await Promise.all(days.map(t=>readDay(e,t)));
  const active=bucket.flat().filter(x=>["WAIT","OPEN"].includes(x.state));
  const pendingStart=active.length?Math.min(...active.map(x=>x.scanAt)):end;
  const start=Math.max(end-2*DAY,pendingStart);
  let candles=[];
  if(start<end) candles=await range(1,start,end);
  await Promise.all(bucket.map(async(rows,i)=>{
    const old=JSON.stringify(rows);
    for(const a of rows) {
      if(!["WAIT","OPEN"].includes(a.state)) continue;
      if(a.scanAt<start || a.scanAt+30*60*M1<end&&!candles.some(b=>b.t===a.scanAt)){
        finish(a,"UNKNOWN",end);continue;
      }
      advance(a,candles,M1);
    }
    if(newRow&&dayKey(days[i])===dayKey(newRow.issued)&&!rows.some(x=>x.end===newRow.end)) rows.push(newRow);
    const changed=JSON.stringify(rows);
    if(old!==changed) await e.JOURNAL.put(dayKey(days[i]),changed,{expirationTtl:45*86400});
  }));
}
async function journalRows(e) {
  if(!e.JOURNAL) throw Error("Журнал ещё не подключён: нужен KV с именем JOURNAL.");
  const now=Date.now();
  return (await Promise.all(Array.from({length:7},(_,i)=>readDay(e,now-i*DAY))))
    .flat().sort((a,b)=>a.end-b.end);
}
async function journalPage(e) {
  const rows=await journalRows(e);
  return renderResults("Журнал виртуальных сигналов · 7 календарных дней (UTC)",sayStats(rows,true),
    "Новые сигналы после подключения KV, не сделки на бирже. Модель ждёт пересечения цены входа на минутных свечах после публикации. Стартовый неполный интервал пропускается. Возможны проскальзывание и расхождения с реальным исполнением.",rows);
}

const button = "Проверить сейчас", journalButton = "Журнал";
const keyboard = {reply_markup:{keyboard:[[{text:button},{text:journalButton}]],resize_keyboard:true,is_persistent:true}};
const webhookPath = "/telegram-update";
async function webhookSecret(e) {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(e.BOT_TOKEN||"")) return "";
  const bytes=new TextEncoder().encode("btc-telegram-webhook-v1:"+e.BOT_TOKEN);
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
  return [...digest].map(n=>n.toString(16).padStart(2,"0")).join("");
}
async function enableKeyboard(e,origin) {
  if (!/^[1-9]\d{0,15}$/.test(e.CHAT_ID||"")) throw Error("Сначала настрой CHAT_ID.");
  const secret=await webhookSecret(e);
  if (!secret) throw Error("Добавь BOT_TOKEN как Secret.");
  const url=origin+webhookPath;
  const previous=await tg(e,"getWebhookInfo",{});
  if (previous?.url && previous.url!==url)
    throw Error("У бота уже настроен другой адрес для команд. Я его не менял.");
  await tg(e,"setWebhook",{url,secret_token:secret,allowed_updates:["message"],max_connections:2});
  await send(e,"✅ Кнопка подключена. «Проверить сейчас» — свежая проверка BTCUSDT. «Журнал» — сводка за 7 дней. Автоматические сигналы остаются включены.",keyboard);
  return plain("Кнопка отправлена в Telegram. Проверь «Проверить сейчас» или /check в личном чате бота.");
}
async function telegramUpdate(r,e,ctx) {
  if (r.method!=="POST") return plain("Not found",404);
  const expected=await webhookSecret(e);
  const got=r.headers.get("X-Telegram-Bot-Api-Secret-Token")||"";
  if (!expected || !same(got,expected)) return plain("Forbidden",403);
  let u;
  try { u=await r.json(); } catch { return plain("Invalid update",400); }
  const m=u?.message;
  if (!e.CHAT_ID || m?.chat?.type!=="private" || String(m.chat.id)!==e.CHAT_ID ||
      m.from?.is_bot || String(m.from?.id)!==e.CHAT_ID) return plain("OK");
  const command=(m.text||"").trim();
  if (![button,journalButton,"/check","/start","/help","/journal"].includes(command)) return plain("OK");
  const task=(async()=>{
    if (command==="/start" || command==="/help")
      return send(e,"«Проверить сейчас» или /check — свежая проверка. «Журнал» или /journal — сводка за 7 дней. Ордера бот не выставляет.",keyboard);
    let response;
    try {
      if(command===journalButton || command==="/journal") return await send(e,"Виртуальный журнал · 7 дней\n"+sayStats(await journalRows(e),true),keyboard);
      const result=await scan(e,true);
      response="Проверка по запросу\n"+(result.detail||result.status);
    } catch (err) {
      response="Не удалось проверить рынок: "+err.message;
    }
    await send(e,response,keyboard);
  })().catch(()=>console.warn("Telegram command: delivery failed"));
  ctx.waitUntil(task);
  return plain("OK");
}
async function admin(r,e) {
  const u=new URL(r.url);
  if (u.pathname!=="/") return plain("Not found",404);
  if (r.method==="GET") return new Response(form,{headers:{"content-type":"text/html; charset=utf-8",
    "cache-control":"no-store","content-security-policy":"default-src 'none'; form-action 'self'; frame-ancestors 'none'"}});
  if (r.method!=="POST" || r.headers.get("origin")!==u.origin) return plain("Forbidden",403);
  const ct=r.headers.get("content-type")||"";
  if (!ct.startsWith("application/x-www-form-urlencoded")) return plain("Unsupported",415);
  const length=Number(r.headers.get("content-length"));
  if (!(length>0 && length<=1024)) return plain("Invalid size",400);
  const f=new URLSearchParams(await r.text()), key=f.get("key")||"";
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(e.SETUP_KEY||"") || !same(key,e.SETUP_KEY))
    return plain("Неверный код настройки.",403);
  try {
    if (f.get("action")==="history") return await history(e);
    if (f.get("action")==="history7") return await history(e,7);
    if (f.get("action")==="journal") return await journalPage(e);
    if (f.get("action")==="enable_keyboard") return await enableKeyboard(e,u.origin);
    if (f.get("action")==="link") {
      const updates=await tg(e,"getUpdates",{limit:100,timeout:0,allowed_updates:["message"]});
      const ids=[...new Set(updates.map(x=>x.message).filter(m=>m?.chat?.type==="private" &&
        m.text==="/start "+key && Math.abs(Date.now()/1000-m.date)<1200).map(m=>m.chat.id))];
      return plain(ids.length===1 ? "CHAT_ID: "+ids[0] : "Чат не найден однозначно. Отправь /start и код одной строкой в личный чат бота.");
    }
    if (f.get("action")==="test") {
      await send(e,"✅ Telegram подключён. Проверяю публичные данные Bybit.");
      try { const s=await scan(e); return plain("Telegram: сообщение отправлено.\nBybit: данные получены.\n\n"+s.status); }
      catch(err) { return plain("Telegram: сообщение отправлено.\nBybit: "+err.message,502); }
    }
    return plain("Unknown action",400);
  } catch(err) { return plain(err.message,502); }
}
async function scheduled(controller,e) {
  if (!e.CHAT_ID) return;
  const result=await scan(e);
  // One planned execution per bar. Drop old invocations instead of sending a stale setup.
  const expected=Math.floor(controller.scheduledTime/M15)*M15;
  if (result.end!==expected || Date.now()-controller.scheduledTime>180000) return;
  if (result.text || e.NO_SIGNAL==="1") await send(e,result.text||result.status);
  try { await journalUpdate(e,result.model); }
  catch { console.warn("Virtual journal update failed; alerts were not blocked."); }
}
export default {
  fetch(r,e,ctx) {
    const path=new URL(r.url).pathname;
    if(path==="/diagnostic"&&r.method==="GET")return diagnosticPage();
    if(path==="/diagnostic-data")return diagnosticData(r,e);
    return path===webhookPath ? telegramUpdate(r,e,ctx) : admin(r,e);
  },
  scheduled
};

const DIAG_JS="const M1=60000,M15=900000,H4=14400000,HORIZON=86400000;\nconst tags={WAIT:\"ожидает входа\",OPEN:\"открыта (модель)\",NO_FILL:\"не было входа\",CANCEL:\"отмена до входа\",SL:\"стоп\",TP:\"цель\",TIME:\"выход по времени\"};\nconst at = ms => new Date(ms + 10800000).toISOString().slice(0, 16).replace(\"T\", \" \") + \" МСК\";\nconst roundDown = (n, step) => Math.floor(n / step) * step;\nconst roundUp = (n, step) => Math.ceil(n / step) * step;\nconst digits = x => Math.max(0, ((String(x).split(\".\")[1] || \"\").length));\nconst nfmt = (x, step) => x.toFixed(digits(step));\nfunction ema(xs,n) {\n  let a = xs.slice(0,n).reduce((x,y)=>x+y.c,0)/n;\n  const out = [a];\n  for (const x of xs.slice(n)) { a+=2/(n+1)*(x.c-a); out.push(a); }\n  return out;\n}\nfunction setup(h,x,tick) {\n  const fast=ema(h,50).at(-1), slow=ema(h,200).at(-1), c4=h.at(-1).c;\n  const long=c4>fast && fast>slow, short=c4<fast && fast<slow;\n  if (!long && !short) return null;\n  const a=x.at(-1), b=x.at(-2), e=ema(x,20), hist=x.slice(-97,-1);\n  const nearby=(i)=>[hist[i-2],hist[i-1],hist[i+1],hist[i+2]];\n  const ext = hist.slice(2,-2).filter((z,k)=>long\n    ? z.h>a.h && nearby(k+2).every(y=>z.h>y.h)\n    : z.l<a.l && nearby(k+2).every(y=>z.l<y.l));\n  if (!ext.length) return null;\n  const buf=Math.max(tick,x.slice(-15,-1).reduce((s,z)=>s+z.h-z.l,0)/14*.15);\n  if (long && b.c<=e.at(-2) && a.c>e.at(-1) && a.c>b.h)\n    return {long, sl:roundDown(Math.min(...x.slice(-3).map(z=>z.l))-buf,tick),\n      tp:roundDown(Math.min(...ext.map(z=>z.h))-tick,tick), trigger:a.c};\n  if (short && b.c>=e.at(-2) && a.c<e.at(-1) && a.c<b.l)\n    return {long, sl:roundUp(Math.max(...x.slice(-3).map(z=>z.h))+buf,tick),\n      tp:roundUp(Math.max(...ext.map(z=>z.l))+tick,tick), trigger:a.c};\n  return null;\n}\nfunction trendDirection(h) {\n  const close=h.at(-1).c, fast=ema(h,50).at(-1), slow=ema(h,200).at(-1);\n  return close>fast&&fast>slow?1:close<fast&&fast<slow?-1:0;\n}\nfunction breakoutSetup(h,x,tick,bias=trendDirection(h),j=h.length-1,i=x.length-1) {\n  if(!bias||i<24)return null;\n  const long=bias===1,a=x[i];\n  let hi=-Infinity,lo=Infinity,mean=0;\n  for(let k=i-24;k<i;k++){\n    const b=x[k];hi=Math.max(hi,b.h);lo=Math.min(lo,b.l);mean+=b.h-b.l;\n  }\n  mean/=24;\n  if(!(mean>0&&a.h>a.l))return null;\n  const level=long?hi:lo, pad=Math.max(tick,mean*.10);\n  if(long?!(a.c>=hi+pad&&a.c-a.o>=.60*mean&&(a.h-a.c)<=(a.h-a.l)/3):\n          !(a.c<=lo-pad&&a.o-a.c>=.60*mean&&(a.c-a.l)<=(a.h-a.l)/3))return null;\n  let tp=long?Infinity:-Infinity;\n  function pivots(candles,first,last,edge){\n    // Pivot and both confirmation candles must precede the signal (or be closed 4H candles).\n    for(let k=Math.max(2,first);k<=last-2;k++){\n      const p=candles[k], n1=candles[k-1], n2=candles[k-2], n3=candles[k+1], n4=candles[k+2];\n      if(long&&p.h>=edge+tick*2&&p.h<tp&&p.h>Math.max(n1.h,n2.h,n3.h,n4.h))tp=p.h;\n      if(!long&&p.l<=edge-tick*2&&p.l>tp&&p.l<Math.min(n1.l,n2.l,n3.l,n4.l))tp=p.l;\n    }\n  }\n  pivots(x,i-192,i-1,long?a.h:a.l);\n  pivots(h,j-119,j,long?a.h:a.l);\n  if(!Number.isFinite(tp))return null;\n  const buffer=Math.max(tick,mean*.15);\n  const sl=long?roundDown(Math.min(level,a.l)-buffer,tick):roundUp(Math.max(level,a.h)+buffer,tick);\n  const target=long?roundDown(tp-tick,tick):roundUp(tp+tick,tick);\n  return {long,sl,tp:target,trigger:a.c,breakLevel:level,strategy:\"BREAKOUT\"};\n}\nfunction calc(z, price, lot, c) {\n  const {long, sl, tp, trigger}=z, d=long?1:-1;\n  const [lo,hi]=long?[sl,tp]:[tp,sl];\n  const e=price*(1+d*c.slip), stop=sl*(1-d*c.slip);\n  if (!(lo<price && price<hi && lo<e && e<hi) || Math.abs(price/trigger-1)>.0025 ||\n      (z.breakLevel!==undefined && (long?price<=z.breakLevel:price>=z.breakLevel))) return null;\n  const loss=d*(e-stop)+e*c.entry+stop*c.exit;\n  const gain=d*(tp-e)-e*c.entry-tp*c.exit;\n  const rr=gain/loss, cost=e*(1+c.entry)+Math.max(e,stop,tp)*c.exit;\n  const step=Number(lot.qtyStep), cap=Number(lot.maxMktOrderQty);\n  const rawQty=Math.min(c.balance*c.risk/loss,c.balance/cost,cap);\n  const qty=roundDown(rawQty,step);\n  if (!(step>0 && rawQty>=qty && qty>=Number(lot.minOrderQty) &&\n        qty*price>=Number(lot.minNotionalValue) && qty>0 && rr>=c.rr)) return null;\n  return {qty, step, rr, loss:qty*loss, gain:qty*gain};\n}\nfunction makeRow(end, issued, z, p, price, c) {\n  return {end,issued,side:z.long?\"LONG\":\"SHORT\",strategy:z.strategy||\"EMA20\",price,sl:z.sl,tp:z.tp,qty:p.qty,\n    entryFee:c.entry,exitFee:c.exit,slip:c.slip,risk:p.loss,state:\"WAIT\",\n    scanAt:Math.ceil((issued+1)/M1)*M1,expire:end+M15};\n}\nfunction finish(a,state,t,price) {\n  a.state=state;\n  a.closed=t;\n  if (price===undefined) return;\n  const long=a.side===\"LONG\", d=long?1:-1;\n  const execExit=state===\"TP\"?price:price*(1-d*a.slip);\n  const execEntry=a.price*(1+d*a.slip);\n  a.pnl=a.qty*(d*(execExit-execEntry)-execEntry*a.entryFee-execExit*a.exitFee);\n  a.r=a.pnl/a.risk;\n}\nfunction advance(a,bars,tf,knownOpen=false) {\n  const long=a.side===\"LONG\";\n  for (const b of bars) {\n    if (b.t<a.scanAt) continue;\n    if (b.t!==a.scanAt) break; // hold on data gaps, never invent a fill\n    const stop=long?b.l<=a.sl:b.h>=a.sl;\n    const target=long?b.h>=a.tp:b.l<=a.tp;\n    const stopAtOpen=long?b.o<=a.sl:b.o>=a.sl;\n    const targetAtOpen=long?b.o>=a.tp:b.o<=a.tp;\n    let atOpen=a.state===\"OPEN\";\n    if (a.state===\"WAIT\") {\n      if (b.t>=a.expire) {finish(a,\"NO_FILL\",a.expire);break;}\n      if (stopAtOpen || targetAtOpen) {finish(a,\"CANCEL\",b.t);break;}\n      const fill=knownOpen || (long?b.l<a.price:b.h>a.price);\n      if (!fill && (stop||target)) {finish(a,\"CANCEL\",b.t+tf);break;}\n      if (!fill) {a.scanAt=b.t+tf;continue;}\n      atOpen=knownOpen || (long?b.o<a.price:b.o>a.price);\n      a.state=\"OPEN\";a.opened=b.t;\n    }\n    // A gap at the open precedes intrabar extremes. Otherwise score ambiguous SL/TP as SL.\n    if (atOpen && stopAtOpen) {finish(a,\"SL\",b.t,b.o);break;}\n    if (atOpen && targetAtOpen) {finish(a,\"TP\",b.t,a.tp);break;}\n    if (stop) {finish(a,\"SL\",b.t+tf,a.sl);break;}\n    if (target && atOpen) {finish(a,\"TP\",b.t+tf,a.tp);break;}\n    if (b.t+tf>=a.opened+HORIZON) {finish(a,\"TIME\",b.t+tf,b.c);break;}\n    a.scanAt=b.t+tf;\n  }\n}\nfunction requireFull(xs,start,end,tf) {\n  if(xs.length!==(end-start)/tf || xs.some((b,i)=>b.t!==start+i*tf))\n    throw Error(\"В истории пропущены свечи. Результат не рассчитан.\");\n}\nfunction sayStats(rows,forward=false) {\n  const all=rows.filter(x=>Number.isFinite(x.r)).sort((a,b)=>a.closed-b.closed);\n  const sum=all.reduce((s,x)=>s+x.r,0), win=all.filter(x=>x.r>0).length;\n  let value=0,peak=0,dd=0;\n  if (!forward) for(const x of all) {value+=x.r;peak=Math.max(peak,value);dd=Math.max(dd,peak-value);}\n  const count=state=>rows.filter(x=>x.state===state).length;\n  return [\n    \"Записей: \"+rows.length+\" | закрытых: \"+all.length,\n    \"TP: \"+count(\"TP\")+\" | SL: \"+count(\"SL\")+\" | по времени: \"+count(\"TIME\"),\n    ...(forward?[\"Без входа: \"+(count(\"NO_FILL\")+count(\"CANCEL\"))+\" | ожидают: \"+count(\"WAIT\")+\" | открыты: \"+count(\"OPEN\")]:[]),\n    all.length?\"Доля прибыльных: \"+(100*win/all.length).toFixed(1)+\"% | средний результат: \"+(sum/all.length).toFixed(2)+\"R\":\"Закрытых исходов пока нет.\",\n    ...(all.length&&!forward?[\"Сумма: \"+sum.toFixed(2)+\"R | просадка по закрытым исходам: \"+dd.toFixed(2)+\"R\"]:[])\n  ].join(\"\\n\");\n}\nfunction table(rows) {\n  const cols=[\"Закрытие сигнальной свечи\",\"Сигнал выдан\",\"Сторона\",\"Сценарий\",\"Котировка входа\",\"SL\",\"TP\",\"BTC\",\"Риск USDT\",\"Состояние\",\"Начало свечи входа\",\"Исход зафиксирован\",\"Результат USDT (модель)\",\"Результат R\"];\n  return [cols.join(\";\"),...rows.map(x=>[at(x.end),at(x.issued),x.side,x.strategy||\"EMA20\",x.price,x.sl,x.tp,x.qty,x.risk.toFixed(4),\n    tags[x.state]||(x.state===\"SKIP\"?\"пропуск: уже есть позиция\":\"нет данных\"),\n    x.opened!==undefined?at(x.opened):\"\",x.closed!==undefined?at(x.closed):\"\",\n    x.pnl?.toFixed(4)||\"\",x.r?.toFixed(4)||\"\"].join(\";\"))].join(\"\\r\\n\");\n}\nfunction diagnose(z,price,lot,c) {\n  const d=z.long?1:-1, e=price*(1+d*c.slip), s=z.sl*(1-d*c.slip);\n  const [lo,hi]=z.long?[z.sl,z.tp]:[z.tp,z.sl];\n  if(!(lo<price&&price<hi&&lo<e&&e<hi) || Math.abs(price/z.trigger-1)>.0025 ||\n    (z.breakLevel!==undefined && (z.long?price<=z.breakLevel:price>=z.breakLevel)))return \"price\";\n  const loss=d*(e-s)+e*c.entry+s*c.exit, gain=d*(z.tp-e)-e*c.entry-z.tp*c.exit;\n  if(gain/loss<c.rr)return \"rr\";\n  const step=Number(lot.qtyStep), minimum=roundUp(Math.max(Number(lot.minOrderQty),Number(lot.minNotionalValue)/price),step);\n  if(minimum>Number(lot.maxMktOrderQty))return \"size\";\n  const riskCap=c.balance*c.risk/loss;\n  const fundsCap=c.balance/(e*(1+c.entry)+Math.max(e,s,z.tp)*c.exit);\n  if(riskCap<minimum&&fundsCap<minimum)return \"both\";\n  if(riskCap<minimum)return \"risk\";\n  if(fundsCap<minimum)return \"margin\";\n  return \"size\";\n}\nfunction candidates(h,x,tick,start,expanded=false) {\n  const counts={bars:0,trend:0,cross:0,target:0,breakout:0,missing:0,invalid:0,price:0,rr:0,risk:0,margin:0,both:0,size:0,overlap:0,accepted:0};\n  const items=[], cached=new Map(), ev=ema(x,20);\n  let j=0;\n  for(let i=399;i+1<x.length;i++){\n    const s=x[i], end=s.t+M15;\n    if(end<start)continue;\n    counts.bars++;\n    while(j+1<h.length&&h[j+1].t+H4<=end)j++;\n    if(j<399||h[j].t+H4>end)throw Error(\"Недостаточно завершённых 4H свечей для расчёта.\");\n    if(!cached.has(j)){\n      const hs=h.slice(j-399,j+1),f=ema(hs,50).at(-1),v=ema(hs,200).at(-1),p=h[j].c;\n      cached.set(j,p>f&&f>v?1:p<f&&f<v?-1:0);\n    }\n    const b=cached.get(j), k=i-19;\n    if(!b)continue;\n    counts.trend++;\n    const trigger=b===1?x[i-1].c<=ev[k-1]&&s.c>ev[k]&&s.c>x[i-1].h:\n      x[i-1].c>=ev[k-1]&&s.c<ev[k]&&s.c<x[i-1].l;\n    if(trigger){\n      counts.cross++;\n      const z=setup(h.slice(j-399,j+1),x.slice(i-399,i+1),tick);\n      if(z){counts.target++;items.push({z,end,i});}\n    }\n    if(expanded){\n      const zz=breakoutSetup(h,x,tick,b,j,i);\n      if(zz){counts.breakout++;items.push({z:zz,end,i});}\n    }\n  }\n  return {counts,items};\n}\nfunction evaluate(prep,minuteData,x,c,lot) {\n  const {counts,items}=prep, rows=[];\n  let occupied=-Infinity;\n  for(const a of items){\n    const {z,end,i}=a, mins=minuteData.get(end);\n    if(!mins||mins.length!==15||mins.some((b,k)=>b.t!==end+k*M1)){counts.missing++;continue;}\n    if(mins[0].l<=Math.min(z.sl,z.tp)||mins[0].h>=Math.max(z.sl,z.tp)){counts.invalid++;continue;}\n    const entry=mins[1].o, p=calc(z,entry,lot,c);\n    if(!p){counts[diagnose(z,entry,lot,c)]++;continue;}\n    if(end+M1<occupied){counts.overlap++;continue;}\n    counts.accepted++;\n    const row=makeRow(end,end+M1,z,p,entry,c);\n    row.scanAt=end+M1;\n    advance(row,mins.slice(1),M1,true);\n    if(row.state===\"OPEN\") {\n      const first=i+2, window=x.slice(first,first+97);\n      for(const b of window){\n        if(row.state!==\"OPEN\")break;\n        if(b.t>=row.opened+HORIZON){\n          const price=lastClose(window,b,mins);\n          finish(row,\"TIME\",b.t,price);\n          break;\n        }\n        // Stop/TP checks first while inside a 15m bar; on the last bar close, apply the max hold.\n        advance(row,[b],M15,true);\n      }\n    }\n    occupied=row.closed??Infinity;\n    rows.push(row);\n  }\n  return rows;\n}\nfunction lastClose(window,b,mins){\n  const k=window.indexOf(b);\n  return k>0?window[k-1].c:mins.at(-1).c;\n}\nfunction describe(d,rows) {\n  const labels={bars:\"Проверено закрытых свечей 15m\",trend:\"Есть направление 4H\",cross:\"Подтверждён возврат 15m\",target:\"EMA20: есть цель по структуре\",breakout:\"Пробой: есть импульс и цель\",missing:\"Нет полного участка 1m\",invalid:\"SL/TP уже задет за первую минуту\",price:\"Цена ушла или вне SL/TP\",rr:\"Чистый R/R ниже порога\",risk:\"Лимит риска не позволяет минимальный ордер\",margin:\"Не хватает маржи на минимальный ордер\",both:\"Не хватает и риска, и маржи\",size:\"Ограничения/округление объёма\",overlap:\"Пропущено: предыдущая позиция не закрыта\",accepted:\"Вошли по модели\"};\n  return Object.keys(labels).map(k=>labels[k]+\": \"+d[k]).join(\"\\n\")+\"\\n\\n\"+sayStats(rows);\n}\nasync function requestData(key,payload){\n  const r=await fetch(\"/diagnostic-data\",{method:\"POST\",headers:{\"content-type\":\"application/json\"},body:JSON.stringify({key,...payload}),cache:\"no-store\"});\n  if(!r.ok)throw Error(await r.text());\n  return r.json();\n}\nfunction wire(){\n  const form=document.querySelector(\"form\"), output=document.querySelector(\"pre\"), button=form.querySelector(\"button\");\n  const download=document.querySelector(\"#download\");\n  let csvUrl;\n  form.addEventListener(\"submit\",async ev=>{\n    ev.preventDefault();\n    let key=form.elements.key.value;\n    form.elements.key.value=\"\";\n    button.disabled=true;download.hidden=true;\n    if(csvUrl){URL.revokeObjectURL(csvUrl);csvUrl=null;}\n    try{\n      output.textContent=\"Загружаю 4H и параметры…\";\n      const head=await requestData(key,{part:\"init\"});\n      const {anchor,start,h,lot,tick,c}=head;\n      const x=[];\n      requireFull(h,Math.floor(start/H4)*H4-400*H4,Math.floor(anchor/H4)*H4,H4);\n      for(let segment=0;segment<6;segment++){\n        output.textContent=\"Загружаю свечи 15m: \"+(segment+1)+\" из 6…\";\n        const r=await requestData(key,{part:\"15m\",anchor,segment});\n        requireFull(r.x,r.start,r.end,M15);\n        x.push(...r.x);\n      }\n      requireFull(x,start-400*M15,anchor,M15);\n      const prep=candidates(h,x,tick,start,true), minuteData=new Map();\n      const original={counts:{...prep.counts,breakout:0},items:prep.items.filter(a=>a.z.strategy!==\"BREAKOUT\")};\n      const unique=[...new Set(prep.items.map(a=>a.end))];\n      for(let i=0;i<unique.length;i+=6){\n        output.textContent=\"Уточняю входы по 1m: \"+i+\" из \"+unique.length+\"…\";\n        const batch=unique.slice(i,i+6);\n        const r=await requestData(key,{part:\"1m\",anchor,times:batch});\n        for(const [t,b] of r.rows)minuteData.set(t,b);\n      }\n      const baselineRows=evaluate(original,minuteData,x,c,lot);\n      const rows=evaluate(prep,minuteData,x,c,lot);\n      const nBreak=rows.filter(a=>a.strategy===\"BREAKOUT\").length;\n      output.textContent=at(start)+\" → \"+at(anchor)+\"\\n\\nТЕКУЩИЕ ПРАВИЛА (EMA20)\\n\"+describe(original.counts,baselineRows)+\n        \"\\n\\nРАСШИРЕННЫЕ (EMA20 + ПРОБОЙ)\\n\"+describe(prep.counts,rows)+\"\\nИз них пробоев: \"+nBreak;\n      csvUrl=URL.createObjectURL(new Blob([\"\\ufeff\"+table(rows)],{type:\"text/csv;charset=utf-8\"}));\n      download.href=csvUrl;download.hidden=false;\n    } catch(err){output.textContent=\"Не удалось завершить: \"+err.message;}\n    finally{key=\"\";button.disabled=false;}\n  });\n}\nwire();\n";
function diagnosticPage(){
  const nonce=crypto.randomUUID().replaceAll("-","");
  const body='<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'+
    '<title>Диагностика BTCUSDT</title><style nonce="'+nonce+'">body{font:16px system-ui;max-width:48rem;margin:1.5rem auto;padding:0 1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere}input,button{font:inherit;margin:.3rem 0}</style>'+
    '<h1>Сравнение BTCUSDT · 180 дней</h1><p>Модель: 120 USDT, риск 0,5%, плечо 1×. Комиссии, порог R/R и проскальзывание из настроек Worker. Вход по открытию минуты через 60 секунд после закрытия 15m, без исторического стакана. Максимум одна позиция одновременно. Funding не учтён. Сравниваем EMA20 и EMA20 + пробой на одних свечах. Если оба сигнала подходят одновременно, у EMA20 приоритет. CSV содержит сделки расширенного режима. Запуск теста не меняет настройки бота.</p>'+
    '<form><label>SETUP_KEY <input name="key" type="password" minlength="20" maxlength="100" required></label> <button>Запустить</button></form><pre aria-live="polite"></pre>'+
    '<p><a id="download" download="BTCUSDT-180d.csv" hidden>Скачать CSV сделок</a></p><p><a href="/">Назад к боту</a></p><script nonce="'+nonce+'">'+DIAG_JS+'</script>';
  return new Response(body,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer",
    "content-security-policy":"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'"}});
}
const diagJson=obj=>Response.json(obj,{headers:{"cache-control":"no-store"}});
async function diagnosticData(r,e){
  if(r.method!=="POST"||r.headers.get("origin")!==new URL(r.url).origin)return plain("Forbidden",403);
  const l=Number(r.headers.get("content-length"));
  if(!(l>0&&l<=2048)||!(r.headers.get("content-type")||"").startsWith("application/json"))return plain("Invalid request",400);
  let b;
  try {b=await r.json();} catch {return plain("Invalid JSON",400);}
  if(!/^[A-Za-z0-9_-]{20,100}$/.test(e.SETUP_KEY||"") || typeof b?.key!=="string"||!same(b.key,e.SETUP_KEY))
    return plain("Неверный SETUP_KEY.",403);
  const latest=Math.floor(Date.now()/M15)*M15, duration=180*DAY;
  try{
    if(b.part==="init"){
      const start=latest-duration, endH=Math.floor(latest/H4)*H4, startH=Math.floor(start/H4)*H4-400*H4;
      const [instruments,h]=await Promise.all([market("instruments-info"),range(240,startH,endH)]);
      const s=instruments.result.list[0], tick=Number(s?.priceFilter?.tickSize);
      if(!(tick>0))throw Error("Bybit не вернул параметры BTCUSDT.");
      return diagJson({anchor:latest,start,h,tick,lot:s.lotSizeFilter,c:{...params(e),balance:120,risk:.005}});
    }
    const anchor=b.anchor;
    if(!Number.isSafeInteger(anchor)||anchor%M15!==0||anchor>latest||latest-anchor>DAY)
      return plain("Срок теста истёк, запусти заново.",400);
    const start=anchor-duration;
    if(b.part==="15m"&&Number.isInteger(b.segment)&&b.segment>=0&&b.segment<6){
      const a=start+b.segment*30*DAY-(b.segment===0?400*M15:0),z=start+(b.segment+1)*30*DAY;
      return diagJson({x:await range(15,a,z),start:a,end:z});
    }
    if(b.part==="1m"&&Array.isArray(b.times)&&b.times.length>0&&b.times.length<=6&&
       b.times.every(t=>Number.isSafeInteger(t)&&t%M15===0&&t>=start&&t+M15<=anchor)){
      const rows=await Promise.all([...new Set(b.times)].map(async t=>[t,await range(1,t,t+M15)]));
      return diagJson({rows});
    }
    return plain("Invalid segment",400);
  }catch(err){return plain(err.message,502);}
}
