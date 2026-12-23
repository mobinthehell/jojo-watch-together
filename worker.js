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
// اگر کلید TURN کلادفلر (Realtime) در تنظیمات Worker گذاشته شود
// (TURN_KEY_ID و TURN_API_TOKEN)، سرور برای اعضای اتاق اعتبارنامه
// کوتاه‌مدت TURN صادر می‌کند تا صدا از NAT و VPN رد شود؛ بدون آن
// هم کلاینت از TURNهای عمومی داخلی خودش استفاده می‌کند.
// ============================================================

const MAX_MEMBERS = 12;
const AWAY_GRACE_MS = 35000;          // مهلت برگشتن عضو قطع‌شده
const ROOM_IDLE_MS = 5 * 60 * 1000; // اتاق خالی حداکثر پنج دقیقه نگه داشته می‌شود
const MAX_MESSAGE_BYTES = 300 * 1024; // سقف هر پیام (زیرنویس تکه‌ای هم جا می‌شود)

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
    server.serializeAttachment({
      code: code, token: null, pubId: null, name: null, host: false,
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/health') {
      return new Response(
        'jojo-cinema server is running. ' +
        'Rooms connect over WebSocket at /ws?room=CODE',
        {
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'access-control-allow-origin': '*',
          },
        });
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