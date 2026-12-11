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
    .map(x => [Number(x[0]), { t:+x[0], h:+x[2], l:+x[3], c:+x[4] }])).values()].sort((a,b)=>a.t-b.t);
  if (xs.length < 201 || xs.at(-1).t+tf !== Math.floor(end/tf)*tf ||
      xs.some((x,i) => !(x.l>0 && x.l<=x.c && x.c<=x.h) || (i && x.t-xs[i-1].t!==tf)))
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
function calc(z, price, lot, c) {
  const {long, sl, tp, trigger}=z, d=long?1:-1;
  const [lo,hi]=long?[sl,tp]:[tp,sl];
  const e=price*(1+d*c.slip), stop=sl*(1-d*c.slip);
  if (!(lo<price && price<hi && lo<e && e<hi) || Math.abs(price/trigger-1)>.0025) return null;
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
async function scan(env) {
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
  const z=setup(h,x,tick);
  const no = reason => ({end,text:null,status:"BTCUSDT | "+at(end)+"\nНет сигнала: "+reason});
  if (!z) return no("нет подтверждённого сетапа 4H/15m.");
  const now=r15.result.list.find(a=>+a[0]===end);
  if (!now) throw Error("Нет текущей свечи для проверки отмены.");
  if (+now[3]<=Math.min(z.sl,z.tp) || +now[2]>=Math.max(z.sl,z.tp))
    return no("свеча уже коснулась SL или TP после подтверждения.");
  const qr=await market("tickers");
  if (!(end<=qr.time && qr.time<end+M15 && Math.abs(Date.now()-qr.time)<120000))
    throw Error("Котировка устарела.");
  const q=qr.result.list[0], price=Number(z.long?q.ask1Price:q.bid1Price);
  const p=calc(z,price,s.lotSizeFilter,c);
  if (!p) return no("цена ушла, чистый R/R ниже порога или объём меньше минимума.");
  const text=[
    "BTCUSDT | "+(z.long?"LONG":"SHORT")+" | "+at(end),
    "Сетап: возврат за EMA20 на 15m в направлении тренда 4H.",
    "Entry (котировка): "+nfmt(price,tick), "SL: "+nfmt(z.sl,tick),
    "TP: "+nfmt(z.tp,tick), "Объём: "+nfmt(p.qty,p.step)+" BTC при 1×",
    "Чистый R/R 1:"+p.rr.toFixed(2)+" | убыток ~"+p.loss.toFixed(2)+" USDT | прибыль ~"+p.gain.toFixed(2)+" USDT",
    "Отмена до входа: SL/TP уже задет или наступило "+at(end+M15)+". Если цена ушла, пересчитай.",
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
  return {end,issued,side:z.long?"LONG":"SHORT",price,sl:z.sl,tp:z.tp,qty:p.qty,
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
  const cols=["Закрытие сигнальной свечи","Сигнал выдан","Сторона","Котировка входа","SL","TP","BTC","Риск USDT","Состояние","Начало свечи входа","Исход зафиксирован","Результат USDT (модель)","Результат R"];
  return [cols.join(";"),...rows.map(x=>[at(x.end),at(x.issued),x.side,x.price,x.sl,x.tp,x.qty,x.risk.toFixed(4),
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
      const result=await scan(e);
      response="Проверка по запросу\n"+result.status;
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
    return new URL(r.url).pathname===webhookPath ? telegramUpdate(r,e,ctx) : admin(r,e);
  },
  scheduled
};
