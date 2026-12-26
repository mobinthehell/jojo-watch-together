// ============================================================
// سرور سینمای چندنفره — Cloudflare Workers + Durable Objects
// ------------------------------------------------------------
// این سرور فقط «معرفی و هماهنگی» است: ساخت اتاق، ورود با کد یا
// لینک دعوت، فهرست اعضا، relay پیام‌های همگام‌سازی/چت/ایموجی و
// relay پیام‌های signaling صدای WebRTC. خود فیلم هیچ‌وقت از این
// سرور رد نمی‌شود و مستقیم از لینک خودش پخش می‌شود.
// هر اتاق یک Durable Object جدا دارد (بر اساس کد اتاق).
// توکن هر عضو راز خودش است و هیچ‌وقت برای بقیه فرستاده نمی‌شود؛
// اعضا با شناسه عمومی جداگانه‌ای که سرور می‌سازد معرفی می‌شوند.
// صفحه شخصی اختیاری هم روی همین سرور است: نام کاربری و رمز
// (هش‌شده)، تاریخچه اتاق‌ها و ایموجی واکنش سریع هر نفر؛ بدون
// حساب هم فیلم دیدن مثل قبل کار می‌کند.
// اگر کلید TURN کلادفلر (Realtime) در تنظیمات Worker گذاشته شود
// (TURN_KEY_ID و TURN_API_TOKEN)، سرور برای اعضای اتاق اعتبارنامه
// کوتاه‌مدت TURN صادر می‌کند تا صدا از NAT و VPN رد شود؛ بدون آن
// هم کلاینت از TURNهای عمومی داخلی خودش استفاده می‌کند.
// ============================================================

const MAX_MEMBERS = 12;
const AWAY_GRACE_MS = 35000;          // مهلت برگشتن عضو قطع‌شده
const ROOM_IDLE_MS = 5 * 60 * 1000; // اتاق خالی حداکثر پنج دقیقه نگه داشته می‌شود
const MAX_MESSAGE_BYTES = 300 * 1024; // سقف هر پیام (زیرنویس تکه‌ای هم جا می‌شود)

// آپدیت اجباری اپ اندروید: نسخه‌های پایین‌تر از این، هنگام وصل‌شدن به
// سرور اتاق راه داده نمی‌شوند و پیام «حتماً باید آپدیت کنی» می‌گیرند.
// سایت وب و مهمان‌های مرورگر این بررسی را ندارند و قفل نمی‌شوند.
// برای نسخه بعدی کافی است APP_MIN_VERSION_CODE و APP_LATEST_VERSION_NAME
// در متغیرهای Worker بالا بروند.
const APP_MIN_VERSION_DEFAULT = 17;   // نسخه 3.5
const APP_LATEST_DEFAULT = '3.5';
const APP_DOWNLOAD_DEFAULT =
  'https://github.com/mobinthehell/jojo-watch-together/releases/download/v2.0/jojo-cinema-v3.5.apk';
function appMinVersion(env) {
  return parseInt((env && env.APP_MIN_VERSION_CODE) || APP_MIN_VERSION_DEFAULT, 10)
    || APP_MIN_VERSION_DEFAULT;
}
function appLatestVersion(env) {
  return (env && env.APP_LATEST_VERSION_NAME) || APP_LATEST_DEFAULT;
}
function appDownloadUrl(env) {
  return (env && env.APP_DOWNLOAD_URL) || APP_DOWNLOAD_DEFAULT;
}
const UPDATE_REQUIRED_MSG =
  'نسخه اپ تو قدیمیه 🍿 حتماً باید آپدیت کنی؛ تا نسخه جدید رو نصب نکنی نمی‌تونی وارد اتاق بشی. لینک آپدیت: https://github.com/mobinthehell/jojo-watch-together/releases/download/v2.0/jojo-cinema-v3.5.apk';

