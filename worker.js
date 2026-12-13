/* ==========================================================================
   SORTEOS · Worker de Cloudflare (API)
   --------------------------------------------------------------------------
   Bindings (Worker → Settings → Bindings):
     DB   → base de datos D1           (obligatorio)
     IMG  → bucket R2                  (opcional: sin R2 las fotos se guardan en D1)
   Variables (Worker → Settings → Variables and Secrets):
     ADMIN_PIN        → PIN del panel   (obligatorio, tipo Secret)
     ALLOWED_ORIGIN   → ej: https://sorteos.tuusuario.workers.dev (opcional, por defecto *)
     TURNSTILE_SITEKEY → clave pública de Turnstile (wrangler.toml)  ┐ antispam: se activa
     TURNSTILE_SECRET  → clave secreta (Secret)                      ┘ solo si están las dos
     RENIEC_API_KEY    → clave de shalom-api.lat (Secret) para completar el nombre con el DNI (opcional)
   Las tablas se crean solas en la primera petición.
   ========================================================================== */

const CFG = {
  CACHE_MS: 12000,   // caché en memoria de lecturas públicas (ahorra lecturas D1)
  VIVO_CACHE_MS: 3000,     // caché corta del estado en vivo (la consultan todos los que miran)
  GIRO_ESPERA_MS: 12000,   // la ruleta empieza 12 s después de sortear: da tiempo a que todos se enteren
  IP_MAX: 6,         // registros máximos por IP...
  IP_WIN: 10 * 60e3, // ...dentro de esta ventana
  MAX_IMG: 1.5e6,    // peso máx. de comprobante (bytes)
  MAX_NUM: 10000,    // números máximos por sorteo
  RETRIES: 4,        // reintentos ante escrituras simultáneas
  PAPELERA_DIAS: 30, // días en la papelera antes de borrarse para siempre
  PIN_MAX: 5,             // PIN equivocado X veces seguidas...
  PIN_BLOQUEO: 15 * 60e3, // ...bloquea ese dispositivo/red durante 15 minutos
  DNI_IP_MAX: 12,         // consultas de DNI nuevas por IP...
  DNI_IP_WIN: 10 * 60e3,  // ...cada 10 minutos
  DNI_DIA: 150,           // tope de consultas NUEVAS al día (las de la caché no cuentan ni cuestan)
  DNI_CACHE_DIAS: 365,    // un nombre consultado se reutiliza un año sin volver a pagar
};
const RENIEC_URL = 'https://api.shalom-api.lat/account/dni/';

