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
  return {end,text,status:text};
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
const form='<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><h2>BTCUSDT private setup</h2><form method="post"><label>Код настройки <input type="password" name="key" required></label> <select name="action"><option value="link">Узнать CHAT_ID</option><option value="test">Тест Telegram и Bybit</option><option value="enable_keyboard">Включить кнопку в Telegram</option></select> <button>Запустить</button></form>';
function same(a,b) {
  if (a.length!==b.length) return false;
  let diff=0;
  for(let i=0;i<a.length;i++) diff|=a.charCodeAt(i)^b.charCodeAt(i);
  return diff===0;
}
const button = "Проверить сейчас";
const keyboard = {reply_markup:{keyboard:[[{text:button}]],resize_keyboard:true,is_persistent:true}};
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
  await send(e,"✅ Кнопка подключена. Нажми «Проверить сейчас» или отправь /check. Автоматические сигналы остаются включены.",keyboard);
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
  if (![button,"/check","/start","/help"].includes(command)) return plain("OK");
  const task=(async()=>{
    if (command==="/start" || command==="/help")
      return send(e,"Нажми «Проверить сейчас» или отправь /check. Бот показывает сигналы, но ордера не выставляет.",keyboard);
    let response;
    try {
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
}
export default {
  fetch(r,e,ctx) {
    return new URL(r.url).pathname===webhookPath ? telegramUpdate(r,e,ctx) : admin(r,e);
  },
  scheduled
};
