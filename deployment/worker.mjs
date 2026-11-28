import '../bot-outfit.js';

const botsPath = '/api/community/bots';
const keyPath = '/api/community/upload-key';
const verifyKeyPath = '/api/community/verify-upload-key';
const membersPath = '/api/community/members';
const minePath = '/api/community/mine';
const templateProfilePath = '/api/community/template-intro';
const classPositionPath = '/api/class/position/batch';
const classLivePath = '/api/class/live';
const identifier = /^[a-f0-9]{32}$/;
const botId = /^post-[a-f0-9]{32}$/;
const shapeOptions = new Set(['orb', 'tile', 'cloud', 'pebble', 'drop', 'badge', 'bloom', 'star']);
const pageSize = 12;
const maxBody = 18_000;
const maxName = 120;
const maxIntro = 1200;
const maxTemplateHtml = 256_000;
const emptyTemplateProfile = Object.freeze({name:'', introduction:''});
const encoder = new TextEncoder();

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json' || !request.body) {
    throw new RequestError(415, '请从小屋的上传页提交。');
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBody) throw new RequestError(413, '投稿内容太长，请缩短后再提交。');
      text += decoder.decode(value, {stream:true});
    }
    const value = JSON.parse(text + decoder.decode());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, '无法读取投稿资料。');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function normalizeKey(value) {
  return typeof value === 'string' && value.length <= 256 ? value.trim() : '';
}

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const keyDigest = async key => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key))));

function sameDigest(first, second) {
  return crypto.subtle.timingSafeEqual(encoder.encode(first), encoder.encode(second));
}

function readText(value, label, limit, {optional = false, multiline = false} = {}) {
  const text = typeof value === 'string' ? value.trim().replace(/\r\n/g, '\n') : '';
  if ((!text && !optional) || text.length > limit) {
    throw new RequestError(400, label + '需要在 1 到 ' + limit + ' 字之间。');
  }
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text) || (!multiline && /[\n\t]/.test(text))) {
    throw new RequestError(400, '请检查' + label + '里的换行和特殊字符。');
  }
  return text;
}

function readTemplate(value) {
  const text = readText(value, 'Grok 模板链接', 1000, {optional:true});
  if (!text) return '';
  try {
    const url = new URL(text);
    const match = /^\/bot\/([A-Za-z0-9_-]{16,120})\/?$/.exec(url.pathname);
    if (match && ['https://x.ai', 'https://www.x.ai'].includes(url.origin) && !url.username && !url.password) {
      return 'https://x.ai/bot/' + match[1];
    }
  } catch {}
  throw new RequestError(400, '请填写完整的 Grok Bot 分享模板链接。');
}

function plainTemplateText(html, limit, singleLine = false) {
  const entities = {amp:'&', apos:"'", quot:'"', lt:'<', gt:'>', nbsp:' ', hellip:'…'};
  const text = html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(#(?:x[0-9a-f]+|\d+)|amp|apos|quot|lt|gt|nbsp|hellip);/gi, (_, name) => {
      const key = name.toLowerCase();
      if (key[0] !== '#') return entities[key];
      const value = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return value > 0 && value <= 0x10ffff && (value < 0xd800 || value > 0xdfff) ? String.fromCodePoint(value) : '';
    })
    .replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  return (singleLine ? text.replace(/\s+/g, ' ') : text)
    .trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