function makePublicId() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let id = 'u-';
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  for (const b of buf) id += chars[b % chars.length];
  return id;
}
function cleanToken(v) {
  return typeof v === 'string' && /^[A-Za-z0-9-]{6,40}$/.test(v) ? v : null;
}
function cleanName(v) {
  const n = String(v || '').trim().slice(0, 24);
  return n || 'مهمان';
}
function cleanVideoUrl(v) {
  try {
    const u = new URL(String(v || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.href.length > 2048) return null;
    return u.href;
  } catch (e) { return null; }
}
function cleanState(v) {
  if (!v || typeof v !== 'object') return null;
  const time = Number(v.time), rate = Number(v.rate), ts = Number(v.ts);
  if (!isFinite(time) || time < 0 || time > 43200) return null;
  return {
    playing: !!v.playing,
    time: time,
    rate: isFinite(rate) && rate > 0.25 && rate < 4 ? rate : 1,
    ts: isFinite(ts) && ts > 0 ? ts : Date.now(),
  };
}


// ============================================================
// صفحه شخصی اختیاری: نام کاربری + رمز، تاریخچه اتاق‌ها و
// ایموجی واکنش سریع هر نفر. هر حساب یک Durable Object جدا دارد
// (همان کلاس Room با نام account:<username>؛ اتاق‌ها با کدشان
// جدا می‌شوند و هیچ‌وقت با حساب قاطی نمی‌شوند).
// رمز هیچ‌وقت خام ذخیره نمی‌شود: PBKDF2 با نمک تصادفی. توکن
// ورود هم فقط هش‌شده روی سرور می‌ماند. تاریخچه فقط برای خود
// صاحب حساب برگردانده می‌شود و با حذف، از سرور پاک می‌شود.
// ============================================================
const ACCOUNT_SESSION_MS = 180 * 24 * 60 * 60 * 1000; // ورود تا ۱۸۰ روز می‌ماند
const ACCOUNT_MAX_HISTORY = 60;
const ACCOUNT_MAX_SESSIONS = 6;
const PBKDF2_ITERATIONS = 100000;

function accountJson(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    },
  });
}
function cleanUsername(v) {
  const u = String(v || '').trim().toLowerCase();
  return /^[\p{L}\p{N}._-]{3,24}$/u.test(u) ? u : null;
}
function bytesToB64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlToBytes(text) {
  const b64 = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - b64.length % 4) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function sha256B64url(text) {
  const digest = await crypto.subtle.digest(
    'SHA-256', new TextEncoder().encode(String(text)));
  return bytesToB64url(new Uint8Array(digest));
}
async function hashPassword(password, saltB64, iterations) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(String(password)),
    'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256',
      salt: b64urlToBytes(saltB64), iterations: iterations },
    key, 256);
  return bytesToB64url(new Uint8Array(bits));
}
function timingSafeEqual(a, b) {
  const x = String(a || ''), y = String(b || '');
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++)
    diff |= (x.charCodeAt(i % x.length) || 0) ^ (y.charCodeAt(i % y.length) || 0);
  return diff === 0;
}
function cleanQuickEmoji(v) {
  const e = String(v || '').trim().slice(0, 16);
  return e && !/[<>&"']/.test(e) ? e : null;
}
function cleanHistoryEntry(v) {
  if (!v || typeof v !== 'object') return null;
  const id = String(v.id || '');
  if (!/^[A-Za-z0-9-]{3,80}$/.test(id)) return null;
  const videoUrl = cleanVideoUrl(v.videoUrl);
  if (!videoUrl) return null;
  const code = v.code == null ? null : String(v.code).toUpperCase();
  if (code !== null && !/^[A-Z0-9]{4,8}$/.test(code)) return null;
  const role = ['host', 'guest', 'solo'].includes(v.role) ? v.role : 'guest';
  const time = Number(v.time), duration = Number(v.duration);
  return {
    id: id,
    code: role === 'solo' ? null : code,
    videoUrl: videoUrl,
    title: String(v.title || 'فیلم').trim().slice(0, 120) || 'فیلم',
    role: role,
    roomToken: cleanToken(v.roomToken),
    time: isFinite(time) ? Math.min(43200, Math.max(0, Math.round(time))) : 0,
    duration: isFinite(duration)
      ? Math.min(43200, Math.max(0, Math.round(duration))) : 0,
    finished: !!v.finished,
  };
}
function accountProfile(account) {
  return {
    ok: true,
    username: account.username,
    displayName: account.displayName,
    quickEmoji: account.quickEmoji || '❤️',
    filmVolume: isFinite(account.filmVolume) ? account.filmVolume : 1,
    voiceVolume: isFinite(account.voiceVolume) ? account.voiceVolume : 1,
    history: account.history || [],
  };
}

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.room = null;        // کش حافظه‌ای: {meta, away}
    this.lastSaveAt = 0;
    // پینگ نگه‌دارنده اتصال، بدون بیدار کردن Durable Object جواب داده می‌شود.
    try {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair('ping', 'pong'));
    } catch (e) { /* محیط قدیمی‌تر؛ پینگ در webSocketMessage جواب داده می‌شود */ }
  }

  async load() {
    if (!this.room) {
      this.room = (await this.ctx.storage.get('room')) || null;
    }
    return this.room;
  }
  async save(force) {
    if (!this.room) return;
    const now = Date.now();
    if (!force && now - this.lastSaveAt < 30000) return; // سقف نوشتن در ذخیره‌ساز
    this.lastSaveAt = now;
    await this.ctx.storage.put('room', this.room);
  }
  async scheduleAlarm() {
    const room = await this.load();
    if (!room) return;
    let next = room.meta.lastActivity + ROOM_IDLE_MS;
    for (const token in room.away) {
      next = Math.min(next, room.away[token].awaySince + AWAY_GRACE_MS);
    }
    try { await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000)); }
    catch (e) { /* بدون آلارم هم با پیام بعدی پاک‌سازی انجام می‌شود */ }
  }

  // اعضا از روی سوکت‌های زنده + فهرست «موقتاً قطع‌شده‌ها» ساخته می‌شود.
  members() {
    const list = [];
    const seen = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      if (!a.pubId || seen.has(a.pubId)) continue;
      seen.add(a.pubId);
      list.push({
        id: a.pubId, name: a.name, host: !!a.host,
        playing: a.playing == null ? null : !!a.playing,
        speaking: !!a.speaking, away: false,
        session: a.session, joinedAt: a.joinedAt || 0,
      });
    }
    if (this.room) {
      for (const pubId in this.room.away) {
        if (seen.has(pubId)) continue;
        const m = this.room.away[pubId];
        list.push({
          id: pubId, name: m.name, host: !!m.host,
          playing: m.playing == null ? null : !!m.playing,
          speaking: false, away: true,
          session: m.session, joinedAt: m.joinedAt || 0,
        });
      }
    }
    list.sort((x, y) =>
      (y.host - x.host) || (x.joinedAt - y.joinedAt));
    return list;
  }
  activeCount() {
    return this.members().filter(m => !m.away).length;
  }
  sendTo(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* سوکت مرده */ }
  }
  broadcast(obj, exceptWs) {
    const text = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exceptWs) continue;
      const a = ws.deserializeAttachment() || {};
      if (!a.pubId) continue;
      try { ws.send(text); } catch (e) { /* سوکت مرده */ }
    }
  }
  broadcastMembers(exceptWs) {
    this.broadcast({ type: 'members', members: this.members() }, exceptWs);
  }

  async account(request, url) {
    let body = null;
    try { body = await request.json(); } catch (e) { /* */ }
    if (!body || typeof body !== 'object')
      return accountJson({ ok:false, error:'درخواست نامعتبر بود.' }, 400);
    const username = cleanUsername(body.username);
    if (!username)
      return accountJson({ ok:false,
        error:'نام کاربری باید ۳ تا ۲۴ حرف باشه؛ حرف، عدد، نقطه، خط تیره و زیرخط قبوله.' }, 400);
    const action = url.pathname.replace('/account/', '');
    let account = (await this.ctx.storage.get('account')) || null;
    const saveAccount = async () => {
      await this.ctx.storage.put('account', account);
    };
    const newSession = async () => {
      const raw = new Uint8Array(32);
      crypto.getRandomValues(raw);
      const token = bytesToB64url(raw);
      account.sessions = (account.sessions || [])
        .filter(s => s.expiresAt > Date.now())
        .slice(-(ACCOUNT_MAX_SESSIONS - 1));
      account.sessions.push({
        tokenHash: await sha256B64url(token),
        createdAt: Date.now(),
        expiresAt: Date.now() + ACCOUNT_SESSION_MS,
      });
      return token;
    };

    if (action === 'register') {
      const password = String(body.password || '');
      if (password.length < 4 || password.length > 72)
        return accountJson({ ok:false,
          error:'رمز عبور باید بین ۴ تا ۷۲ حرف باشه.' }, 400);
      if (account)
        return accountJson({ ok:false,
          error:'این نام کاربری قبلاً گرفته شده؛ اگه مال توئه با همون رمز وارد شو، وگرنه یه نام دیگه انتخاب کن.' }, 409);
      const saltBytes = new Uint8Array(16);
      crypto.getRandomValues(saltBytes);
      const salt = bytesToB64url(saltBytes);
      account = {
        username: username,
        displayName: cleanName(body.displayName || username),
        salt: salt,
        passHash: await hashPassword(password, salt, PBKDF2_ITERATIONS),
        iterations: PBKDF2_ITERATIONS,
        quickEmoji: cleanQuickEmoji(body.quickEmoji) || '❤️',
        filmVolume: isFinite(Number(body.filmVolume))
          ? Math.min(1, Math.max(0, Number(body.filmVolume))) : 1,
        voiceVolume: isFinite(Number(body.voiceVolume))
          ? Math.min(1.5, Math.max(0, Number(body.voiceVolume))) : 1,
        history: [],
        sessions: [],
        failedLogins: 0,
        lockedUntil: 0,
        createdAt: Date.now(),
      };
      const token = await newSession();
      await saveAccount();
      return accountJson(Object.assign(accountProfile(account), { token: token }));
    }

    if (action === 'login') {
      const password = String(body.password || '');
      if (!account || password.length < 4 || password.length > 72)
        return accountJson({ ok:false,
          error:'نام کاربری یا رمز اشتباهه؛ دوباره چک کن.' }, 401);
      if (account.lockedUntil && account.lockedUntil > Date.now())
        return accountJson({ ok:false,
          error:'چند بار رمز اشتباه زدی؛ چند دقیقه صبر کن و دوباره تلاش کن.' }, 429);
      const candidate = await hashPassword(
        password, account.salt, account.iterations || PBKDF2_ITERATIONS);
      if (!timingSafeEqual(candidate, account.passHash)) {
        account.failedLogins = (account.failedLogins || 0) + 1;
        if (account.failedLogins >= 8) {
          account.lockedUntil = Date.now() + 5 * 60 * 1000;
          account.failedLogins = 0;
        }
        await saveAccount();
        return accountJson({ ok:false,
          error:'نام کاربری یا رمز اشتباهه؛ دوباره چک کن.' }, 401);
      }
      account.failedLogins = 0;
      account.lockedUntil = 0;
      const token = await newSession();
      await saveAccount();
      return accountJson(Object.assign(accountProfile(account), { token: token }));
    }

    /* از اینجا به بعد توکن ورود لازم است */
    if (!account)
      return accountJson({ ok:false, error:'این حساب پیدا نشد.' }, 404);
    const tokenHash = body.token ? await sha256B64url(body.token) : '';
    const session = (account.sessions || []).find(s =>
      s.expiresAt > Date.now() && timingSafeEqual(s.tokenHash, tokenHash));
    if (!session)
      return accountJson({ ok:false,
        error:'ورودت منقضی شده؛ دوباره وارد صفحه شخصیت شو.' }, 401);

    if (action === 'me') return accountJson(accountProfile(account));

    if (action === 'logout') {
      account.sessions = (account.sessions || [])
        .filter(s => !timingSafeEqual(s.tokenHash, tokenHash));
      await saveAccount();
      return accountJson({ ok:true });
    }

    if (action === 'prefs') {
      const emoji = cleanQuickEmoji(body.quickEmoji);
      if (emoji) account.quickEmoji = emoji;
      if (isFinite(Number(body.filmVolume)))
        account.filmVolume = Math.min(1, Math.max(0, Number(body.filmVolume)));
      if (isFinite(Number(body.voiceVolume)))
        account.voiceVolume = Math.min(1.5, Math.max(0, Number(body.voiceVolume)));
      if (body.displayName) account.displayName = cleanName(body.displayName);
      await saveAccount();
      return accountJson(accountProfile(account));
    }

    if (action === 'history/save') {
      const entry = cleanHistoryEntry(body.entry);
      if (!entry)
        return accountJson({ ok:false,
          error:'این فیلم برای سیو شدن معتبر نبود.' }, 400);
      account.history = account.history || [];
      const existing = account.history.find(h => h.id === entry.id);
      entry.createdAt = existing && existing.createdAt
        ? existing.createdAt : Date.now();
      entry.updatedAt = Date.now();
      account.history = account.history.filter(h => h.id !== entry.id);
      account.history.unshift(entry);
      account.history = account.history.slice(0, ACCOUNT_MAX_HISTORY);
      await saveAccount();
      return accountJson(accountProfile(account));
    }

    if (action === 'history/delete') {
      const id = String(body.id || '');
      account.history = (account.history || []).filter(h => h.id !== id);
      await saveAccount();
      return accountJson(accountProfile(account));
    }

    return accountJson({ ok:false, error:'درخواست نامعتبر بود.' }, 404);
  }

  async iceServers(request) {
    const json = (obj, status) => new Response(JSON.stringify(obj), {
      status: status || 200,
      headers: {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      },
    });
    let body = null;
    try { body = await request.json(); } catch (e) { /* */ }
    const token = body && cleanToken(body.token);
    const room = await this.load();
    // اعتبارنامه TURN فقط برای عضو واقعی همین اتاق صادر می‌شود.
    if (!token || !room || !room.meta.membersByToken[token]) {
      return json({ iceServers: [] }, 403);
    }
    if (!this.env.TURN_KEY_ID || !this.env.TURN_API_TOKEN) {
      return json({ iceServers: [], configured: false });
    }
    if (this.turnCache && Date.now() < this.turnCache.until) {
      return json({ iceServers: this.turnCache.servers, configured: true });
    }
    try {
      const res = await fetch(
        'https://rtc.live.cloudflare.com/v1/turn/keys/' +
          encodeURIComponent(this.env.TURN_KEY_ID) +
          '/credentials/generate-ice-servers',
        {
          method: 'POST',
          headers: {
            'authorization': 'Bearer ' + this.env.TURN_API_TOKEN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ ttl: 3600 }),
        });
      if (!res.ok) return json({ iceServers: [], configured: true });
      const data = await res.json();
      const servers = Array.isArray(data.iceServers) ? data.iceServers : [];
      this.turnCache = { servers: servers, until: Date.now() + 50 * 60 * 1000 };
      return json({ iceServers: servers, configured: true });
    } catch (e) {
      return json({ iceServers: [], configured: true });
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/account/')) return this.account(request, url);
    if (url.pathname === '/ice-servers') return this.iceServers(request);
    const code = (url.searchParams.get('room') || '').toUpperCase();
    if (!/^[A-Z0-9]{4,8}$/.test(code)) {
      return new Response('bad room code', { status: 400 });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('websocket required', { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    this.ctx.acceptWebSocket(server);
    // اپ اندروید خودش را معرفی می‌کند (هدر یا پارامتر اتصال)؛ مرورگر نه.
    // نسخه‌های قدیمی اپ نسخه نمی‌فرستند و قدیمی حساب می‌شوند.
    const ua = request.headers.get('User-Agent') || '';
    const isApp = ua.includes('JojoCinema-Android')
      || url.searchParams.get('app') === 'android';
    const appVersionCode = parseInt(url.searchParams.get('v') || '0', 10) || 0;
    server.serializeAttachment({
      code: code, token: null, pubId: null, name: null, host: false,
      isApp: isApp, appVersionCode: appVersionCode,
      playing: null, speaking: false,
      session: Math.random().toString(36).slice(2, 10),
      joinedAt: 0,
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  async register(ws, att, token, name, isHost, returning) {
    const room = this.room;
    // اتصال قبلی همین عضو (مثلاً صفحه قبلی گوشی) بسته می‌شود.
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const a = other.deserializeAttachment() || {};
      if (a.token === token) {
        try { other.close(4000, 'replaced'); } catch (e) { /* */ }
      }
    }
    // شناسه عمومی عضو از روی توکن رازش پیدا یا ساخته می‌شود و
    // فقط همان شناسه عمومی به بقیه اعضا نشان داده می‌شود.
    let record = room.meta.membersByToken[token];
    if (!record) {
      record = { pubId: makePublicId(), name: name, host: isHost,
                 joinedAt: Date.now() };
      room.meta.membersByToken[token] = record;
      const tokens = Object.keys(room.meta.membersByToken);
      if (tokens.length > 60) {
        tokens
          .filter(t => t !== room.meta.hostToken)
          .sort((x, y) => room.meta.membersByToken[x].joinedAt -
                          room.meta.membersByToken[y].joinedAt)
          .slice(0, tokens.length - 60)
          .forEach(t => { delete room.meta.membersByToken[t]; });
      }
    }
    record.name = name;
    record.host = isHost;
    const pubId = record.pubId;
    if (isHost) room.meta.hostPubId = pubId;
    const wasAway = !!room.away[pubId];
    delete room.away[pubId];
    att.token = token;
    att.pubId = pubId;
    att.name = name;
    att.host = isHost;
    att.speaking = false;
    att.joinedAt = record.joinedAt;
    ws.serializeAttachment(att);
    room.meta.lastActivity = Date.now();
    await this.save(true);
    await this.scheduleAlarm();
    this.sendTo(ws, {
      type: 'welcome',
      role: isHost ? 'host' : 'guest',
      code: att.code,
      videoUrl: room.meta.videoUrl,
      hostId: room.meta.hostPubId,
      hostName: room.meta.hostName,
      state: room.meta.state,
      members: this.members(),
      you: pubId,
    });
    const event = (returning || wasAway) ? 'returned' : 'joined';
    this.broadcast({
      type: 'event', event: event,
      member: { id: pubId, name: name, host: isHost },
    }, ws);
    this.broadcastMembers(ws);
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;
    if (message === 'ping') { try { ws.send('pong'); } catch (e) { /* */ } return; }
    if (message.length > MAX_MESSAGE_BYTES) return;
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    if (!data || typeof data.type !== 'string') return;
    const att = ws.deserializeAttachment() || {};
    const room = await this.load();
    const expired = room &&
      Date.now() - room.meta.lastActivity > ROOM_IDLE_MS &&
      this.activeCount() === 0;

    if (data.type === 'create' || data.type === 'join') {
      // قفل آپدیت سمت سرور: فقط اپ اندروید قدیمی رد می‌شود؛
      // سایت وب (بدون معرفی اپ) مثل قبل وارد می‌شود.
      const isApp = !!att.isApp || data.client === 'android';
      const versionCode = Number(data.appVersionCode) || att.appVersionCode || 0;
      if (isApp && versionCode < appMinVersion(this.env)) {
        this.sendTo(ws, {
          type: 'error', code: 'update-required',
          message: UPDATE_REQUIRED_MSG,
          minVersionCode: appMinVersion(this.env),
          latestVersionName: appLatestVersion(this.env),
          downloadUrl: appDownloadUrl(this.env),
        });
        // نسخه‌های خیلی قدیمی پیام error را نشان نمی‌دهند؛ همین پیام را
        // به شکل پیام چت هم می‌فرستیم تا روی صفحه‌شان دیده شود.
        // سوکت باز می‌ماند ولی عضو اتاق نمی‌شود و راهی به اتاق ندارد.
        this.sendTo(ws, { type: 'msg', msg: {
          type: 'chat', text: UPDATE_REQUIRED_MSG,
          fromId: 'server', name: 'سینمای چندنفره',
          uid: 'update-required-' + Date.now(),
        }});
        return;
      }
    }

    if (data.type === 'create') {
      const token = cleanToken(data.token);
      const videoUrl = cleanVideoUrl(data.videoUrl);
      if (!token || !videoUrl) {
        this.sendTo(ws, { type: 'error', code: 'bad-request' });
        return;
      }
      const name = cleanName(data.name);
      if (room && !expired && room.meta.hostToken !== token) {
        this.sendTo(ws, { type: 'error', code: 'code-taken' });
        return;
      }
      const returning = !!(room && !expired);
      if (!room || expired) {
        this.room = {
          meta: {
            code: att.code, videoUrl: videoUrl,
            hostToken: token, hostPubId: null, hostName: name,
            createdAt: Date.now(), lastActivity: Date.now(),
            state: cleanState(data.state), membersByToken: {},
          },
          away: {},
        };
      } else {
        const videoChanged = room.meta.videoUrl !== videoUrl;
        room.meta.videoUrl = videoUrl;
        room.meta.hostName = name;
        if (videoChanged) {
          this.broadcast({ type: 'msg', msg: {
            type: 'video', videoUrl: videoUrl,
            fromId: room.meta.hostPubId, name: name,
          } }, ws);
        }
      }
      await this.register(ws, att, token, name, true, returning);
      return;
    }

    if (data.type === 'join') {
      const token = cleanToken(data.token);
      if (!token) {
        this.sendTo(ws, { type: 'error', code: 'bad-request' });
        return;
      }
      if (!room || expired) {
        if (expired) {
          this.room = null;
          await this.ctx.storage.delete('room');
        }
        this.sendTo(ws, { type: 'error', code: 'not-found' });
        return;
      }
      const name = cleanName(data.name);
      const isHost = room.meta.hostToken === token;
      const knownRecord = room.meta.membersByToken[token];
      const alreadyIn = !!knownRecord &&
        this.members().some(m => m.id === knownRecord.pubId);
      if (!alreadyIn && this.activeCount() >= MAX_MEMBERS) {
        this.sendTo(ws, { type: 'error', code: 'full' });
        return;
      }
      const returning = !!knownRecord;
      if (isHost) room.meta.hostName = name;
      await this.register(ws, att, token, name, isHost, returning);
      return;
    }

    // از اینجا به بعد فقط عضو ثبت‌شده اتاق اجازه دارد.
    if (!att.token || !room) return;
    room.meta.lastActivity = Date.now();

    if (data.type === 'msg') {
      const msg = data.msg;
      if (!msg || typeof msg.type !== 'string') return;
      // هویت فرستنده از روی ثبت سرور نوشته می‌شود، نه ادعای کلاینت.
      msg.fromId = att.pubId;
      msg.name = att.name;
      if (msg.type === 'chat') msg.text = String(msg.text || '').slice(0, 500);
      if (msg.type === 'emoji') msg.emoji = String(msg.emoji || '').slice(0, 16);
      if (msg.type === 'state') {
        const st = cleanState(msg);
        if (!st) return;
        msg.playing = st.playing; msg.time = st.time;
        msg.rate = st.rate; msg.ts = st.ts;
        att.playing = st.playing;
        ws.serializeAttachment(att);
        room.meta.state = Object.assign({}, st,
          { fromId: att.pubId, name: att.name });
        await this.save(!!msg.action); // پلی/استپ/جابه‌جایی فوری ذخیره می‌شود
      } else if (msg.type === 'mic') {
        att.speaking = !!msg.on;
        ws.serializeAttachment(att);
      } else {
        await this.save(false);
      }
      this.broadcast({ type: 'msg', msg: msg }, ws);
      return;
    }

    if (data.type === 'signal') {
      // relay پیام‌های اتصال صدای WebRTC (offer/answer/candidate)
      const to = cleanToken(data.to);
      if (!to || to === att.pubId || !data.data) return;
      for (const other of this.ctx.getWebSockets()) {
        const a = other.deserializeAttachment() || {};
        if (a.pubId === to) {
          this.sendTo(other,
            { type: 'signal', from: att.pubId, data: data.data });
          return;
        }
      }
      return;
    }

    if (data.type === 'bye') {
      const token = att.token, pubId = att.pubId;
      const name = att.name, wasHost = !!att.host;
      att.token = null; att.pubId = null;
      ws.serializeAttachment(att);
      delete room.away[pubId];
      delete room.meta.membersByToken[token];
      if (Object.keys(room.meta.membersByToken).length === 0) {
        this.room = null;
        await this.ctx.storage.delete('room');
        try { ws.close(1000, 'bye'); } catch (e) { /* */ }
        return;
      }
      await this.save(true);
      this.broadcast({
        type: 'event', event: 'left',
        member: { id: pubId, name: name, host: wasHost },
      }, ws);
      this.broadcastMembers(ws);
      try { ws.close(1000, 'bye'); } catch (e) { /* */ }
      return;
    }
  }

  async memberGone(ws) {
    const att = ws.deserializeAttachment() || {};
    if (!att.token) return;
    // اگر همان عضو با سوکت تازه‌ای برگشته، این بسته‌شدن قدیمی است.
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const a = other.deserializeAttachment() || {};
      if (a.token === att.token) return;
    }
    const room = await this.load();
    if (!room) return;
    room.away[att.pubId] = {
      token: att.token,
      name: att.name, host: !!att.host,
      playing: att.playing, session: att.session,
      joinedAt: att.joinedAt || 0, awaySince: Date.now(),
    };
    room.meta.lastActivity = Date.now();
    await this.save(true);
    await this.scheduleAlarm();
    this.broadcastMembers(ws);
  }
  async webSocketClose(ws) { await this.memberGone(ws); }
  async webSocketError(ws) { await this.memberGone(ws); }

  async alarm() {
    const room = await this.load();
    if (!room) return;
    const now = Date.now();
    let changed = false;
    for (const pubId in room.away) {
      if (now - room.away[pubId].awaySince > AWAY_GRACE_MS) {
        const m = room.away[pubId];
        delete room.away[pubId];
        changed = true;
        this.broadcast({
          type: 'event', event: 'left',
          member: { id: pubId, name: m.name, host: !!m.host },
        });
      }
    }
    if (this.activeCount() === 0 &&
        Object.keys(room.away).length === 0 &&
        now - room.meta.lastActivity > ROOM_IDLE_MS) {
      this.room = null;
      await this.ctx.storage.delete('room');
      return;
    }
    if (changed) {
      await this.save(true);
      this.broadcastMembers();
    }
    await this.scheduleAlarm();
  }
}

// ============================================================
// پنل مدیریت: آمار مصرف ریکوئست کلادفلر
// ------------------------------------------------------------
// صفحه مدیریت توی خود سایت است ولی آدرس جدا دارد و از هیچ‌جای
// سایت به آن لینک نیست. این مسیر فقط با کلید مدیریت جواب می‌دهد
// و آمار را با توکن خود سرور از API کلادفلر می‌گیرد؛ توکن هیچ‌وقت
// به مرورگر نمی‌رسد. برای فعال‌شدن، سه Secret روی Worker لازم است:
//   ADMIN_KEY      کلید ورود پنل مدیریت
//   CF_API_TOKEN   توکن کلادفلر با دسترسی Account Analytics: Read
//   CF_ACCOUNT_ID  شناسه حساب کلادفلر
// سقف رایگان Workers روزی ۱۰۰٬۰۰۰ ریکوئست است و ساعت ۰۰:۰۰ UTC
// از اول شروع می‌شود.
// ============================================================
const CF_DAILY_LIMIT = 100000;

async function adminStats(request, env) {
  let body = null;
  try { body = await request.json(); } catch (e) { /* */ }
  if (!env.ADMIN_KEY) {
    return accountJson({ ok: false,
      error: 'کلید مدیریت (ADMIN_KEY) هنوز روی سرور تنظیم نشده.' }, 503);
  }
  if (!timingSafeEqual(String((body && body.key) || ''), env.ADMIN_KEY)) {
    return accountJson({ ok: false, error: 'کلید مدیریت اشتباهه.' }, 401);
  }
  const out = {
    ok: true,
    serverTime: new Date().toISOString(),
    dailyLimit: CF_DAILY_LIMIT,
    cfConfigured: !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID),
    days: null, today: null, cfError: null,
  };
  if (!out.cfConfigured) return accountJson(out);

  const now = new Date();
  const since = new Date(now.getTime() - 6 * 24 * 3600 * 1000);
  since.setUTCHours(0, 0, 0, 0);
  const query = `query($accountTag: String!, $since: Time!, $until: Time!, $script: String!) {
    viewer { accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(limit: 100, filter: {
        datetime_geq: $since, datetime_leq: $until, scriptName: $script
      }) {
        dimensions { date }
        sum { requests errors }
      }
    } }
  }`;
  try {
    const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: {
        'authorization': 'Bearer ' + env.CF_API_TOKEN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        query,
        variables: {
          accountTag: env.CF_ACCOUNT_ID,
          since: since.toISOString(),
          until: now.toISOString(),
          script: env.WORKER_NAME || 'jojo-cinema',
        },
      }),
    });
    const data = await res.json().catch(() => null);
    const rows = data && data.data && data.data.viewer &&
      data.data.viewer.accounts && data.data.viewer.accounts[0] &&
      data.data.viewer.accounts[0].workersInvocationsAdaptive;
    if (!res.ok || !Array.isArray(rows)) {
      out.cfError = 'cloudflare-analytics-unavailable';
      return accountJson(out);
    }
    const byDate = {};
    for (const r of rows) {
      const date = r.dimensions && r.dimensions.date;
      if (!date) continue;
      byDate[date] = {
        date,
        requests: (r.sum && r.sum.requests) || 0,
        errors: (r.sum && r.sum.errors) || 0,
      };
    }
    out.days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 3600 * 1000);
      const key = d.toISOString().slice(0, 10);
      out.days.push(byDate[key] || { date: key, requests: 0, errors: 0 });
    }
    out.today = out.days[out.days.length - 1];
  } catch (e) {
    out.cfError = 'cloudflare-analytics-unavailable';
  }
  return accountJson(out);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/admin/stats') {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': 'content-type',
          },
        });
      }
      if (request.method !== 'POST') {
        return accountJson({ ok: false, error: 'درخواست نامعتبر بود.' }, 400);
      }
      return adminStats(request, env);
    }
    if (url.pathname === '/app-version') {
      // آپدیت اجباری اپ: نسخه‌های پایین‌تر از minVersionCode قفل می‌شوند.
      // برای اجباری‌کردن نسخه بعدی، APP_MIN_VERSION_CODE و
      // APP_LATEST_VERSION_NAME را در متغیرهای Worker بالا ببر.
      return accountJson({
        ok: true,
        minVersionCode: appMinVersion(env),
        latestVersionName: appLatestVersion(env),
        downloadUrl: appDownloadUrl(env),
      });
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      return new Response(
        'jojo-cinema server is running. ' +
        'Rooms connect over WebSocket at /ws?room=CODE; optional personal pages at /account/*',
        {
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'access-control-allow-origin': '*',
          },
        });
    }
    if (url.pathname.startsWith('/account/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': 'content-type',
          },
        });
      }
      if (request.method !== 'POST' || !env.ROOMS) {
        return accountJson({ ok:false, error:'درخواست نامعتبر بود.' }, 400);
      }
      let body = null;
      try { body = await request.clone().json(); } catch (e) { /* */ }
      const username = cleanUsername(body && body.username);
      if (!username) {
        return accountJson({ ok:false,
          error:'نام کاربری باید ۳ تا ۲۴ حرف باشه؛ حرف، عدد، نقطه، خط تیره و زیرخط قبوله.' }, 400);
      }
      /* هر حساب Durable Object خودش را دارد؛ نامش با کد اتاق قاطی نمی‌شود */
      const id = env.ROOMS.idFromName('account:' + username);
      return env.ROOMS.get(id).fetch(request);
    }
    if (url.pathname === '/ice-servers') {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': 'content-type',
          },
        });
      }
      if (request.method !== 'POST' || !env.ROOMS) {
        return new Response(JSON.stringify({ iceServers: [] }), {
          status: 400,
          headers: { 'content-type': 'application/json',
                     'access-control-allow-origin': '*' },
        });
      }
      let body = null;
      try { body = await request.clone().json(); } catch (e) { /* */ }
      const code = String((body && body.room) || '').toUpperCase();
      if (!/^[A-Z0-9]{4,8}$/.test(code)) {
        return new Response(JSON.stringify({ iceServers: [] }), {
          status: 400,
          headers: { 'content-type': 'application/json',
                     'access-control-allow-origin': '*' },
        });
      }
      const id = env.ROOMS.idFromName(code);
      return env.ROOMS.get(id).fetch(request);
    }
    if (url.pathname === '/ws') {
      const code = (url.searchParams.get('room') || '').toUpperCase();
      if (!/^[A-Z0-9]{4,8}$/.test(code)) {
        return new Response('bad room code', { status: 400 });
      }
      if (!env.ROOMS) {
        return new Response(
          'Durable Object binding ROOMS is missing. ' +
          'Add a Durable Object binding named ROOMS for class Room.',
          { status: 500 });
      }
      const id = env.ROOMS.idFromName(code);
      return env.ROOMS.get(id).fetch(request);
    }
    return new Response('not found', { status: 404 });
  },
};