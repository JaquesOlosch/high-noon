// Online-Rekordliste. GET ?stage=0..2 liefert die besten 100. POST {do: submit | list | delete, id, stage, entries}
const crypto = require('crypto');
const { Pool } = require('pg');

let pool;
const db = () => pool || (pool = new Pool({ connectionString: process.env.HIGHNOON_DATABASE_URL, max: 3, idleTimeoutMillis: 5000, connectionTimeoutMillis: 8000 }));
const hash = s => crypto.createHash('sha256').update(s).digest();
const TOP = 100, KEEP = 10, POSTS = 60, WINDOW = '10 minutes';

// Höchstens erreichbare Punkte, nachgerechnet aus main.gd und skills.gd
const skills = l => l < 5 ? 0 : l <= 25 ? ([16, 17, 19, 21, 22, 23, 24, 25].includes(l) ? 2 : 1) : l < 35 ? 2 : 3;
const limit = [0, 0];
const maxScore = level => {
  for (let l = limit.length - 1; l < level; l++)
    limit[l + 1] = limit[l] + Math.ceil(2300 * (1 + 0.1 * (l - 1)) * (1 + 0.15 * skills(l))) * (l % 5 ? 1 : 2) + 500;   // 500: zwei Hüte
  return limit[level] + 500;                                                                                             // Hut des Gegners, der ihn erschoss
};

const BAD = /(hitler|himmler|goebbels|nazi|heilh|siegheil|nigg|neger|kanak|schwuchtel|faggot|fotze|hure|hurens|wichs|arschl|fick|fuck|cunt|bitch|penis|vagina|porn|rapist|vergewalt|kinderf|pedo|paedo|judens|vergas)/;
const plain = s => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[013457@$!]/g, c => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' })[c]).replace(/[^a-z]/g, '');
function cleanName(s) {
  if (typeof s !== 'string') return null;
  const n = s.normalize('NFC').replace(/[^\p{L}\p{N} ._'!-]/gu, '').replace(/ +/g, ' ').trim();
  return n && [...n].length <= 16 ? n : null;
}

async function body(req) {
  let b = req.body;
  if (b === undefined) {
    b = '';
    for await (const c of req) { b += c; if (b.length > 8000) throw 0; }
  }
  b = typeof b === 'string' || Buffer.isBuffer(b) ? JSON.parse(b) : b;
  if (!b || typeof b !== 'object') throw 0;
  return b;
}

const LIST = `select name, score, level, device, to_char(at, 'DD.MM.YYYY') date, player = $2 as me
  from scores where stage = $1 order by score desc, at limit ${TOP}`;
async function list(stage, player) {
  const rows = (await db().query(LIST, [stage, player])).rows;
  return rows.map(({ me, ...r }) => me ? { ...r, me } : r);
}
async function place(stage, player) {
  const r = await db().query(`select b.score, (select count(*)::int from scores s where s.stage = $1 and (s.score > b.score or s.score = b.score and s.at < b.at)) + 1 as place
    from scores b where b.stage = $1 and b.player = $2 order by b.score desc, b.at limit 1`, [stage, player]);
  return r.rows[0] || null;
}

// Zählt Anfragen je Anschluss. Gespeichert wird nur ein täglich wechselnder Hashwert, nie die Adresse.
async function tooMany(req) {
  const ip = req.headers['x-real-ip'] || req.socket.remoteAddress || '';
  const key = hash(process.env.HIGHNOON_SALT + new Date().toISOString().slice(0, 10) + ip);
  await db().query('delete from limits where until < now()');
  const r = await db().query(`insert into limits values ($1, 1, now() + interval '${WINDOW}') on conflict (key) do update set n = limits.n + 1 returning n`, [key]);
  return r.rows[0].n > POSTS;
}

module.exports = async (req, res) => {
  const send = (code, o, cache = 'no-store') => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', cache);
    res.end(JSON.stringify(o));
  };
  try {
    if (req.method === 'GET') {
      const stage = +new URL(req.url, 'http://x').searchParams.get('stage');
      if (![0, 1, 2].includes(stage)) return send(400, { error: 'stage' });
      return send(200, { stage, list: await list(stage, null) }, 'public, max-age=0, s-maxage=60, stale-while-revalidate=600');
    }
    if (req.method !== 'POST') return send(405, { error: 'method' });
    let b;
    try { b = await body(req); } catch { return send(400, { error: 'body' }); }
    if (typeof b.id !== 'string' || !/^[0-9a-f]{64}$/.test(b.id)) return send(400, { error: 'id' });
    if (await tooMany(req)) return send(429, { error: 'limit' });
    const player = hash(b.id);
    if (b.do === 'delete') {
      const r = await db().query('delete from scores where player = $1', [player]);
      return send(200, { deleted: r.rowCount });
    }
    if (![0, 1, 2].includes(b.stage)) return send(400, { error: 'stage' });
    const refused = [];
    if (b.do === 'submit') {
      if (!Array.isArray(b.entries) || b.entries.length > 30) return send(400, { error: 'entries' });
      for (const e of b.entries) {
        const name = cleanName(e && e.name);
        const ok = e && [0, 1, 2].includes(e.stage) && Number.isInteger(e.score) && Number.isInteger(e.level) && e.level >= 1 && e.level <= 500
          && e.score > 0 && e.score <= maxScore(e.level) && ['maus', 'controller', 'deck'].includes(e.device);
        if (!ok || !name || BAD.test(plain(name))) { refused.push({ name: String(e && e.name).slice(0, 16), why: ok ? 'name' : 'score' }); continue; }
        await db().query(`insert into scores (player, who, stage, name, score, level, device, version) values ($1, $2, $3, $4, $5, $6, $7, $8)
          on conflict (player, who, stage) do update set name = excluded.name, score = excluded.score, level = excluded.level, device = excluded.device, version = excluded.version, at = now()
          where excluded.score > scores.score`, [player, name.toLowerCase(), e.stage, name, e.score, e.level, e.device, String(b.version || '').replace(/[^0-9.]/g, '').slice(0, 12)]);
        await db().query(`delete from scores where player = $1 and stage = $2 and who not in (select who from scores where player = $1 and stage = $2 order by score desc, at limit ${KEEP})`, [player, e.stage]);
      }
    } else if (b.do !== 'list') return send(400, { error: 'do' });
    const [l, me] = await Promise.all([list(b.stage, player), place(b.stage, player)]);
    return send(200, { stage: b.stage, list: l, me, refused });
  } catch (e) {
    console.error('scores', e.code || '', e.message);
    return send(503, { error: 'server' });
  }
};
module.exports.maxScore = maxScore;