/* ---------------- Esquema ---------------- */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS rifas (id TEXT PRIMARY KEY, cfg TEXT NOT NULL, board TEXT NOT NULL, priv TEXT NOT NULL, ver INTEGER NOT NULL DEFAULT 0, act INTEGER NOT NULL DEFAULT 0, creado INTEGER)`,
  `CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, rifa TEXT NOT NULL, tok TEXT NOT NULL, nombre TEXT, cel TEXT, dni TEXT, nums TEXT, monto REAL, op TEXT, img TEXT, ih TEXT, est TEXT, creado INTEGER, vence INTEGER, ip TEXT, nota TEXT)`,
  `CREATE INDEX IF NOT EXISTS ix_part_rifa ON part(rifa, creado)`,
  `CREATE INDEX IF NOT EXISTS ix_part_exp ON part(rifa, est, vence)`,
  `CREATE INDEX IF NOT EXISTS ix_part_cel ON part(rifa, cel)`,
  `CREATE INDEX IF NOT EXISTS ix_part_ip ON part(rifa, ip, creado)`,
  `CREATE INDEX IF NOT EXISTS ix_part_op ON part(rifa, op)`,
  `CREATE INDEX IF NOT EXISTS ix_part_ih ON part(rifa, ih)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_part_tok ON part(tok)`,
  `CREATE TABLE IF NOT EXISTS links (code TEXT PRIMARY KEY, rifa TEXT, data TEXT, usado INTEGER DEFAULT 0, creado INTEGER)`,
  `CREATE TABLE IF NOT EXISTS imgs (k TEXT PRIMARY KEY, mime TEXT, b64 TEXT)`,
  // Intentos de PIN fallidos por IP (guardada cifrada): n = fallos seguidos, hasta = fin del bloqueo
  `CREATE TABLE IF NOT EXISTS intentos (ip TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, ult INTEGER, hasta INTEGER NOT NULL DEFAULT 0)`,
  // Caché de RENIEC (nombre oficial por DNI) y contadores de consultas (por IP y por día)
  `CREATE TABLE IF NOT EXISTS dni (dni TEXT PRIMARY KEY, nombres TEXT, pat TEXT, mat TEXT, t INTEGER)`,
  `CREATE TABLE IF NOT EXISTS dniq (k TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, t INTEGER)`,
];
// Columnas agregadas después (papelera): bor = fecha en que entró a la papelera,
// prev = estado que tenía antes (para recuperarlo igual).
// fin = 1 → CULMINADO (ya participó). Al crear la columna, los pagados de sorteos ya realizados pasan a culminado.
const MIGRAR = [
  ['ALTER TABLE part ADD COLUMN bor INTEGER'], ['ALTER TABLE part ADD COLUMN prev TEXT'],
  ['ALTER TABLE part ADD COLUMN agencia TEXT'],  // agencia Shalom elegida (JSON) para enviar el premio
  ['ALTER TABLE part ADD COLUMN ref TEXT', 'CREATE INDEX IF NOT EXISTS ix_part_ref ON part(ref)'],  // quién lo invitó (id de otro participante)
  ['ALTER TABLE part ADD COLUMN fin INTEGER NOT NULL DEFAULT 0', "UPDATE part SET fin=1 WHERE est='P' AND rifa IN (SELECT id FROM rifas WHERE json_extract(cfg,'$.resultado') IS NOT NULL)"],
];
let SCHEMA_OK = false;
async function ensureSchema(env) {
  if (SCHEMA_OK) return;
  if (!env.DB) err('Falta el binding D1 llamado "DB" en el Worker', 500);
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  for (const [q, ...despues] of MIGRAR) {
    try { await env.DB.prepare(q).run(); } catch (e) { if (/duplicate column/i.test(e.message)) continue; throw e; }
    for (const d of despues) await env.DB.prepare(d).run();
  }
  SCHEMA_OK = true;
}

/* ---------------- Valores por defecto de un sorteo ---------------- */
const DEF = {
  titulo: 'Nuevo sorteo', desc: '', foto: '', premios: ['Premio principal'],
  modo: 'pago', estado: 'activa', cantidad: 100, base: 1,
  maxPer: 0, maxSel: 20, elegir: true, aprobar: false,
  cierre: 0, bloqueoH: 0, reservaMin: 30,
  precio: 5, promos: [], yape: '', plin: '', titular: '', qr: '', bancos: '', instr: '',
  compObl: false, opObl: true, wa: '', negocio: '', bases: '', tsKey: '',
  pedirDni: true, pedirAgencia: true,  // DNI obligatorio (con nombre de RENIEC) y preguntar cómo enviar el premio (opcional para el cliente)
  tiendaDir: '',                       // dirección de la tienda, para "Retiro en tienda"
  refRegalo: 1,                        // amigos confirmados por cada ticket de regalo al que invita (0 = sin regalo)
};

/* ---------------- Entrada ---------------- */
export default {
  async fetch(req, env) {
    const origin = env.ALLOWED_ORIGIN || '*';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    let res;
    try {
      await ensureSchema(env);
      res = await route(req, env);
    } catch (e) {
      res = J({ ok: false, error: e.message || 'Error interno' }, e.status || 500);
    }
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors(origin))) h.set(k, v);
    return new Response(res.body, { status: res.status, headers: h });
  },
  // Tarea diaria (cron en wrangler.toml): vacía lo que lleva más de 30 días en la papelera
  async scheduled(evt, env, ctx) {
    ctx.waitUntil(ensureSchema(env).then(async () => {
      await crearRespaldo(env);
      await limpiarPapelera(env);
      await vaciarRifasVencidas(env);
      // Borra registros de intentos de PIN viejos (más de 1 día sin actividad)
      await env.DB.prepare('DELETE FROM intentos WHERE hasta<? AND ult<?').bind(now(), now() - 864e5).run();
      await env.DB.prepare('DELETE FROM dniq WHERE t<?').bind(now() - 3 * 864e5).run();
    }));
  },
};

function cors(o) {
  return {
    'Access-Control-Allow-Origin': o,
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'content-type,x-pin',
    'Access-Control-Max-Age': '86400',
  };
}

async function route(req, env) {
  const u = new URL(req.url);
  const m = req.method;
  const seg = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (!seg.length) return J({ ok: true, app: 'sorteos', v: 1 });
  if (seg[0] === 'pub' && m === 'GET') return getImg(env, seg.slice(1).join('/'), true);
  if (seg[0] !== 'api') err('No encontrado', 404);
  const [, a, b, c] = seg;
  if (!a) return J({ ok: true, app: 'sorteos', v: 1 });
  if (a === 'admin') { await auth(req, env); return admin(req, env, seg.slice(2)); }
  if (a === 'r' && b && !c && m === 'GET') return pubRifa(env, b);
  if (a === 'r' && b && c === 'part' && m === 'GET') return pubPart(env, b);
  if (a === 'r' && b && c === 'vivo' && m === 'GET') return pubVivo(env, b);
  if (a === 'r' && b && c === 'entrar' && m === 'POST') return entrar(req, env, b);
  if (a === 'dni' && b && !c && m === 'GET') return consultaDni(req, env, b);
  if (a === 't' && b && !c && m === 'GET') return boleto(env, b);
  if (a === 't' && b && c === 'pago' && m === 'POST') return pagoTardio(req, env, b);
  if (a === 't' && b && c === 'envio' && m === 'POST') return guardarEnvio(req, env, b);
  if (a === 'l' && b && m === 'GET') return linkInfo(env, b);
  err('Ruta no encontrada', 404);
}

/* ---------------- Utilidades ---------------- */
const J = (o, st = 200, extra = {}) =>
  new Response(JSON.stringify(o), { status: st, headers: { 'content-type': 'application/json; charset=utf-8', ...extra } });
function err(msg, status = 400) { const e = new Error(msg); e.status = status; throw e; }
const now = () => Date.now();
const enc = s => new TextEncoder().encode(s);
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', typeof s === 'string' ? enc(s) : s));
const ABC = 'abcdefghjkmnpqrstuvwxyz23456789';
const rid = (n = 10) => [...crypto.getRandomValues(new Uint8Array(n))].map(x => ABC[x % ABC.length]).join('');
const randInt = n => crypto.getRandomValues(new Uint32Array(1))[0] % n;
const splitNums = s => String(s || '').split(',').filter(x => x !== '').map(Number).filter(Number.isInteger);
const baseOf = c => (c.base === 0 ? 0 : 1);
const fmtNum = (c, i) => String(i + baseOf(c)).padStart(String((c.cantidad || 1) - 1 + baseOf(c)).length, '0');
const ext = mime => ({ 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif' }[mime] || 'bin');
const cap = w => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : '');
function maskName(n) { const w = String(n || '').trim().split(/\s+/).filter(Boolean); return w.length ? cap(w[0]) + (w[1] ? ' ' + w[1][0].toUpperCase() + '.' : '') : '—'; }
// Nombre completo del ganador, que se publica tras el sorteo (solo nombre: nunca DNI ni celular)
function nombrePublico(n) { const w = String(n || '').trim().split(/\s+/).filter(Boolean); return w.length ? w.map(cap).join(' ') : '—'; }
function maskCel(c) { c = String(c || ''); return c.length >= 9 ? c[0] + '•• ••• ' + c.slice(-3) : '•••'; }
function stats(board) {
  const s = { total: board.length, libres: 0, reserv: 0, rev: 0, pag: 0 };
  for (const ch of board) { if (ch === '0') s.libres++; else if (ch === '1') s.reserv++; else if (ch === '2') s.rev++; else if (ch === '3') s.pag++; }
  return s;
}
function pickRandom(arr, k) {
  const a = arr.slice();
  for (let i = 0; i < k; i++) { const j = i + randInt(a.length - i); [a[i], a[j]] = [a[j], a[i]]; }
  return a.slice(0, k);
}
function precioTotal(c, k) {
  const pu = +c.precio || 0;
  const promos = (c.promos || []).filter(p => p.n > 1);
  const best = [0];
  for (let i = 1; i <= k; i++) {
    let v = best[i - 1] + pu;
    for (const p of promos) if (i >= p.n) v = Math.min(v, best[i - p.n] + p.p);
    best[i] = v;
  }
  return Math.round(best[k] * 100) / 100;
}
function b64(buf) {
  const u = new Uint8Array(buf); let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s) { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }

/* Caché en memoria (por instancia) */
const MEM = new Map();
const memGet = k => { const v = MEM.get(k); return v && v.t > now() ? v.d : null; };
const memSet = (k, d, ms) => { if (MEM.size > 200) MEM.clear(); MEM.set(k, { d, t: now() + ms }); };
const memDel = id => { MEM.delete('r:' + id); MEM.delete('p:' + id); MEM.delete('v:' + id); };

// Bloqueo del PIN: tras PIN_MAX fallos seguidos desde la misma IP, esa IP queda
// bloqueada PIN_BLOQUEO (aunque luego ponga el PIN correcto). Un acierto reinicia el contador.
async function auth(req, env) {
  if (!env.ADMIN_PIN) err('Configura la variable ADMIN_PIN en el Worker', 500);
  const ip = (await sha((req.headers.get('cf-connecting-ip') || 'x') + 'pin')).slice(0, 16), t = now();
  const row = await env.DB.prepare('SELECT n,ult,hasta FROM intentos WHERE ip=?').bind(ip).first();
  const espera = ms => { const m = Math.ceil(ms / 60e3); return `${m} minuto${m === 1 ? '' : 's'}`; };
  if (row && row.hasta > t) err(`🔒 Demasiados intentos. Espera ${espera(row.hasta - t)} y vuelve a intentar.`, 429);
  // Comparación por huella: tarda lo mismo acierte o no
  if (await sha(req.headers.get('x-pin') || '') === await sha(String(env.ADMIN_PIN))) {
    if (row) await env.DB.prepare('DELETE FROM intentos WHERE ip=?').bind(ip).run();
    return;
  }
  const n = (row && row.hasta === 0 && t - row.ult < 864e5 ? row.n : 0) + 1, bloq = n >= CFG.PIN_MAX;
  await env.DB.prepare('INSERT OR REPLACE INTO intentos (ip,n,ult,hasta) VALUES (?,?,?,?)').bind(ip, bloq ? 0 : n, t, bloq ? t + CFG.PIN_BLOQUEO : 0).run();
  if (bloq) err(`🔒 Demasiados intentos. Espera ${espera(CFG.PIN_BLOQUEO)} y vuelve a intentar.`, 429);
  const q = CFG.PIN_MAX - n;
  err(`PIN incorrecto. Te queda${q === 1 ? '' : 'n'} ${q} intento${q === 1 ? '' : 's'}.`, 401);
}

// Antispam: activo para todos los sorteos cuando el Worker tiene las dos claves
const tsActivo = env => !!(env.TURNSTILE_SECRET && env.TURNSTILE_SITEKEY);
async function turnstile(env, token, ip) {
  if (!tsActivo(env)) return;
  if (!token) err('Completa la verificación antispam');
  const fd = new FormData();
  fd.append('secret', env.TURNSTILE_SECRET); fd.append('response', token); if (ip) fd.append('remoteip', ip);
  let j = {};
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: fd });
    j = await r.json();
  } catch (e) { err('No se pudo comprobar el antispam. Intenta de nuevo en unos segundos.', 503); }
  if (!j.success) err('La verificación antispam falló, recarga la página');
}

/* ---------------- Imágenes (R2 o D1) ---------------- */
async function putImg(env, key, buf, mime) {
  if (env.IMG) await env.IMG.put(key, buf, { httpMetadata: { contentType: mime } });
  else await env.DB.prepare('INSERT OR REPLACE INTO imgs (k,mime,b64) VALUES (?,?,?)').bind(key, mime, b64(buf)).run();
  return key;
}
async function getImg(env, key, pub) {
  if (pub && !key.startsWith('p/')) err('No permitido', 403);
  const cc = pub ? 'public, max-age=604800, immutable' : 'private, max-age=3600';
  if (env.IMG) {
    const o = await env.IMG.get(key);
    if (o) return new Response(o.body, { headers: { 'content-type': o.httpMetadata?.contentType || 'image/webp', 'cache-control': cc } });
  }
  const row = await env.DB.prepare('SELECT mime,b64 FROM imgs WHERE k=?').bind(key).first();
  if (!row) err('Imagen no encontrada', 404);
  return new Response(unb64(row.b64), { headers: { 'content-type': row.mime, 'cache-control': cc } });
}
async function fileFrom(fd, name) {
  const f = fd.get(name);
  if (!f || typeof f === 'string' || !f.size) return null;
  if (f.size > CFG.MAX_IMG) err('La imagen es muy pesada (máx. 1.5 MB)');
  if (!/^image\/(webp|jpeg|png|gif)$/.test(f.type)) err('Formato de imagen no permitido');
  return { buf: await f.arrayBuffer(), mime: f.type };
}
async function delImgs(env, prefix) {
  await env.DB.prepare('DELETE FROM imgs WHERE k LIKE ?').bind(prefix + '%').run();
  if (!env.IMG) return;
  let cursor;
  do {
    const l = await env.IMG.list({ prefix, cursor });
    if (l.objects.length) await env.IMG.delete(l.objects.map(o => o.key));
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
}

/* ---------------- Carga y escritura del sorteo ---------------- */
async function loadRifa(env, id, noExp) {
  const row = await env.DB.prepare('SELECT id,cfg,board,priv,ver,act FROM rifas WHERE id=?').bind(id).first();
  if (!row) err('Sorteo no encontrado', 404);
  const r = { id: row.id, cfg: JSON.parse(row.cfg), board: row.board, priv: JSON.parse(row.priv || '{}'), ver: row.ver, act: row.act };
  if (r.cfg._eliminado) err('Sorteo no encontrado', 404);
  if (r.cfg.resultado && !r.cfg.resultado.pub) await publicarGanadores(env, r);
  if (r.cfg.resultado) await detallarGanadores(env, r);
  return noExp ? r : expire(env, r);
}

// Datos públicos del ganador que se calculan al leer (pueden cambiar si elige el envío después):
// cuántos tickets tenía en total y de dónde es (solo ciudad o distrito, nunca la dirección).
const MINUSCULAS = new Set(['de', 'del', 'la', 'las', 'los', 'el', 'y']);
const tituloLugar = s => String(s || '').trim().toLowerCase().split(/\s+/).filter(Boolean).map((w, i) => (i && MINUSCULAS.has(w) ? w : cap(w))).join(' ');
function lugarPublico(json) {
  const a = limpiarAgencia(json); if (!a) return '';
  const o = JSON.parse(a);
  const zona = [o.dep, o.prov].map(tituloLugar).filter(Boolean).filter((x, i, l) => l.indexOf(x) === i).join(', ');
  if (o.tipo === 'retiro') return 'Recoge en tienda';
  if (o.tipo === 'domicilio') return o.dist ? `${tituloLugar(o.dist)} · delivery` : '';
  if (o.tipo === 'encomienda') return o.ciudad ? `${tituloLugar(o.ciudad)} · encomienda` : '';
  const curso = tituloLugar(o.courier);
  return zona ? `${zona} · ${curso}` : o.ciudad ? `${tituloLugar(o.ciudad)} · ${curso}` : `Envío por ${curso}`;
}
async function detallarGanadores(env, r) {
  const R = r.cfg.resultado;
  const { results } = await env.DB.prepare("SELECT cel,nums,agencia FROM part WHERE rifa=? AND est='P'").bind(r.id).all();
  const porNumero = new Map(), ticketsPorCel = new Map();
  for (const p of results) {
    const nums = splitNums(p.nums);
    ticketsPorCel.set(p.cel, (ticketsPorCel.get(p.cel) || 0) + nums.length);
    for (const n of nums) porNumero.set(n, p);
  }
  const conAgencia = new Map();
  for (const p of results) if (p.agencia && !conAgencia.has(p.cel)) conAgencia.set(p.cel, p.agencia);
  r.cfg = { ...r.cfg, resultado: { ...R, picks: R.picks.map(pk => {
    const p = porNumero.get(pk.n);
    if (!p) return pk;
    const lugar = lugarPublico(p.agencia || conAgencia.get(p.cel));
    return { ...pk, tk: ticketsPorCel.get(p.cel) || 0, ...(lugar ? { lugar } : {}) };
  }) } };
}

// Sorteos hechos antes de publicar ganadores guardaban el nombre oculto: se completa una sola vez.
async function publicarGanadores(env, r) {
  const R = r.cfg.resultado;
  const { results } = await env.DB.prepare("SELECT nombre,nums FROM part WHERE rifa=? AND est='P'").bind(r.id).all();
  const dueno = new Map();
  for (const p of results) for (const n of splitNums(p.nums)) dueno.set(n, p.nombre);
  const resultado = { ...R, pub: 1, picks: R.picks.map(pk => ({ ...pk, nom: dueno.has(pk.n) ? nombrePublico(dueno.get(pk.n)) : pk.nom })) };
  const cfg = { ...r.cfg, resultado };
  const res = await env.DB.prepare('UPDATE rifas SET cfg=?, ver=ver+1 WHERE id=? AND ver=?').bind(JSON.stringify(cfg), r.id, r.ver).run();
  r.cfg = cfg;
  if (res.meta.changes) { r.ver++; memDel(r.id); }
}

// Libera reservas vencidas solo cuando hace falta (cfg._nx = próximo vencimiento)
async function expire(env, r) {
  const nx = r.cfg._nx;
  if (!nx || nx > now()) return r;
  const t = now();
  const { results } = await env.DB.prepare("SELECT nums FROM part WHERE rifa=? AND est='R' AND vence<=?").bind(r.id, t).all();
  const b = r.board.split('');
  for (const p of results) for (const n of splitNums(p.nums)) if (b[n] === '1') b[n] = '0';
  const mn = await env.DB.prepare("SELECT MIN(vence) m FROM part WHERE rifa=? AND est='R' AND vence>?").bind(r.id, t).first();
  const cfg = { ...r.cfg, _nx: mn && mn.m ? mn.m : 0 };
  const board = b.join('');
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE part SET est='X', nota='vencido', bor=?, prev='R' WHERE rifa=? AND est='R' AND vence<=? AND (SELECT ver FROM rifas WHERE id=?)=?").bind(t, r.id, t, r.id, r.ver),
    env.DB.prepare('UPDATE rifas SET board=?, cfg=?, ver=ver+1 WHERE id=? AND ver=?').bind(board, JSON.stringify(cfg), r.id, r.ver),
  ]);
  if (!res[1].meta.changes) return loadRifa(env, r.id, true);
  memDel(r.id);
  return { ...r, board, cfg, ver: r.ver + 1 };
}

// Guarda board/cfg solo si nadie escribió antes (control de versión).
// `pre` son sentencias condicionadas a la misma versión: todo o nada.
async function commit(env, r, pre = [], act = 0) {
  const up = env.DB.prepare('UPDATE rifas SET board=?, cfg=?, ver=ver+1, act=act+? WHERE id=? AND ver=?')
    .bind(r.board, JSON.stringify(r.cfg), act, r.id, r.ver);
  const res = await env.DB.batch([...pre, up]);
  const ok = res[res.length - 1].meta.changes > 0;
  if (ok) { r.ver++; memDel(r.id); }
  return ok;
}
const VER_OK = '(SELECT ver FROM rifas WHERE id=?)=?';

function checkAbierta(c) {
  if (c.estado !== 'activa') err('Este sorteo no está recibiendo participantes por ahora');
  if (c.cierre && now() > c.cierre - (c.bloqueoH || 0) * 3600e3) err('La inscripción ya cerró');
}

async function dupPago(env, id, op, ih, except = '') {
  if (!op && !ih) return;
  const conds = [], binds = [id, except];
  if (op) { conds.push('op=?'); binds.push(op); }
  if (ih) { conds.push('ih=?'); binds.push(ih); }
  const q = await env.DB.prepare(`SELECT op FROM part WHERE rifa=? AND est!='X' AND id!=? AND (${conds.join(' OR ')}) LIMIT 1`).bind(...binds).first();
  if (q) err(op && q.op === op ? 'Ese N° de operación ya fue registrado' : 'Ese comprobante ya fue usado en otro registro', 409);
}

/* ---------------- Público ---------------- */
// Personas distintas con pago subido o confirmado (no cuenta reservas sin pagar)
async function contarParticipantes(env, id) {
  const q = await env.DB.prepare("SELECT COUNT(DISTINCT cel) n FROM part WHERE rifa=? AND est IN ('V','P')").bind(id).first();
  return q?.n || 0;
}
async function pubRifa(env, id) {
  let d = memGet('r:' + id);
  if (!d) {
    const r = await loadRifa(env, id);
    d = { id, cfg: { ...r.cfg, tsKey: tsActivo(env) ? env.TURNSTILE_SITEKEY : '' }, board: r.board, participantes: await contarParticipantes(env, id), t: now() };
    memSet('r:' + id, d, CFG.CACHE_MS);
  }
  return J({ ok: true, ...d }, 200, { 'cache-control': 'public, max-age=8' });
}

// Estado mínimo para la ruleta en vivo. "t" es la hora del servidor para que todas las
// pantallas giren sincronizadas; va fuera de la caché para que siempre sea exacta.
async function pubVivo(env, id) {
  let d = memGet('v:' + id);
  if (!d) {
    const r = await loadRifa(env, id);
    const c = r.cfg;
    d = { id, cfg: { titulo: c.titulo, negocio: c.negocio, cantidad: c.cantidad, base: c.base, premios: c.premios, estado: c.estado, cierre: c.cierre, resultado: c.resultado || null }, board: r.board };
    memSet('v:' + id, d, CFG.VIVO_CACHE_MS);
  }
  return J({ ok: true, ...d, t: now() }, 200, { 'cache-control': 'no-store' });
}

async function pubPart(env, id) {
  let d = memGet('p:' + id);
  if (!d) {
    const r = await loadRifa(env, id);
    const { results } = await env.DB.prepare("SELECT nombre,cel,nums,est,creado FROM part WHERE rifa=? AND est IN ('R','V','P') ORDER BY creado").bind(id).all();
    const premiados = new Set((r.cfg.resultado?.picks || []).map(pk => pk.n));
    const gano = p => p.est === 'P' && splitNums(p.nums).some(n => premiados.has(n));
    d = { id, cfg: r.cfg, board: r.board, list: results.map(p => ({ n: gano(p) ? nombrePublico(p.nombre) : maskName(p.nombre), c: maskCel(p.cel), nums: p.nums, e: p.est, t: p.creado, ...(gano(p) ? { g: 1 } : {}) })), personas: await contarParticipantes(env, id), t: now() };
    memSet('p:' + id, d, CFG.CACHE_MS * 2);
  }
  return J({ ok: true, ...d }, 200, { 'cache-control': 'public, max-age=15' });
}

async function entrar(req, env, id) {
  const fd = await req.formData();
  const g = k => String(fd.get(k) || '').trim();
  let nombre = g('nombre').replace(/\s+/g, ' ').slice(0, 60);
  const cel = g('cel').replace(/\D/g, '').slice(-9);
  const carnetExtranjeria = g('tipoDoc') === 'CE';
  const dni = carnetExtranjeria ? 'CE ' + g('dni').replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 12) : g('dni').replace(/\D/g, '').slice(0, 12);
  const agencia = limpiarAgencia(g('agencia'));
  const op = g('op').replace(/\s/g, '').slice(0, 30);
  const ih = g('ih').replace(/[^a-f0-9]/gi, '').slice(0, 64);
  const code = g('link').slice(0, 20);
  const invitadoPor = g('ref').replace(/[^a-z0-9]/gi, '').slice(0, 12);
  const azar = Math.max(0, Math.min(500, parseInt(g('azar'), 10) || 0));
  const pedidos = [...new Set(splitNums(g('nums')))];
  const cantidadVista = parseInt(g('cantidad'), 10), totalVisto = parseFloat(g('total'));

  if (nombre.length < 3) err('Escribe tu nombre completo');
  if (!/^9\d{8}$/.test(cel)) err('Celular inválido: 9 dígitos y empieza con 9');
  if (g('acepto') !== '1') err('Debes aceptar las bases del sorteo');

  const ip = req.headers.get('cf-connecting-ip') || '';
  await turnstile(env, g('ts'), ip);
  const iph = ip ? (await sha(ip + 'sx')).slice(0, 16) : '';

  let r = await loadRifa(env, id);
  const c = r.cfg;
  checkAbierta(c);
  if (c.pedirDni && !(carnetExtranjeria ? /^CE [A-Z0-9]{9,12}$/.test(dni) : /^\d{8}$/.test(dni))) err(carnetExtranjeria ? 'Escribe tu carnet de extranjería (9 a 12 caracteres)' : 'Escribe tu DNI (8 dígitos)');
  // Si el DNI ya se consultó en RENIEC, se usa el nombre oficial (el navegador no decide de quién es un DNI)
  const ofi = /^\d{8}$/.test(dni) ? await dniCache(env, dni) : null;
  if (ofi) nombre = ofi.completo.slice(0, 60);
  const want = azar || pedidos.length;
  if (!want) err('Elige al menos un número');
  // Lo que el cliente vio en pantalla debe coincidir con lo que se registra: nadie paga por más tickets de los que recibe
  if (Number.isFinite(cantidadVista) && cantidadVista !== want) err('La cantidad de tickets cambió. Revisa tu pedido e intenta de nuevo.', 409);
  if (c.modo === 'pago' && Number.isFinite(totalVisto) && Math.abs(totalVisto - precioTotal(c, want)) > 0.009) err('El total cambió. Revisa tu pedido e intenta de nuevo.', 409);
  if (c.maxSel && want > c.maxSel) err(`Máximo ${c.maxSel} números por registro`);

  if (iph) {
    const q = await env.DB.prepare('SELECT COUNT(*) n FROM part WHERE rifa=? AND ip=? AND creado>?').bind(id, iph, now() - CFG.IP_WIN).first();
    if (q.n >= CFG.IP_MAX) err('Demasiados registros seguidos. Intenta en unos minutos.', 429);
  }
  if (c.maxPer) {
    const prev = await env.DB.prepare("SELECT nums FROM part WHERE rifa=? AND cel=? AND est IN ('R','V','P')").bind(id, cel).all();
    const ya = prev.results.reduce((a, p) => a + splitNums(p.nums).length, 0);
    if (ya + want > c.maxPer) err(ya ? `Ya tienes ${ya} número(s). El máximo por persona es ${c.maxPer}.` : `El máximo por persona es ${c.maxPer}`);
  }
  let link = null;
  if (code) {
    link = await env.DB.prepare('SELECT rifa,usado FROM links WHERE code=?').bind(code).first();
    if (!link || link.rifa !== id) err('Link personalizado inválido');
    if (link.usado) err('Este link personalizado ya fue usado');
  }

  const file = c.modo === 'pago' ? await fileFrom(fd, 'img') : null;
  if (c.modo === 'pago' && c.compObl && !file) err('Adjunta la foto de tu comprobante de pago');
  if (file && c.opObl !== false && !op) err('Escribe el N° de operación de tu pago');
  if (file) await dupPago(env, id, op, ih);

  const pid = rid(8), tok = rid(18), t = now();
  const referente = await referenteValido(env, id, invitadoPor, cel);
  const key = file ? await putImg(env, `c/${id}/${pid}.${ext(file.mime)}`, file.buf, file.mime) : null;
  const est = c.modo === 'gratis' ? (c.aprobar ? 'V' : 'P') : (file ? 'V' : 'R');
  const ch = { R: '1', V: '2', P: '3' }[est];

  for (let i = 0; i < CFG.RETRIES; i++) {
    const b = r.board.split('');
    let idx;
    if (azar) {
      const libres = [];
      for (let j = 0; j < b.length; j++) if (b[j] === '0') libres.push(j);
      if (libres.length < want) err(libres.length ? `Solo quedan ${libres.length} números disponibles` : 'Ya no quedan números disponibles', 409);
      idx = pickRandom(libres, want);
    } else {
      const tomados = pedidos.filter(n => !(n >= 0 && n < b.length) || b[n] !== '0');
      if (tomados.length) err(`Ya no disponible: ${tomados.map(n => fmtNum(r.cfg, n)).join(', ')}. Elige otro(s).`, 409);
      idx = pedidos.slice();
    }
    idx.sort((x, y) => x - y);
    idx.forEach(j => { b[j] = ch; });
    r.board = b.join('');
    const vence = est === 'R' ? t + (c.reservaMin || 30) * 60e3 : 0;
    if (vence) r.cfg = { ...r.cfg, _nx: r.cfg._nx ? Math.min(r.cfg._nx, vence) : vence };
    const monto = c.modo === 'pago' ? precioTotal(c, idx.length) : 0;
    const pre = [
      env.DB.prepare(`INSERT INTO part (id,rifa,tok,nombre,cel,dni,nums,monto,op,img,ih,est,creado,vence,ip,nota,agencia,ref) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${VER_OK}`)
        .bind(pid, id, tok, nombre, cel, dni, idx.join(','), monto, op || null, key, ih || null, est, t, vence, iph, code ? 'link:' + code : null, agencia, referente, id, r.ver),
    ];
    if (code) pre.push(env.DB.prepare(`UPDATE links SET usado=1 WHERE code=? AND usado=0 AND ${VER_OK}`).bind(code, id, r.ver));
    if (est === 'P' && referente) {
      const tablero = r.board.split('');
      const regalo = await regaloPorInvitar(env, r, { ref: referente }, tablero);
      if (regalo) { pre.push(regalo.sentencia); r.board = tablero.join(''); }
    }
    if (await commit(env, r, pre, 1)) return J({ ok: true, tok, id: pid, nums: idx, est, vence, monto, nombre });
    r = await loadRifa(env, id);
  }
  err('Mucha gente registrándose a la vez, intenta de nuevo', 503);
}

/* ---------------- DNI (RENIEC) y agencia Shalom ----------------
   El formulario pregunta GET /api/dni/12345678 y recibe el nombre oficial para no
   teclearlo. Cada consulta NUEVA cuesta y devuelve datos de una persona real, así que:
     · caché: un DNI ya consultado no vuelve a costar (y de ahí sale el nombre que se guarda)
     · freno por IP y tope diario: pasado el tope, el formulario sigue funcionando y
       el cliente escribe su nombre a mano. Degrada, no rompe.
   Las respuestas son siempre 200 con ok:false + motivo, para que el formulario no se trabe. */
const personaDe = (dni, x) => {
  const completo = [x.nombres, x.pat, x.mat].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  return { dni, nombres: x.nombres || '', apePaterno: x.pat || '', apeMaterno: x.mat || '', completo };
};
async function dniCache(env, dni) {
  const x = await env.DB.prepare('SELECT nombres,pat,mat FROM dni WHERE dni=? AND t>?').bind(dni, now() - CFG.DNI_CACHE_DIAS * 864e5).first();
  return x ? personaDe(dni, x) : null;
}
async function consultaDni(req, env, raw) {
  const dni = String(raw || '').replace(/\D/g, '');
  if (!/^\d{8}$/.test(dni)) return J({ ok: false, motivo: 'FORMATO' });
  const hit = await dniCache(env, dni);
  if (hit) return J({ ok: true, persona: hit });
  if (!env.RENIEC_API_KEY) return J({ ok: false, motivo: 'APAGADO' });
  const t = now();
  const ipk = 'ip:' + (await sha((req.headers.get('cf-connecting-ip') || 'x') + 'dni')).slice(0, 16);
  const dk = 'dia:' + new Date(t - 5 * 3600e3).toISOString().slice(0, 10);  // día en hora de Perú
  const [qi, qd] = await Promise.all([ipk, dk].map(k => env.DB.prepare('SELECT n,t FROM dniq WHERE k=?').bind(k).first()));
  const ventanaOk = qi && t - qi.t < CFG.DNI_IP_WIN;
  if (ventanaOk && qi.n >= CFG.DNI_IP_MAX) return J({ ok: false, motivo: 'ESPERA' });
  if (qd && qd.n >= CFG.DNI_DIA) return J({ ok: false, motivo: 'TOPE' });
  // Se cuenta ANTES de consultar: así un ataque en ráfaga no se cuela entre la consulta y la cuenta
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO dniq (k,n,t) VALUES (?,?,?)').bind(ipk, ventanaOk ? qi.n + 1 : 1, ventanaOk ? qi.t : t),
    env.DB.prepare('INSERT INTO dniq (k,n,t) VALUES (?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1').bind(dk, t),
  ]);
  let j;
  try {
    const r = await fetch(RENIEC_URL + dni, { headers: { 'x-api-key': env.RENIEC_API_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (r.status === 404) return J({ ok: false, motivo: 'NO_EXISTE' });
    if (!r.ok) return J({ ok: false, motivo: 'ERROR', status: r.status });
    j = await r.json();
  } catch (e) { return J({ ok: false, motivo: 'ERROR' }); }
  const d = j && j.success === true && j.data && typeof j.data === 'object' ? j.data : null;
  const txt = x => (typeof x === 'string' ? x.trim().toUpperCase().slice(0, 60) : '');
  if (!d || !txt(d.nombres)) return J({ ok: false, motivo: 'NO_EXISTE' });
  const x = { nombres: txt(d.nombres), pat: txt(d.apellidoPaterno), mat: txt(d.apellidoMaterno) };
  await env.DB.prepare('INSERT OR REPLACE INTO dni (dni,nombres,pat,mat,t) VALUES (?,?,?,?,?)').bind(dni, x.nombres, x.pat, x.mat, t).run();
  return J({ ok: true, persona: personaDe(dni, x) });
}
// Cómo recibir el premio (los mismos couriers del formulario de Total-Tools). Cada uno
// se prende o apaga por sorteo en el panel (cfg[k] === false = apagado).
const ENVIOS = [
  { k: 'env_shalom', n: 'SHALOM', t: 'agencia' }, { k: 'env_olva', n: 'OLVA COURIER', t: 'agencia' },
  { k: 'env_marvisur', n: 'MARVISUR', t: 'agencia' }, { k: 'env_delivery', n: 'DELIVERY', t: 'domicilio' },
  { k: 'env_otras', n: 'OTRAS AGENCIAS', t: 'encomienda' }, { k: 'env_retiro', n: 'RETIRO EN TIENDA', t: 'retiro' },
];
// Solo se guardan campos conocidos y cortos. Los registros viejos (solo Shalom) no traen courier.
function limpiarAgencia(s) {
  if (!s) return null;
  let a; try { a = typeof s === 'string' ? JSON.parse(s) : s; } catch { return null; }
  if (!a || typeof a !== 'object') return null;
  const t = (k, n) => String(a[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const e = ENVIOS.find(x => x.n === t('courier', 30)) || ENVIOS[0];
  const o = { courier: e.n, tipo: e.t, id: t('id', 12), nombre: t('nombre', 120), dir: t('dir', 250), ref: t('ref', 150),
    ciudad: t('ciudad', 60), dep: t('dep', 40), prov: t('prov', 40), dist: t('dist', 40) };
  for (const k of Object.keys(o)) if (!o[k]) delete o[k];
  return o.tipo === 'retiro' || o.nombre || o.dir || o.ciudad ? JSON.stringify(o) : null;
}
// El cliente elige (o cambia) cómo recibir el premio desde su boleto, cuando ya participa.
async function guardarEnvio(req, env, tok) {
  let b; try { b = await req.json(); } catch { err('Datos inválidos'); }
  const p = await env.DB.prepare('SELECT id,rifa,est FROM part WHERE tok=?').bind(tok).first();
  if (!p) err('Boleto no encontrado', 404);
  if (p.est === 'X') err('Este registro fue anulado');
  const r = await loadRifa(env, p.rifa, true);
  if (!r.cfg.pedirAgencia) err('Este sorteo no pide datos de envío');
  const e = ENVIOS.find(x => x.n === String(b?.courier || ''));
  if (!e || r.cfg[e.k] === false) err('Elige una de las opciones de envío disponibles');
  if (e.t === 'agencia' && !String(b.nombre || '').trim()) err('Elige o escribe la agencia');
  if (e.t === 'domicilio' && (!String(b.dir || '').trim() || !String(b.dist || '').trim())) err('Escribe tu dirección y distrito');
  if (e.t === 'encomienda' && !String(b.ciudad || '').trim()) err('Escribe la ciudad de destino');
  const v = limpiarAgencia(b);
  if (!v) err('Faltan datos del envío');
  await env.DB.prepare('UPDATE part SET agencia=? WHERE id=?').bind(v, p.id).run();
  return J({ ok: true, agencia: v });
}

// Regalo por invitar: cada `refRegalo` amigos con pago confirmado, quien invitó recibe un ticket
// gratis con un número al azar. Se calcula sobre lo ya regalado, así confirmar dos veces no duplica.
// Devuelve la sentencia a sumar al mismo commit (condicionada a la versión) o null.
const notaRegalo = idParticipante => 'regalo:' + idParticipante;
async function regaloPorInvitar(env, r, invitado, tablero) {
  const porTicket = r.cfg.refRegalo ?? 1;
  if (!invitado.ref || !porTicket) return null;
  const quien = await env.DB.prepare("SELECT id,nombre,cel,dni FROM part WHERE id=? AND rifa=? AND est!='X'").bind(invitado.ref, r.id).first();
  if (!quien) return null;
  const [confirmados, regalados] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) n FROM part WHERE ref=? AND rifa=? AND est='P' AND id!=?").bind(quien.id, r.id, invitado.id || '').first(),
    env.DB.prepare("SELECT COUNT(*) n FROM part WHERE nota=? AND rifa=? AND est!='X'").bind(notaRegalo(quien.id), r.id).first(),
  ]);
  if (Math.floor((confirmados.n + 1) / porTicket) <= regalados.n) return null;
  const libres = tablero.flatMap((c, j) => (c === '0' ? [j] : []));
  if (!libres.length) return null;
  const [numero] = pickRandom(libres, 1);
  tablero[numero] = '3';
  const sentencia = env.DB.prepare(`INSERT INTO part (id,rifa,tok,nombre,cel,dni,nums,monto,est,creado,vence,nota) SELECT ?,?,?,?,?,?,?,0,'P',?,0,? WHERE ${VER_OK}`)
    .bind(rid(8), r.id, rid(18), quien.nombre, quien.cel, quien.dni, String(numero), now(), notaRegalo(quien.id), r.id, r.ver);
  return { sentencia, numero, para: quien.nombre };
}

// Solo cuenta como invitación si el que invita participa en el mismo sorteo y no es la misma persona
async function referenteValido(env, rifa, invitadoPor, celular) {
  if (!invitadoPor) return null;
  const quien = await env.DB.prepare("SELECT id,cel FROM part WHERE id=? AND rifa=? AND est!='X'").bind(invitadoPor, rifa).first();
  return quien && quien.cel !== celular ? quien.id : null;
}

async function boleto(env, tok) {
  const p = await env.DB.prepare('SELECT id,rifa,nombre,cel,nums,monto,op,img,est,creado,vence,nota,agencia FROM part WHERE tok=?').bind(tok).first();
  if (!p) err('Boleto no encontrado', 404);
  const r = await loadRifa(env, p.rifa);
  if (p.est === 'R' && p.vence && p.vence <= now()) { p.est = 'X'; p.nota = 'vencido'; }
  const invitados = await env.DB.prepare("SELECT COUNT(*) n FROM part WHERE ref=? AND est IN ('V','P')").bind(p.id).first();
  const confirmados = await env.DB.prepare("SELECT COUNT(*) n FROM part WHERE ref=? AND est='P'").bind(p.id).first();
  const { results: regalos } = await env.DB.prepare("SELECT nums FROM part WHERE nota=? AND est!='X'").bind(notaRegalo(p.id)).all();
  return J({ ok: true, rifa: { id: r.id, cfg: r.cfg, participantes: await contarParticipantes(env, r.id) }, p: { ...p, cel: maskCel(p.cel), img: !!p.img }, invitados: invitados?.n || 0, invitadosConfirmados: confirmados?.n || 0, regalos: regalos.flatMap(x => splitNums(x.nums)).map(j => fmtNum(r.cfg, j)) });
}

async function pagoTardio(req, env, tok) {
  const fd = await req.formData();
  const g = k => String(fd.get(k) || '').trim();
  const op = g('op').replace(/\s/g, '').slice(0, 30);
  const ih = g('ih').replace(/[^a-f0-9]/gi, '').slice(0, 64);
  const file = await fileFrom(fd, 'img');
  if (!file) err('Adjunta la foto de tu comprobante');
  const p0 = await env.DB.prepare('SELECT id,rifa FROM part WHERE tok=?').bind(tok).first();
  if (!p0) err('Boleto no encontrado', 404);
  let r = await loadRifa(env, p0.rifa);
  if (r.cfg.modo !== 'pago') err('Este sorteo no requiere pago');
  if (r.cfg.opObl !== false && !op) err('Escribe el N° de operación de tu pago');
  await dupPago(env, p0.rifa, op, ih, p0.id);
  const key = await putImg(env, `c/${p0.rifa}/${p0.id}-${rid(4)}.${ext(file.mime)}`, file.buf, file.mime);

  for (let i = 0; i < CFG.RETRIES; i++) {
    const p = await env.DB.prepare('SELECT id,nums,est,nota FROM part WHERE id=?').bind(p0.id).first();
    if (p.est === 'P') err('Tu pago ya fue confirmado ✅');
    if (p.est === 'X' && p.nota !== 'vencido') err('Este registro fue anulado. Comunícate con el organizador.');
    const idx = splitNums(p.nums);
    const b = r.board.split('');
    if (p.est === 'X') {
      checkAbierta(r.cfg);
      const tom = idx.filter(j => b[j] !== '0');
      if (tom.length) err(`Tu reserva venció y estos números ya fueron tomados: ${tom.map(j => fmtNum(r.cfg, j)).join(', ')}`, 409);
    }
    idx.forEach(j => { b[j] = '2'; });
    r.board = b.join('');
    const pre = [env.DB.prepare(`UPDATE part SET est='V', op=?, img=?, ih=?, vence=0, nota=NULL, bor=NULL, prev=NULL WHERE id=? AND ${VER_OK}`).bind(op || null, key, ih || null, p.id, r.id, r.ver)];
    if (await commit(env, r, pre, 1)) return J({ ok: true, est: 'V' });
    r = await loadRifa(env, p0.rifa);
  }
  err('Intenta de nuevo en unos segundos', 503);
}

async function linkInfo(env, code) {
  const row = await env.DB.prepare('SELECT rifa,data,usado FROM links WHERE code=?').bind(code).first();
  if (!row) err('Link no encontrado', 404);
  return J({ ok: true, rifa: row.rifa, usado: !!row.usado, data: JSON.parse(row.data || '{}') });
}

/* ---------------- Sorteo verificable ----------------
   1) Al crear el sorteo se genera una semilla secreta y se publica su SHA-256 (compromiso).
   2) Al sortear: lista = índices pagados en orden → eh = SHA-256(lista.join(',')).
   3) Se toma aleatoriedad pública de drand (beacon) que nadie conoce de antemano.
   4) Ganador j = lista[ HMAC-SHA256(semilla, eh:beacon:j) mod tamaño ], sin repetir.
   Se publica la semilla: cualquiera puede repetir el cálculo en la página pública. */
async function drawPicks(seed, snap, beacon, k) {
  const paid = [];
  for (let i = 0; i < snap.length; i++) if (snap[i] === '1') paid.push(i);
  const eh = await sha(paid.join(','));
  const key = await crypto.subtle.importKey('raw', enc(seed), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const pool = paid.slice(), out = [];
  for (let j = 0; j < k && pool.length; j++) {
    const h = hex(await crypto.subtle.sign('HMAC', key, enc(`${eh}:${beacon}:${j}`)));
    const ix = Number(BigInt('0x' + h.slice(0, 13)) % BigInt(pool.length));
    out.push(pool.splice(ix, 1)[0]);
  }
  return { picks: out, eh, total: paid.length };
}
async function beacon() {
  try {
    const r = await fetch('https://drand.cloudflare.com/public/latest', { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    return { round: j.round || 0, r: j.randomness || '' };
  } catch { return { round: 0, r: '' }; }
}

/* ---------------- Admin ---------------- */
async function admin(req, env, s) {
  const m = req.method;
  const body = async () => { try { return await req.json(); } catch { return {}; } };
  if (s[0] === 'rifas' && !s[1] && m === 'GET') return listRifas(env);
  if (s[0] === 'rifas' && !s[1] && m === 'POST') return saveRifa(env, await body());
  if (s[0] === 'rifas' && s[1] && !s[2] && m === 'DELETE') return enviarRifaAPapelera(env, s[1], await body());
  if (s[0] === 'rifas' && s[1] && s[2] === 'restaurar' && m === 'POST') return restaurarRifa(env, s[1]);
  if (s[0] === 'r' && s[1] && s[2] === 'part' && m === 'GET') return adminDetalle(env, s[1]);
  if (s[0] === 'r' && s[1] && s[2] === 'part' && m === 'POST') return agregarParticipante(env, s[1], await body());
  if (s[0] === 'migrar' && m === 'POST') return migrarParticipantes(env, await body());
  if (s[0] === 'r' && s[1] && s[2] === 'sortear' && m === 'POST') return sortear(env, s[1], await body());
  if (s[0] === 'part' && s[1] && m === 'POST') return accion(env, s[1], await body());
  if (s[0] === 'upload' && m === 'POST') return upload(req, env);
  if (s[0] === 'img' && s[1] && m === 'GET') return getImg(env, s.slice(1).join('/'), false);
  if (s[0] === 'links' && m === 'POST') return crearLink(env, await body());
  if (s[0] === 'respaldos' && !s[1] && m === 'GET') return J({ ok: true, respaldos: await listarRespaldos(env) });
  if (s[0] === 'respaldos' && !s[1] && m === 'POST') return J({ ok: true, ...(await crearRespaldo(env)) });
  if (s[0] === 'respaldos' && s[1] && !s[2] && m === 'GET') return descargarRespaldo(env, s[1]);
  if (s[0] === 'respaldos' && s[1] && s[2] === 'sorteos' && m === 'GET') return sorteosDelRespaldo(env, s[1]);
  if (s[0] === 'respaldos' && s[1] && s[2] === 'restaurar' && m === 'POST') return restaurarSorteoDesdeRespaldo(env, s[1], await body());
  err('Ruta admin no encontrada', 404);
}

async function listRifas(env) {
  const { results } = await env.DB.prepare('SELECT id,cfg,board,act FROM rifas ORDER BY creado DESC').all();
  return J({ ok: true, rifas: results.map(x => { const c = JSON.parse(x.cfg); return { id: x.id, titulo: c.titulo, estado: c.estado, modo: c.modo, act: x.act, st: stats(x.board), eliminado: c._eliminado || 0 }; }) });
}

function sanitize(c) {
  const o = {};
  const str = (k, n = 300) => { if (k in c) o[k] = String(c[k] ?? '').slice(0, n); };
  const num = (k, min, max, int = true) => { if (k in c) { let v = +c[k]; if (!isFinite(v)) v = min; v = Math.max(min, Math.min(max, v)); o[k] = int ? Math.round(v) : Math.round(v * 100) / 100; } };
  const bool = k => { if (k in c) o[k] = !!c[k]; };
  str('titulo', 120); str('desc', 1500); str('foto', 200); str('qr', 200); str('yape', 20); str('plin', 20);
  str('titular', 80); str('bancos', 1000); str('instr', 1000); str('wa', 20); str('negocio', 60); str('bases', 8000); str('tsKey', 100);
  if ('premios' in c) o.premios = (Array.isArray(c.premios) ? c.premios : []).map(x => String(x).trim().slice(0, 120)).filter(Boolean).slice(0, 20);
  if ('modo' in c) o.modo = c.modo === 'gratis' ? 'gratis' : 'pago';
  if ('estado' in c) o.estado = ['activa', 'pausada', 'cerrada', 'sorteada'].includes(c.estado) ? c.estado : 'activa';
  num('cantidad', 1, CFG.MAX_NUM); num('base', 0, 1); num('maxPer', 0, CFG.MAX_NUM); num('maxSel', 1, 500);
  num('bloqueoH', 0, 720); num('reservaMin', 5, 10080); num('precio', 0, 1e6, false); num('cierre', 0, 4e12);
  bool('elegir'); bool('aprobar'); bool('compObl'); bool('opObl'); bool('pedirDni'); bool('pedirAgencia');
  for (const e of ENVIOS) bool(e.k);
  str('tiendaDir', 200); str('premioReferido', 200); str('causa', 300); num('refRegalo', 0, 50);
  if ('promos' in c) o.promos = (Array.isArray(c.promos) ? c.promos : []).map(p => ({ n: Math.round(+p.n || 0), p: Math.max(0, Math.round((+p.p || 0) * 100) / 100) })).filter(p => p.n > 1).slice(0, 10);
  return o;
}

async function saveRifa(env, { id, cfg = {} }) {
  const clean = sanitize(cfg || {});
  if (!id) {
    const nid = rid(7);
    const seed = hex(crypto.getRandomValues(new Uint8Array(32)));
    const c = { ...DEF, ...clean, seedHash: await sha(seed), creado: now() };
    await env.DB.prepare('INSERT INTO rifas (id,cfg,board,priv,ver,act,creado) VALUES (?,?,?,?,0,0,?)')
      .bind(nid, JSON.stringify(c), '0'.repeat(c.cantidad), JSON.stringify({ seed }), now()).run();
    return J({ ok: true, id: nid });
  }
  for (let i = 0; i < CFG.RETRIES; i++) {
    const r = await loadRifa(env, id, true);
    const c = { ...r.cfg, ...clean };
    if (c.cantidad !== r.board.length) {
      if (r.cfg.resultado) err('No puedes cambiar la cantidad después del sorteo');
      if (c.cantidad > r.board.length) r.board += '0'.repeat(c.cantidad - r.board.length);
      else {
        if (/[^0]/.test(r.board.slice(c.cantidad))) err('No puedes reducir: hay números ocupados al final del talonario');
        r.board = r.board.slice(0, c.cantidad);
      }
    }
    r.cfg = c;
    if (await commit(env, r)) return J({ ok: true, id });
  }
  err('Intenta de nuevo', 503);
}

// Eliminar un sorteo lo manda a la papelera de sorteos (con todos sus participantes) por
// PAPELERA_DIAS días: deja de verse en público y en el panel, y se puede restaurar.
// Pide el PIN otra vez para que no se elimine por un toque accidental.
async function enviarRifaAPapelera(env, id, { pin } = {}) {
  if (await sha(String(pin || '')) !== await sha(String(env.ADMIN_PIN))) err('Clave incorrecta', 403);
  const r = await env.DB.prepare(`UPDATE rifas SET cfg=json_set(cfg,'$._eliminado',?), ver=ver+1 WHERE id=? AND json_extract(cfg,'$._eliminado') IS NULL`).bind(now(), id).run();
  if (!r.meta.changes) err('Sorteo no encontrado', 404);
  memDel(id);
  return J({ ok: true });
}
async function restaurarRifa(env, id) {
  const r = await env.DB.prepare(`UPDATE rifas SET cfg=json_remove(cfg,'$._eliminado'), ver=ver+1 WHERE id=? AND json_extract(cfg,'$._eliminado') IS NOT NULL`).bind(id).run();
  if (!r.meta.changes) err('Ese sorteo no está en la papelera', 404);
  memDel(id);
  return J({ ok: true });
}
async function vaciarRifasVencidas(env) {
  const limite = now() - CFG.PAPELERA_DIAS * 864e5;
  const { results } = await env.DB.prepare(`SELECT id FROM rifas WHERE json_extract(cfg,'$._eliminado') < ?`).bind(limite).all();
  for (const { id } of results) await borrarRifaDefinitivo(env, id);
}
async function borrarRifaDefinitivo(env, id) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM rifas WHERE id=?').bind(id),
    env.DB.prepare('DELETE FROM part WHERE rifa=?').bind(id),
    env.DB.prepare('DELETE FROM links WHERE rifa=?').bind(id),
  ]);
  await delImgs(env, `c/${id}/`);
  memDel(id);
}

/* ---------------- Participantes agregados o movidos desde el panel ---------------- */
function documentoDesde(tipo, valor) {
  if (!valor) return '';
  if (tipo === 'CE') {
    const ce = 'CE ' + String(valor).replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 12);
    if (!/^CE [A-Z0-9]{9,12}$/.test(ce)) err('Carnet de extranjería inválido (9 a 12 caracteres)');
    return ce;
  }
  const dni = String(valor).replace(/\D/g, '');
  if (!/^\d{8}$/.test(dni)) err('DNI inválido (8 dígitos)');
  return dni;
}
function indicesDesdeTexto(cfg, texto) {
  return [...new Set(String(texto || '').split(/[^\d]+/).filter(Boolean).map(n => parseInt(n, 10) - baseOf(cfg)))];
}

// Venta registrada por el organizador (WhatsApp, tienda, etc.): sin antispam ni límites del formulario
async function agregarParticipante(env, id, datos) {
  let nombre = String(datos.nombre || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  const cel = String(datos.cel || '').replace(/\D/g, '').slice(-9);
  const dni = documentoDesde(datos.tipoDoc, datos.dni);
  const est = datos.estado === 'V' ? 'V' : 'P';
  const op = String(datos.op || '').replace(/\s/g, '').slice(0, 30) || null;
  const nota = String(datos.nota || '').trim().slice(0, 200) || null;
  if (nombre.length < 3) err('Escribe el nombre completo');
  if (!/^9\d{8}$/.test(cel)) err('Celular inválido: 9 dígitos y empieza con 9');
  const oficial = /^\d{8}$/.test(dni) ? await dniCache(env, dni) : null;
  if (oficial) nombre = oficial.completo.slice(0, 60);

  for (let intento = 0; intento < CFG.RETRIES; intento++) {
    const r = await loadRifa(env, id);
    if (r.cfg.resultado) err('Este sorteo ya se realizó');
    const tablero = r.board.split('');
    const pedidos = indicesDesdeTexto(r.cfg, datos.numeros);
    let indices;
    if (pedidos.length) {
      const fuera = pedidos.filter(j => !(j >= 0 && j < tablero.length));
      if (fuera.length) err(`Estos números no existen en el sorteo: ${fuera.map(j => j + baseOf(r.cfg)).join(', ')}`);
      const tomados = pedidos.filter(j => tablero[j] !== '0');
      if (tomados.length) err(`Ya están tomados: ${tomados.map(j => fmtNum(r.cfg, j)).join(', ')}`, 409);
      indices = pedidos;
    } else {
      const cantidad = Math.max(1, Math.min(500, parseInt(datos.cantidad, 10) || 1));
      const libres = tablero.flatMap((c, j) => (c === '0' ? [j] : []));
      if (libres.length < cantidad) err(libres.length ? `Solo quedan ${libres.length} números libres` : 'Ya no quedan números libres', 409);
      indices = pickRandom(libres, cantidad);
    }
    indices.sort((a, b) => a - b);
    indices.forEach(j => { tablero[j] = est === 'P' ? '3' : '2'; });
    r.board = tablero.join('');
    const pid = rid(8), tok = rid(18), monto = r.cfg.modo === 'pago' ? precioTotal(r.cfg, indices.length) : 0;
    const insertar = env.DB.prepare(`INSERT INTO part (id,rifa,tok,nombre,cel,dni,nums,monto,op,est,creado,vence,nota) SELECT ?,?,?,?,?,?,?,?,?,?,?,0,? WHERE ${VER_OK}`)
      .bind(pid, id, tok, nombre, cel, dni, indices.join(','), monto, op, est, now(), nota, id, r.ver);
    if (await commit(env, r, [insertar], 1)) return J({ ok: true, id: pid, tok, nombre, nums: indices, monto });
  }
  err('Intenta de nuevo', 503);
}

async function copiarImagen(env, origen, destino) {
  if (env.IMG) {
    const objeto = await env.IMG.get(origen);
    if (objeto) await env.IMG.put(destino, await objeto.arrayBuffer(), { httpMetadata: objeto.httpMetadata });
  }
  await env.DB.prepare('INSERT OR REPLACE INTO imgs (k,mime,b64) SELECT ?,mime,b64 FROM imgs WHERE k=?').bind(destino, origen).run();
}
async function borrarImagen(env, clave) {
  if (env.IMG) await env.IMG.delete(clave);
  await env.DB.prepare('DELETE FROM imgs WHERE k=?').bind(clave).run();
}

// Mueve participantes (con pago subido o confirmado) a otro sorteo. Sus números se liberan en el
// origen y en el destino reciben los mismos (si están libres) o nuevos al azar. Todo o nada.
async function migrarParticipantes(env, { origen, destino, ids = [], numeros = 'mismos' }) {
  if (!origen || !destino || origen === destino) err('Elige un sorteo de destino distinto');
  const seleccion = [...new Set(ids.map(String))].slice(0, 1000);
  if (!seleccion.length) err('No hay participantes para migrar');

  for (let intento = 0; intento < CFG.RETRIES; intento++) {
    const [o, d] = await Promise.all([loadRifa(env, origen), loadRifa(env, destino)]);
    if (d.cfg.resultado) err('El sorteo de destino ya se realizó');
    const marcadores = seleccion.map(() => '?').join(',');
    const { results: participantes } = await env.DB.prepare(`SELECT id,nums,est,img FROM part WHERE rifa=? AND est IN ('V','P') AND id IN (${marcadores})`).bind(origen, ...seleccion).all();
    if (!participantes.length) err('Solo se pueden migrar participantes con pago subido o confirmado');

    const tableroOrigen = o.board.split(''), tableroDestino = d.board.split('');
    participantes.forEach(p => splitNums(p.nums).forEach(j => { tableroOrigen[j] = '0'; }));
    const asignados = participantes.map(p => {
      const anteriores = splitNums(p.nums), marca = p.est === 'P' ? '3' : '2', nuevos = [];
      if (numeros === 'mismos') {
        for (const j of anteriores) {
          const mismo = j + baseOf(o.cfg) - baseOf(d.cfg);
          if (mismo >= 0 && mismo < tableroDestino.length && tableroDestino[mismo] === '0') { tableroDestino[mismo] = marca; nuevos.push(mismo); }
        }
      }
      const faltan = anteriores.length - nuevos.length;
      if (faltan) {
        const libres = tableroDestino.flatMap((c, j) => (c === '0' ? [j] : []));
        if (libres.length < faltan) err(`El sorteo de destino no tiene suficientes números libres (faltan ${faltan - libres.length})`, 409);
        for (const j of pickRandom(libres, faltan)) { tableroDestino[j] = marca; nuevos.push(j); }
      }
      nuevos.sort((a, b) => a - b);
      const imagen = p.img && p.img.startsWith(`c/${origen}/`) ? `c/${destino}/` + p.img.slice(`c/${origen}/`.length) : p.img;
      return { ...p, nuevos, imagen };
    });

    for (const a of asignados) if (a.img && a.imagen !== a.img) await copiarImagen(env, a.img, a.imagen);
    const ambosSinCambios = '(SELECT ver FROM rifas WHERE id=?)=? AND (SELECT ver FROM rifas WHERE id=?)=?';
    const sentencias = [
      ...asignados.map(a => env.DB.prepare(`UPDATE part SET rifa=?, nums=?, img=?, fin=0 WHERE id=? AND rifa=? AND ${ambosSinCambios}`)
        .bind(destino, a.nuevos.join(','), a.imagen, a.id, origen, origen, o.ver, destino, d.ver)),
      env.DB.prepare(`UPDATE rifas SET board=?, ver=ver+1 WHERE id=? AND ver=? AND (SELECT ver FROM rifas WHERE id=?)=?`)
        .bind(tableroOrigen.join(''), origen, o.ver, destino, d.ver),
      env.DB.prepare(`UPDATE rifas SET board=?, ver=ver+1, act=act+? WHERE id=? AND ver=? AND (SELECT ver FROM rifas WHERE id=?)=?`)
        .bind(tableroDestino.join(''), asignados.length, destino, d.ver, origen, o.ver + 1),
    ];
    const resultado = await env.DB.batch(sentencias);
    if (!resultado[resultado.length - 1].meta.changes) continue;
    memDel(origen); memDel(destino);
    for (const a of asignados) if (a.img && a.imagen !== a.img) await borrarImagen(env, a.img);
    return J({ ok: true, migrados: asignados.length, detalle: asignados.map(a => ({ id: a.id, antes: splitNums(a.nums).map(j => fmtNum(o.cfg, j)), ahora: a.nuevos.map(j => fmtNum(d.cfg, j)) })) });
  }
  err('Hubo cambios mientras migrabas. Intenta de nuevo.', 503);
}

/* ---------------- Respaldos diarios en R2 ----------------
   La tarea diaria guarda una copia de sorteos, participantes y links en R2 (respaldos/AAAA-MM-DD.json)
   y conserva los últimos RESPALDOS_DIAS. Un sorteo que ya no existe se puede restaurar desde una copia
   sin tocar el resto de la base. Las fotos ya viven en R2 y no se copian. */
const RESPALDOS_PREFIJO = 'respaldos/', RESPALDOS_DIAS = 30, TABLAS_RESPALDADAS = ['rifas', 'part', 'links'];
const claveDeRespaldo = nombre => {
  if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(nombre)) err('Respaldo no encontrado', 404);
  return RESPALDOS_PREFIJO + nombre;
};
function necesitaR2(env) { if (!env.IMG) err('Los respaldos necesitan el bucket R2 conectado', 500); }

async function crearRespaldo(env) {
  necesitaR2(env);
  const tablas = {};
  for (const t of TABLAS_RESPALDADAS) tablas[t] = (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results;
  const nombre = new Date(now() - 5 * 3600e3).toISOString().slice(0, 10) + '.json';
  const contenido = JSON.stringify({ version: 1, creado: now(), tablas });
  await env.IMG.put(RESPALDOS_PREFIJO + nombre, contenido, { httpMetadata: { contentType: 'application/json' } });
  const lista = await listarRespaldos(env);
  await Promise.all(lista.slice(RESPALDOS_DIAS).map(r => env.IMG.delete(RESPALDOS_PREFIJO + r.nombre)));
  return { nombre, bytes: contenido.length, sorteos: tablas.rifas.length, participantes: tablas.part.length };
}
async function listarRespaldos(env) {
  necesitaR2(env);
  const objetos = [];
  let cursor;
  do {
    const pagina = await env.IMG.list({ prefix: RESPALDOS_PREFIJO, cursor });
    objetos.push(...pagina.objects);
    cursor = pagina.truncated ? pagina.cursor : undefined;
  } while (cursor);
  return objetos.map(o => ({ nombre: o.key.slice(RESPALDOS_PREFIJO.length), bytes: o.size, creado: o.uploaded })).sort((a, b) => b.nombre.localeCompare(a.nombre));
}
async function leerRespaldo(env, nombre) {
  necesitaR2(env);
  const objeto = await env.IMG.get(claveDeRespaldo(nombre));
  if (!objeto) err('Respaldo no encontrado', 404);
  return objeto.json();
}
async function descargarRespaldo(env, nombre) {
  necesitaR2(env);
  const objeto = await env.IMG.get(claveDeRespaldo(nombre));
  if (!objeto) err('Respaldo no encontrado', 404);
  return new Response(objeto.body, { headers: { 'content-type': 'application/json', 'content-disposition': `attachment; filename="sorteos-${nombre}"` } });
}
async function sorteosDelRespaldo(env, nombre) {
  const { tablas } = await leerRespaldo(env, nombre);
  const existentes = new Set((await env.DB.prepare('SELECT id FROM rifas').all()).results.map(r => r.id));
  return J({ ok: true, sorteos: tablas.rifas.map(r => {
    const cfg = JSON.parse(r.cfg);
    return { id: r.id, titulo: cfg.titulo, eliminado: !!cfg._eliminado, participantes: tablas.part.filter(p => p.rifa === r.id && p.est !== 'X').length, existe: existentes.has(r.id) };
  }) });
}
function insertarFila(env, tabla, fila, modo = 'INSERT') {
  const columnas = Object.keys(fila).filter(c => /^[a-z_]+$/.test(c));
  return env.DB.prepare(`${modo} INTO ${tabla} (${columnas.join(',')}) VALUES (${columnas.map(() => '?').join(',')})`).bind(...columnas.map(c => fila[c]));
}
async function restaurarSorteoDesdeRespaldo(env, nombre, { rifa }) {
  const { tablas } = await leerRespaldo(env, nombre);
  const sorteo = tablas.rifas.find(r => r.id === rifa);
  if (!sorteo) err('Ese sorteo no está en el respaldo', 404);
  if (await env.DB.prepare('SELECT 1 FROM rifas WHERE id=?').bind(rifa).first()) err('Ese sorteo todavía existe. Si está en la papelera de sorteos, recupéralo desde ahí.', 409);
  const sentencias = [
    insertarFila(env, 'rifas', sorteo),
    ...tablas.part.filter(p => p.rifa === rifa).map(p => insertarFila(env, 'part', p, 'INSERT OR IGNORE')),
    ...tablas.links.filter(l => l.rifa === rifa).map(l => insertarFila(env, 'links', l, 'INSERT OR IGNORE')),
  ];
  const resultados = [];
  for (let i = 0; i < sentencias.length; i += 50) resultados.push(...await env.DB.batch(sentencias.slice(i, i + 50)));
  memDel(rifa);
  const omitidos = resultados.slice(1).filter(r => !r.meta.changes).length;
  return J({ ok: true, restaurados: resultados.length - 1 - omitidos, omitidos });
}

async function adminDetalle(env, id) {
  const r = await loadRifa(env, id);
  await limpiarPapelera(env, id);
  const { results } = await env.DB.prepare('SELECT id,tok,nombre,cel,dni,nums,monto,op,img,est,creado,vence,nota,bor,prev,fin,agencia,ref FROM part WHERE rifa=? ORDER BY creado DESC').bind(id).all();
  return J({ ok: true, rifa: { id: r.id, cfg: r.cfg, board: r.board, act: r.act }, parts: results });
}

// Papelera = registros anulados (est 'X'). Se pueden recuperar; a los 30 días
// se borran para siempre junto con sus comprobantes. Sin `id` limpia todos los sorteos.
async function limpiarPapelera(env, id) {
  const t = now(), lim = t - CFG.PAPELERA_DIAS * 864e5;
  const w = id ? 'rifa=? AND ' : '', b = id ? [id] : [];
  const { results } = await env.DB.prepare(`SELECT id,rifa FROM part WHERE ${w}est='X' AND bor<?`).bind(...b, lim).all();
  const q = [env.DB.prepare(`UPDATE part SET bor=? WHERE ${w}est='X' AND bor IS NULL`).bind(t, ...b)];
  if (results.length) q.push(env.DB.prepare(`DELETE FROM part WHERE ${w}est='X' AND bor<?`).bind(...b, lim));
  await env.DB.batch(q);
  for (const p of results) { await delImgs(env, `c/${p.rifa}/${p.id}.`); await delImgs(env, `c/${p.rifa}/${p.id}-`); }
  return results.length;
}

async function accion(env, pid, { acc, nota, nombre, cel, dni, op }) {
  if (acc === 'nota') {
    await env.DB.prepare('UPDATE part SET nota=? WHERE id=?').bind(String(nota || '').slice(0, 200), pid).run();
    return J({ ok: true });
  }
  if (acc === 'editar') {
    const p = await env.DB.prepare('SELECT rifa FROM part WHERE id=?').bind(pid).first();
    if (!p) err('Participante no encontrado', 404);
    const nom = String(nombre || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const c = String(cel || '').replace(/\D/g, '').slice(-9);
    if (nom.length < 3) err('Escribe el nombre completo');
    if (!/^9\d{8}$/.test(c)) err('Celular inválido: 9 dígitos y empieza con 9');
    await env.DB.prepare('UPDATE part SET nombre=?, cel=?, dni=?, op=?, nota=? WHERE id=?')
      .bind(nom, c, String(dni || '').replace(/\D/g, '').slice(0, 12), String(op || '').replace(/\s/g, '').slice(0, 30) || null, String(nota || '').slice(0, 200) || null, pid).run();
    memDel(p.rifa);
    return J({ ok: true });
  }
  // culminar = pagado + ya participó (fin=1). aprobar = pagado sin culminar.
  const MAP = { aprobar: ['P', '3'], culminar: ['P', '3'], revision: ['V', '2'], rechazar: ['X', '0'], liberar: ['X', '0'] };
  if (!MAP[acc]) err('Acción inválida');
  const [est, ch] = MAP[acc], fin = acc === 'culminar' ? 1 : 0;
  for (let i = 0; i < CFG.RETRIES; i++) {
    const p = await env.DB.prepare('SELECT id,rifa,nums,est,nota,fin,ref FROM part WHERE id=?').bind(pid).first();
    if (!p) err('Participante no encontrado', 404);
    if (p.est === est && (est !== 'P' || (p.fin || 0) === fin)) return J({ ok: true, est, fin });
    if (est === 'X' && p.est === 'P' && p.fin) err('Ya participó del sorteo (CULMINADO): no se puede mandar a la papelera');
    if (p.est === 'P' && est === 'P') {  // CONFIRMADO ↔ CULMINADO: los números no cambian
      await env.DB.prepare('UPDATE part SET fin=? WHERE id=?').bind(fin, pid).run();
      memDel(p.rifa);
      return J({ ok: true, est, fin });
    }
    const r = await loadRifa(env, p.rifa);
    const idx = splitNums(p.nums);
    const b = r.board.split('');
    if (p.est === 'X') {
      const tom = idx.filter(j => b[j] !== '0');
      if (tom.length) err(`Estos números ya son de otra persona: ${tom.map(j => fmtNum(r.cfg, j)).join(', ')}`, 409);
    }
    idx.forEach(j => { b[j] = ch; });
    r.board = b.join('');
    const nn = est === 'X' ? (acc === 'rechazar' ? 'rechazado' : 'liberado') : (p.nota === 'vencido' || p.nota === 'rechazado' || p.nota === 'liberado' ? null : p.nota);
    const bor = est === 'X' ? now() : null, prev = est === 'X' ? p.est : null;
    const pre = [env.DB.prepare(`UPDATE part SET est=?, nota=?, vence=0, bor=?, prev=?, fin=? WHERE id=? AND ${VER_OK}`).bind(est, nn, bor, prev, est === 'P' ? fin : 0, pid, r.id, r.ver)];
    const regalo = est === 'P' ? await regaloPorInvitar(env, r, p, b) : null;
    if (regalo) { pre.push(regalo.sentencia); r.board = b.join(''); }
    if (await commit(env, r, pre)) return J({ ok: true, est, fin, regalo: regalo && { para: regalo.para, numero: fmtNum(r.cfg, regalo.numero) } });
  }
  err('Intenta de nuevo', 503);
}

async function sortear(env, id, { g = 1, s = 0, force = false }) {
  g = Math.max(1, Math.min(50, parseInt(g, 10) || 1));
  s = Math.max(0, Math.min(20, parseInt(s, 10) || 0));
  for (let i = 0; i < CFG.RETRIES; i++) {
    const r = await loadRifa(env, id);
    const prev = r.cfg.resultado;
    if (prev && !force) err('Este sorteo ya se realizó', 409);
    const snap = r.board.replace(/[^3]/g, '0').replace(/3/g, '1');
    const nPag = (snap.match(/1/g) || []).length;
    if (nPag < g) err(`Se necesitan al menos ${g} número(s) pagado(s). Hay ${nPag}.`);
    const bea = await beacon();
    const { picks, eh, total } = await drawPicks(r.priv.seed, snap, bea.r, Math.min(g + s, nPag));
    const { results } = await env.DB.prepare("SELECT id,nombre,cel,nums FROM part WHERE rifa=? AND est='P'").bind(id).all();
    const owner = new Map();
    for (const p of results) for (const n of splitNums(p.nums)) owner.set(n, p);
    const res = {
      t: now(), inicio: now() + CFG.GIRO_ESPERA_MS, seed: r.priv.seed, eh, round: bea.round, beacon: bea.r, snap, g, s, total,
      pub: 1, picks: picks.map(n => ({ n, nom: nombrePublico(owner.get(n)?.nombre) })),
      resets: prev ? (prev.resets || 0) + 1 : 0,
    };
    r.cfg = { ...r.cfg, resultado: res, estado: 'sorteada' };
    // Todos los confirmados pasan a CULMINADO (ya participaron)
    const pre = [env.DB.prepare(`UPDATE part SET fin=1 WHERE rifa=? AND est='P' AND ${VER_OK}`).bind(id, r.id, r.ver)];
    if (await commit(env, r, pre)) {
      const full = picks.map(n => { const p = owner.get(n) || {}; return { n, nombre: p.nombre || '', cel: p.cel || '', pid: p.id || '' }; });
      return J({ ok: true, resultado: res, full });
    }
  }
  err('Intenta de nuevo', 503);
}

async function upload(req, env) {
  const mime = (req.headers.get('content-type') || '').split(';')[0].trim();
  if (!/^image\/(webp|jpeg|png|gif)$/.test(mime)) err('Formato de imagen no permitido');
  const buf = await req.arrayBuffer();
  if (buf.byteLength > 3e6) err('Imagen muy pesada (máx. 3 MB)');
  const key = await putImg(env, `p/${rid(14)}.${ext(mime)}`, buf, mime);
  return J({ ok: true, key });
}

async function crearLink(env, { rifa, nombre = '', cel = '', nums = '', nota = '' }) {
  await loadRifa(env, rifa, true);
  const code = rid(10);
  const data = {
    nombre: String(nombre).slice(0, 60),
    cel: String(cel).replace(/\D/g, '').slice(-9),
    nums: String(nums).replace(/[^\d,\s]/g, '').slice(0, 300),
    nota: String(nota).slice(0, 200),
  };
  await env.DB.prepare('INSERT INTO links (code,rifa,data,usado,creado) VALUES (?,?,?,0,?)').bind(code, rifa, JSON.stringify(data), now()).run();
  return J({ ok: true, code });
}