function readPublicTemplateProfile(html, url) {
  // Prefer the published card over the link preview, where the introduction may be shortened.
  const article = /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i.exec(html)?.[1];
  const heading = article && /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(article)?.[1];
  const paragraph = heading && /<p\b[^>]*\bclass\s*=\s*(["'])[^"']*\bline-clamp-\d+\b[^"']*\1[^>]*>([\s\S]*?)<\/p\s*>/i.exec(article)?.[2];
  const hasTemplateLink = html.includes('grokbot://app/v1/bot-template?id=' + url.split('/').at(-1));
  if (!paragraph && !hasTemplateLink) return emptyTemplateProfile;
  let name = heading ? plainTemplateText(heading, maxName, true) : '';
  let introduction = paragraph ? plainTemplateText(paragraph, maxIntro) : '';
  if ((name && introduction) || !hasTemplateLink) return {name, introduction};

  for (const [tag] of html.matchAll(/<meta\s+(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
    const property = /\bproperty\s*=\s*(["'])og:(title|description)\1/i.exec(tag)?.[2]?.toLowerCase();
    if (!property) continue;
    const content = /\bcontent\s*=\s*(["'])([\s\S]*?)\1/i.exec(tag)?.[2];
    if (!content) continue;
    if (!name && property === 'title') name = plainTemplateText(content, maxName, true);
    if (!introduction && property === 'description') introduction = plainTemplateText(content, maxIntro);
    if (name && introduction) break;
  }
  return {name, introduction};
}

async function lookupTemplateProfile(value) {
  const url = readTemplate(value);
  if (!url) return emptyTemplateProfile;
  try {
    const response = await fetch(url, {
      headers:{Accept:'text/html'}, redirect:'manual', signal:AbortSignal.timeout(6000),
    });
    if (!response.ok || !response.body || !response.headers.get('Content-Type')?.includes('text/html')) {
      return emptyTemplateProfile;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let remaining = maxTemplateHtml, html = '';
    try {
      while (remaining > 0) {
        const {done, value:chunk} = await reader.read();
        if (done) break;
        const part = chunk.subarray(0, remaining);
        html += decoder.decode(part, {stream:true});
        remaining -= part.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return readPublicTemplateProfile(html + decoder.decode(), url);
  } catch {
    return emptyTemplateProfile;
  }
}

function profileData(packet, saved) {
  const templateUrl = readTemplate(packet.templateUrl);
  const outfit = globalThis.CabinOutfit.active(packet.outfit === undefined ? saved?.outfit : packet.outfit);
  const introduction = packet.introduction === undefined ? saved?.introduction
    : readText(packet.introduction, 'BOT 使用介绍', maxIntro, {optional:true, multiline:true});
  const profile = {
    v:1,
    name:readText(packet.name, 'Bot 名称', maxName, {optional:!saved && Boolean(templateUrl)}) || 'Grok BOT',
    job:readText(packet.job, '岗位', 20),
    instructions:readText(saved ? saved.instructions : packet.instructions, '工作指令', 2400,
      {optional:Boolean(templateUrl), multiline:true}),
    shape:shapeOptions.has(packet.shape) ? packet.shape : 'orb',
    color:typeof packet.color === 'string' && /^#[a-f0-9]{6}$/i.test(packet.color) ? packet.color.toLowerCase() : '#27d875',
    ...(templateUrl ? {templateUrl} : {}),
    ...(introduction !== undefined ? {introduction} : {}),
    ...(Object.keys(outfit).length ? {outfit} : {}),
  };
  return JSON.stringify(profile);
}

function record(row) {
  return {...JSON.parse(row.data), id:row.id, createdAt:row.created_at, revision:row.revision};
}

async function listBots(db, before, memberId) {
  if (before && (!/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(Number(before)))) {
    throw new RequestError(400, '投稿名册页码无效。');
  }
  const conditions = [], values = [];
  if (memberId === null) conditions.push('member_id IS NULL');
  else if (memberId) {
    conditions.push('member_id = ?');
    values.push(memberId);
  }
  if (before) {
    conditions.push('seq < ?');
    values.push(Number(before));
  }
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const rows = await db.prepare('SELECT * FROM community_bots' + where + ' ORDER BY seq DESC LIMIT ?')
    .bind(...values, pageSize + 1).all();
  return {
    bots:rows.results.slice(0, pageSize).map(record),
    next:rows.results.length > pageSize ? rows.results[pageSize - 1].seq : null,
  };
}

async function requireOwner(env, key) {
  const owner = normalizeKey(env.BOT_OWNER_KEY);
  const supplied = normalizeKey(key);
  if (!owner) throw new RequestError(503, '屋主密钥设置暂未启用。');
  const digest = await keyDigest(owner);
  if (!supplied || !sameDigest(await keyDigest(supplied), digest)) {
    throw new RequestError(403, '屋主密钥不正确。');
  }
  return digest;
}

async function updateUploadKey(env, payload) {
  const ownerDigest = await requireOwner(env, payload.ownerKey);
  const newKey = normalizeKey(payload.uploadKey);
  if (newKey.length < 16) throw new RequestError(400, '上传密钥需填写 16 到 256 个字符。');
  const digest = await keyDigest(newKey);
  if (sameDigest(digest, ownerDigest)) {
    throw new RequestError(400, '请为上传使用单独的密钥。');
  }
  if (await env.DB.prepare('SELECT id FROM cabin_members WHERE digest = ?').bind(digest).first('id')) {
    throw new RequestError(400, '请给共用投稿单独设置一把密钥。');
  }
  await env.DB.prepare(
    'INSERT INTO cabin_upload_key (id, digest) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET digest=excluded.digest'
  ).bind(digest).run();
}

async function requireUploadKey(db, key, personalOnly = false) {
  const supplied = normalizeKey(key);
  if (!supplied) throw new RequestError(403, '请填写屋主提供的上传密钥。');
  const digest = await keyDigest(supplied);
  const memberId = await db.prepare('SELECT id FROM cabin_members WHERE digest = ?').bind(digest).first('id');
  if (memberId) return {memberId, digest};
  const authorized = await db.prepare('SELECT digest FROM cabin_upload_key WHERE id = 1').first('digest');
  if (!authorized || !sameDigest(digest, authorized)) {
    throw new RequestError(403, '上传密钥不正确或已更换。');
  }
  if (personalOnly) throw new RequestError(403, '请用屋主发给你的个人密钥。共用密钥的投稿归属由屋主确认。');
  return {memberId:null, digest};
}

function uploadKeyCondition({memberId, digest}) {
  return memberId
    ? {sql:'EXISTS (SELECT 1 FROM cabin_members WHERE id = ? AND digest = ?)', values:[memberId, digest]}
    : {sql:'EXISTS (SELECT 1 FROM cabin_upload_key WHERE id = 1 AND digest = ?)', values:[digest]};
}

async function publishBot(env, payload) {
  const authorized = await requireUploadKey(env.DB, payload.uploadKey);
  const packet = payload.packet;
  if (payload.publish !== true || packet?.v !== 1 || typeof packet.requestId !== 'string' || !identifier.test(packet.requestId)) {
    throw new RequestError(400, '请确认 Bot 资料并提交公开投稿。');
  }
  const id = 'post-' + packet.requestId;
  const data = profileData(packet);
  const gate = uploadKeyCondition(authorized);
  // Recheck within the write so a rotated key cannot authorize a late upload.
  const insert = env.DB.prepare(
    'INSERT INTO community_bots (id, created_at, data, member_id) SELECT ?, ?, ?, ? ' +
    'WHERE ' + gate.sql + ' ON CONFLICT(id) DO NOTHING'
  ).bind(id, Date.now(), data, authorized.memberId, ...gate.values);
  const select = env.DB.prepare('SELECT * FROM community_bots WHERE id = ? AND ' + gate.sql).bind(id, ...gate.values);
  const [written, read] = await env.DB.batch([insert, select]);
  const row = read.results[0];
  if (!row) throw new RequestError(403, '上传密钥已更换，请向屋主核对。');
  if (row.member_id !== authorized.memberId || row.data !== data) {
    throw new RequestError(409, '这个投稿编号已经用过，请重新打开上传页。');
  }
  return {bot:record(row), created:written.meta.changes === 1};
}

async function editBot(db, id, payload) {
  const authorized = await requireUploadKey(db, payload.uploadKey, true);
  const {memberId} = authorized;
  const {packet, revision} = payload;
  if (packet?.v !== 1 || !Number.isSafeInteger(revision) || revision < 0) {
    throw new RequestError(400, '请重新打开要编辑的 BOT。');
  }
  const row = await db.prepare('SELECT * FROM community_bots WHERE id = ? AND member_id = ?').bind(id, memberId).first();
  if (!row) throw new RequestError(404, '请从「我的 BOT」选择要编辑的投稿。');
  const saved = JSON.parse(row.data);
  const data = profileData(packet, saved);
  const gate = uploadKeyCondition(authorized);
  const update = db.prepare('UPDATE community_bots SET data = ?, revision = revision + 1 ' +
    'WHERE id = ? AND member_id = ? AND revision = ? AND ' + gate.sql)
    .bind(data, id, memberId, revision, ...gate.values);
  const select = db.prepare('SELECT * FROM community_bots WHERE id = ? AND member_id = ? AND ' + gate.sql)
    .bind(id, memberId, ...gate.values);
  const [changed, refreshed] = await db.batch([update, select]);
  if (!refreshed.results[0]) throw new RequestError(403, '上传密钥已更换，请向屋主核对。');
  if (changed.meta.changes !== 1) throw new RequestError(409, '这位 BOT 已在其他页面更新。请重新载入后再编辑。');
  return {bot:record(refreshed.results[0])};
}

async function manageMembers(env, payload) {
  await requireOwner(env, payload.ownerKey);
  const db = env.DB;
  if (payload.action === 'list') {
    const {results:members} = await db.prepare('SELECT id, label FROM cabin_members ORDER BY label COLLATE NOCASE, id').all();
    const unassigned = await listBots(db, payload.before, null);
    return {members, ...unassigned};
  }
  if (payload.action === 'issue') {
    const label = readText(payload.label, '成员姓名或备注', 40);
    const id = crypto.randomUUID().replace(/-/g, '');
    const uploadKey = 'cabin_' + hex(crypto.getRandomValues(new Uint8Array(24)));
    const issued = await db.prepare('INSERT INTO cabin_members (id, label, digest) VALUES (?, ?, ?) ON CONFLICT(label) DO NOTHING')
      .bind(id, label, await keyDigest(uploadKey)).run();
    if (issued.meta.changes !== 1) throw new RequestError(409, '这个成员已有个人密钥，可选择重发。');
    return {member:{id, label}, uploadKey};
  }
  const memberId = payload.memberId;
  if (typeof memberId !== 'string' || !identifier.test(memberId)) throw new RequestError(400, '请选择成员。');
  if (payload.action === 'rotate') {
    const uploadKey = 'cabin_' + hex(crypto.getRandomValues(new Uint8Array(24)));
    const updated = await db.prepare('UPDATE cabin_members SET digest = ? WHERE id = ?')
      .bind(await keyDigest(uploadKey), memberId).run();
    if (updated.meta.changes !== 1) throw new RequestError(404, '请刷新页面后再选成员。');
    return {uploadKey};
  }
  if (payload.action === 'assign') {
    if (typeof payload.botId !== 'string' || !botId.test(payload.botId)) throw new RequestError(400, '请选择待绑定的 BOT。');
    const updated = await db.prepare('UPDATE community_bots SET member_id = ? WHERE id = ? AND member_id IS NULL ' +
      'AND EXISTS (SELECT 1 FROM cabin_members WHERE id = ?)').bind(memberId, payload.botId, memberId).run();
    if (updated.meta.changes !== 1) throw new RequestError(409, '请刷新列表，再选择待绑定的 BOT 和对应成员。');
    return {assigned:true};
  }
  throw new RequestError(400, '请从设置页选择密钥操作。');
}

export class ClassroomRoom {
  constructor(state) { this.state = state; this.clients = new Set(); this.latest = null; }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/publish' && request.method === 'POST') {
      const payload = await request.json();
      if (!Number.isSafeInteger(payload.sequence) || !Array.isArray(payload.positions)) return new Response('invalid', {status:400});
      const previous = await this.state.storage.get('latest');
      if (previous && payload.sequence <= previous.sequence) return new Response('stale', {status:409});
      const snapshot = {type:'snapshot',classId:'qieman',sequence:payload.sequence,receivedAt:payload.receivedAt,positions:payload.positions};
      await this.state.storage.put('latest', snapshot);
      const packet = JSON.stringify(snapshot);
      for (const socket of this.clients) { try { socket.send(packet); } catch { this.clients.delete(socket); } }
      return Response.json({accepted:true});
    }
    if (url.pathname === '/live' && request.method === 'GET') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      this.clients.add(server);
      server.addEventListener('close', () => this.clients.delete(server));
      server.addEventListener('error', () => this.clients.delete(server));
      const latest = await this.state.storage.get('latest');
      if (latest) server.send(JSON.stringify(latest));
      return new Response(null, {status:101, webSocket:client});
    }
    return new Response('not found', {status:404});
  }
}

export default {
  async fetch(request, env) {
    const {pathname, searchParams} = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allowed = origin && origin === env.CABIN_SITE_ORIGIN;
    const headers = new Headers({
      'Content-Type':'application/json; charset=utf-8',
      'Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff',
      'Vary':'Origin',
    });
    if (request.method === 'GET') headers.set('Access-Control-Allow-Origin', '*');
    else if (allowed) headers.set('Access-Control-Allow-Origin', origin);
    const reply = (status, data) => new Response(JSON.stringify(data), {status, headers});
    try {
      if (pathname === classPositionPath && request.method === 'POST') {
        const expected = typeof env.CLASS_TRACKER_KEY === 'string' ? env.CLASS_TRACKER_KEY : '';
        const supplied = request.headers.get('Authorization') || '';
        if (!expected || !supplied.startsWith('Bearer ') ||
            !sameDigest(await keyDigest(supplied.slice(7)), await keyDigest(expected))) {
          throw new RequestError(401, '定位服务未授权。');
        }
        const payload = await readJson(request);
        if (payload.v !== 1 || payload.classId !== 'qieman' ||
            !Number.isSafeInteger(payload.sequence) || !Array.isArray(payload.positions) ||
            payload.positions.length > 42) throw new RequestError(400, '位置数据格式无效。');
        const seen = new Set();
        for (const item of payload.positions) {
          if (!item || !Number.isInteger(item.seat) || item.seat < 1 || item.seat > 42 ||
              seen.has(item.seat) || !Number.isFinite(item.u) || !Number.isFinite(item.v) ||
              item.u < 0 || item.u > 1 || item.v < 0 || item.v > 1 ||
              !['seated','standing','walking','unknown','lost'].includes(item.state) ||
              !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) {
            throw new RequestError(400, '位置数据包含无效座位、坐标或状态。');
          }
          seen.add(item.seat);
        }
        const id = env.CLASSROOM_ROOMS.idFromName('qieman');
        const room = env.CLASSROOM_ROOMS.get(id);
        const forwarded = new Request('https://classroom-room.internal/publish', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({sequence:payload.sequence,positions:payload.positions,receivedAt:Date.now()})
        });
        const result = await room.fetch(forwarded);
        if (!result.ok) throw new RequestError(503, '教室实时服务暂时不可用。');
        return reply(202, {accepted:true,sequence:payload.sequence});
      }
      if (pathname === classLivePath && request.method === 'GET') {
        const id = env.CLASSROOM_ROOMS.idFromName('qieman');
        return env.CLASSROOM_ROOMS.get(id).fetch(new Request('https://classroom-room.internal/live' + url.search));
      }
      const id = pathname.startsWith(botsPath + '/') ? pathname.slice(botsPath.length + 1) : '';
      const isPostRoute = [botsPath, keyPath, verifyKeyPath, membersPath, minePath, templateProfilePath].includes(pathname);
      const isBot = botId.test(id);
      if (request.method === 'OPTIONS' && (isPostRoute || isBot) && allowed) {
        headers.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
        headers.set('Access-Control-Allow-Headers', 'Content-Type');
        headers.set('Access-Control-Max-Age', '600');
        return new Response(null, {status:204, headers});
      }
      if ((request.method === 'POST' && isPostRoute) || (request.method === 'PATCH' && isBot)) {
        if (origin && !allowed) throw new RequestError(403, '请从小屋的上传页提交。');
        const payload = await readJson(request);
        if (pathname === templateProfilePath) {
          return reply(200, await lookupTemplateProfile(payload.templateUrl));
        }
        if (request.method === 'PATCH') return reply(200, await editBot(env.DB, id, payload));
        if (pathname === membersPath) return reply(200, await manageMembers(env, payload));
        if (pathname === minePath) {
          const {memberId} = await requireUploadKey(env.DB, payload.uploadKey, true);
          return reply(200, await listBots(env.DB, payload.before, memberId));
        }
        if (pathname === keyPath) {
          await updateUploadKey(env, payload);
          return reply(200, {updated:true});
        }
        if (pathname === verifyKeyPath) {
          const {memberId} = await requireUploadKey(env.DB, payload.uploadKey);
          return reply(200, {valid:true, personal:Boolean(memberId)});
        }
        const result = await publishBot(env, payload);
        return reply(result.created ? 201 : 200, result);
      }
      if (request.method === 'GET') {
        if (pathname === botsPath) return reply(200, await listBots(env.DB, searchParams.get('before')));
        if (isBot) {
          const row = await env.DB.prepare('SELECT * FROM community_bots WHERE id = ?').bind(id).first();
          if (row) return reply(200, {bot:record(row)});
        }
      }
      return reply(404, {error:'小屋里没有这个请求。'});
    } catch (error) {
      if (error instanceof RequestError) return reply(error.status, {error:error.message});
      console.error('Cabin BOT API request failed', error?.name);
      return reply(503, {error:'小屋的投稿服务暂时连不上，请稍后再试。'});
    }
  },
};
