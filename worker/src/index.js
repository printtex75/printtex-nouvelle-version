// Printtex — liaison Shopify des marques (version de test).
// La marque enregistre l'adresse de sa boutique et un jeton d'accès en lecture (commandes, produits).
// L'outil Printtex demande ensuite au service les produits et les nouvelles commandes de la boutique.
// Le jeton reste ici (stockage KV) : il n'est jamais renvoyé au navigateur ni enregistré dans Firestore.
// Contrôle d'accès : l'appelant envoie son jeton Firebase ; on lit la fiche de la marque dans Firestore
// avec ce jeton, donc seuls la marque propriétaire et l'admin Printtex passent (règles Firestore).

const API_VERSION = '2025-01';

function cors(env, req){
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s=>s.trim());
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] || '',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Printtex-Key',
    'Vary': 'Origin'
  };
}
function json(env, req, data, status){
  return new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type':'application/json; charset=utf-8', ...cors(env, req) } });
}

async function checkBrandAccess(env, req, brandId){
  if(!/^[A-Za-z0-9_-]{3,80}$/.test(brandId || '')) return 'Marque invalide';
  const auth = req.headers.get('Authorization') || '';
  if(!auth.startsWith('Bearer ')) return 'Connexion requise';
  const url = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT}/databases/(default)/documents/${env.BRANDS_COLLECTION}/${brandId}`;
  const r = await fetch(url, { headers: { Authorization: auth } });
  if(r.status === 200){
    const f = ((await r.json()) || {}).fields || {};
    return f.disabled && f.disabled.booleanValue ? 'Accès suspendu' : null;
  }
  if(r.status === 404) return 'Marque introuvable';
  return 'Accès refusé à cette marque';
}

// Admin Printtex : seul l'admin peut lire adminNotes (règles Firestore). 200 = document lu, 404 = absent mais lecture autorisée.
async function checkAdmin(env, req){
  const auth = req.headers.get('Authorization') || '';
  if(!auth.startsWith('Bearer ')) return false;
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT}/databases/(default)/documents/${env.ADMIN_COLLECTION}/toOrder`, { headers: { Authorization: auth } });
  return r.status === 200 || r.status === 404;
}
// Email de la marque, lu dans sa fiche Firestore (jamais fourni par le navigateur).
async function brandEmail(env, req, brandId){
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT}/databases/(default)/documents/${env.BRANDS_COLLECTION}/${brandId}`, { headers: { Authorization: req.headers.get('Authorization') } });
  if(!r.ok) return { error:'Marque introuvable' };
  const f = (await r.json()).fields || {};
  const owner = f.ownerEmail && f.ownerEmail.stringValue;
  // Seulement l'adresse du compte de la marque (le champ « contact » est modifiable par la marque).
  const email = /^[^\s<>@]+@[^\s<>@]+\.[a-z]{2,}$/i.test(owner || '') ? owner : '';
  const name = (f.name && f.name.stringValue) || '';
  return email ? { email, name } : { error:'Aucun email pour cette marque' };
}

// Produits publics d'une boutique : Shopify (/products.json) ou Big Cartel (api.bigcartel.com/<boutique>/products.json).
async function storeProducts(raw){
  const host = String(raw).trim().toLowerCase().replace(/^https?:\/\//,'').replace(/\/.*$/,'');
  if(!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return { error:'Adresse de boutique invalide (ex. maboutique.com)' };
  // Réponse plafonnée à 5 Mo (boutique inconnue ou trop grosse : ignorée).
  const get = async u => { try{ const r = await fetch(u, { headers:{ 'Accept':'application/json', 'User-Agent':'Printtex/1.0' } }); if(!r.ok) return null; const t = await r.text(); return t.length > 5000000 ? null : JSON.parse(t); }catch(e){ return null; } };
  const sp = await get(`https://${host}/products.json?limit=250`);
  if(sp && Array.isArray(sp.products)) return { platform:'shopify', storeUrl: host, products: sp.products.map(p=>({ id:String(p.id), title:p.title, image: ((p.images||[])[0]||{}).src || '' })) };
  const sub = host.endsWith('.bigcartel.com') ? host.split('.')[0] : host.split('.')[0];
  const bc = await get(`https://api.bigcartel.com/${sub}/products.json`);
  if(Array.isArray(bc)) return { platform:'bigcartel', storeUrl: host, products: bc.map(p=>({ id:String(p.id), title:p.name, image: ((p.images||[])[0]||{}).secure_url || ((p.images||[])[0]||{}).url || '' })) };
  return { error:'Boutique introuvable : vérifiez l\'adresse (Shopify ou Big Cartel).' };
}

const ID_RE = /^[A-Za-z0-9_-]{3,80}$/;
// Numéro de suivi (lettres, chiffres, tirets) ou lien https.
const TRACK_RE = /^([A-Za-z0-9 ._-]{4,60}|https:\/\/[^\s"'<>]{8,300})$/;
function sameKey(a, b){ if(a.length !== b.length) return false; let x = 0; for(let i=0;i<a.length;i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }

// Met une commande de boutique en file pour l'outil (doublons écartés par numéro). Renvoie 1 si ajoutée.
async function queueStoreOrder(env, o){
  if(!o || !ID_RE.test(o.brandId || '') || !o.ref || !Array.isArray(o.lines) || !o.lines.length) return 0;
  const key = 'storeorders:' + o.brandId;
  const pending = JSON.parse(await env.SHOPS.get(key) || '[]');
  const ref = String(o.ref).slice(0,60);
  if(pending.some(p=>p.ref === ref)) return 0;
  pending.push({ ref, date: String(o.date || '').slice(0,30), source: String(o.source || '').slice(0,100),
    lines: o.lines.slice(0,50).map(l=>({ title: String(l.title||'').slice(0,200), variant: String(l.variant||'').slice(0,120), quantity: Math.max(0, Math.min(10000, Number(l.quantity)||0)), options: String(l.options||'').slice(0,300) })) });
  await env.SHOPS.put(key, JSON.stringify(pending.slice(-300)));
  return 1;
}
// Code de l'adresse de réception d'une marque : HMAC(ROUTINE_KEY, brandId), 32 caractères.
async function hookCode(env, brandId){
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.ROUTINE_KEY), { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode('hook:' + brandId)));
  return [...sig].map(b=> b.toString(16).padStart(2,'0')).join('').slice(0,32);
}

async function shopify(conf, path){
  const r = await fetch(`https://${conf.shop}/admin/api/${API_VERSION}/${path}`, { headers: { 'X-Shopify-Access-Token': conf.token, 'Accept':'application/json' } });
  if(!r.ok) throw new Error(r.status === 401 || r.status === 403 ? 'Jeton Shopify refusé (vérifiez les autorisations read_orders et read_products)' : 'Shopify a répondu ' + r.status);
  return r.json();
}

// Boutique de démonstration : permet de tester tout le parcours sans vraie boutique ni vraies commandes.
const DEMO_PRODUCTS = [
  { id:'9001', title:'T-shirt Tigre (impression dos ou devant)', image:'https://cdn.shopify.com/s/files/1/0833/8459/8874/files/am018_black_ft.jpg' },
  { id:'9002', title:'Hoodie Logo cœur', image:'https://cdn.shopify.com/s/files/1/0833/8459/8874/files/jh501_airforceblue_ft.jpg' },
  { id:'9003', title:'Mug (fabriqué ailleurs)', image:'' }
];
function demoOrders(){
  const d = n => new Date(Date.now() - n*3600*1000).toISOString();
  return [
    { id:'5001', name:'#1041', created_at:d(30), lines:[
      { id:'7001', product_id:'9001', title:'T-shirt Tigre', variant_title:'Noir / M', quantity:2, properties:[{ name:'Emplacement', value:'Dos' }] },
      { id:'7002', product_id:'9003', title:'Mug', variant_title:'', quantity:1, properties:[] } ]},
    { id:'5002', name:'#1042', created_at:d(20), lines:[
      { id:'7003', product_id:'9001', title:'T-shirt Tigre', variant_title:'Noir / L', quantity:1, properties:[{ name:'Emplacement', value:'Devant' }] },
      { id:'7004', product_id:'9002', title:'Hoodie Logo cœur', variant_title:'Marine / XL', quantity:1, properties:[] } ]},
    { id:'5003', name:'#1043', created_at:d(2), lines:[
      { id:'7005', product_id:'9002', title:'Hoodie Logo cœur', variant_title:'Marine / M', quantity:3, properties:[] } ]}
  ];
}

// Récapitulatif quotidien : un mail par marque avec les lignes passées « prêtes » dans la journée.
async function sendDigests(env){
  if(!env.BREVO_API_KEY) return;
  const list = await env.SHOPS.list({ prefix: 'digest:' });
  for(const k of list.keys){
    const d = JSON.parse(await env.SHOPS.get(k.name) || 'null');
    if(!d || !d.email || !d.items || !d.items.length){ await env.SHOPS.delete(k.name); continue; }
    const text = [`Bonjour ${d.name || ''},`, '', 'Ces commandes sont prêtes chez Printtex :', ...d.items.map(i=> '- ' + i), '',
      'Vous pouvez suivre l\'avancement dans votre espace Printtex.', '', 'Printtex', '(Message envoyé automatiquement : vous pouvez y répondre.)'].join('\n');
    const r = await fetch('https://api.brevo.com/v3/smtp/email', { method:'POST',
      headers:{ 'api-key': env.BREVO_API_KEY, 'Content-Type':'application/json', 'Accept':'application/json' },
      body: JSON.stringify({ sender:{ name: env.MAIL_FROM_NAME || 'Printtex', email: env.MAIL_FROM }, to:[{ email: d.email }],
        replyTo:{ email: env.MAIL_REPLY_TO || env.MAIL_FROM }, subject: `Vos commandes prêtes (${d.items.length})`, textContent: text }) });
    if(r.ok) await env.SHOPS.delete(k.name);
  }
}

export default {
  async scheduled(event, env, ctx){ ctx.waitUntil(sendDigests(env)); },
  async fetch(req, env){
    if(req.method === 'OPTIONS') return new Response(null, { headers: cors(env, req) });
    const url = new URL(req.url);
    try{
      if(url.pathname === '/connect' && req.method === 'POST'){
        const body = await req.json();
        const denied = await checkBrandAccess(env, req, body.brandId);
        if(denied) return json(env, req, { error: denied }, 403);
        const shop = String(body.shop || '').trim().toLowerCase().replace(/^https?:\/\//,'').replace(/\/.*$/,'');
        if(shop === 'demo'){
          await env.SHOPS.put('brand:' + body.brandId, JSON.stringify({ shop:'demo', connectedAt: new Date().toISOString() }));
          return json(env, req, { ok:true, shop:'demo', shopName:'Boutique de démonstration' });
        }
        if(!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) return json(env, req, { error:'Adresse attendue : votre-boutique.myshopify.com' }, 400);
        const token = String(body.token || '').trim();
        if(!/^shpat_[A-Za-z0-9]{20,}$/.test(token)) return json(env, req, { error:'Le jeton commence par shpat_ (Shopify → Développer des applications)' }, 400);
        const info = await shopify({ shop, token }, 'shop.json');
        await env.SHOPS.put('brand:' + body.brandId, JSON.stringify({ shop, token, connectedAt: new Date().toISOString() }));
        return json(env, req, { ok:true, shop, shopName: info.shop && info.shop.name });
      }
      const routineOk = () => env.ROUTINE_KEY && sameKey(req.headers.get('X-Printtex-Key') || '', env.ROUTINE_KEY);
      // Sauvegarde complète avant le lancement : déposée par l'admin, récupérée par la tâche locale puis effacée.
      if(url.pathname === '/backup' && req.method === 'POST'){
        if(!(await checkAdmin(env, req))) return json(env, req, { error:'Réservé à Printtex' }, 403);
        const text = await req.text();
        if(text.length > 24000000) return json(env, req, { error:'Sauvegarde trop grosse' }, 413);
        await env.SHOPS.put('backup:latest', text, { expirationTtl: 86400 });
        return json(env, req, { ok:true, size: text.length });
      }
      if(url.pathname === '/routine/backup' && req.method === 'GET'){
        if(!routineOk()) return json(env, req, { error:'Clé invalide' }, 403);
        const text = await env.SHOPS.get('backup:latest');
        if(url.searchParams.get('delete') === '1'){ await env.SHOPS.delete('backup:latest'); return json(env, req, { ok:true }); }
        return new Response(text || '{}', { headers: { 'Content-Type':'application/json; charset=utf-8' } });
      }
      // Boutiques en ligne reliées sans application : produits lus publiquement (Shopify, Big Cartel),
      // commandes reçues en copie par mail (printtex75+commandes@gmail.com) et lues par la tâche quotidienne.
      if(url.pathname === '/store/products' && req.method === 'GET'){
        const bid = url.searchParams.get('brandId');
        const denied = await checkBrandAccess(env, req, bid);
        if(denied) return json(env, req, { error: denied }, 403);
        const found = await storeProducts(url.searchParams.get('url') || '');
        if(found.error) return json(env, req, found, 400);
        return json(env, req, found);
      }
      if(url.pathname === '/stores' && req.method === 'POST'){
        const body = await req.json();
        const denied = await checkBrandAccess(env, req, body.brandId);
        if(denied) return json(env, req, { error: denied }, 403);
        if(body.remove){ await env.SHOPS.delete('store:' + body.brandId); return json(env, req, { ok:true }); }
        const entry = { brandId: body.brandId, marque: String(body.marque || '').slice(0,80), storeUrl: String(body.storeUrl || '').slice(0,200),
          platform: String(body.platform || '').slice(0,20), produits: (Array.isArray(body.produits) ? body.produits : []).slice(0,300).map(p=>({ titre: String(p.titre||'').slice(0,200), printtexId: String(p.printtexId||'').slice(0,80), printtexNom: String(p.printtexNom||'').slice(0,200) })), updatedAt: new Date().toISOString() };
        await env.SHOPS.put('store:' + body.brandId, JSON.stringify(entry));
        return json(env, req, { ok:true });
      }
      if(url.pathname === '/routine/stores' && req.method === 'GET'){
        if(!routineOk()) return json(env, req, { error:'Clé invalide' }, 403);
        const list = await env.SHOPS.list({ prefix:'store:' });
        const stores = [];
        for(const k of list.keys){ const v = JSON.parse(await env.SHOPS.get(k.name) || 'null'); if(v) stores.push(v); }
        return json(env, req, { stores, lastRun: await env.SHOPS.get('routine:lastStoreRun') || '' });
      }
      if(url.pathname === '/routine/orders' && req.method === 'POST'){
        if(!routineOk()) return json(env, req, { error:'Clé invalide' }, 403);
        const body = await req.json();
        let added = 0;
        for(const o of (Array.isArray(body.orders) ? body.orders : []).slice(0, 200)) added += await queueStoreOrder(env, o);
        if(body.lastRun) await env.SHOPS.put('routine:lastStoreRun', String(body.lastRun));
        return json(env, req, { ok:true, added });
      }
      // Réception directe (sans Gmail) : la boutique Shopify de la marque envoie chaque commande créée
      // (Paramètres → Notifications → Webhooks, « Création de commande », JSON) à /hook/shopify/<brandId>/<code>.
      // shortcut: code dérivé de ROUTINE_KEY au lieu de la signature Shopify ; vérifier X-Shopify-Hmac-Sha256 si une boutique partage sa clé.
      const hook = url.pathname.match(/^\/hook\/shopify\/([A-Za-z0-9_-]{3,80})\/([a-f0-9]{32})$/);
      if(hook && req.method === 'POST'){
        if(!env.ROUTINE_KEY || !sameKey(hook[2], await hookCode(env, hook[1]))) return json(env, req, { error:'Adresse invalide' }, 403);
        const store = JSON.parse(await env.SHOPS.get('store:' + hook[1]) || 'null');
        const o = await req.json();
        const wanted = new Set(((store && store.produits) || []).map(p=> String(p.titre).trim().toLowerCase()));
        const lines = (Array.isArray(o.line_items) ? o.line_items : []).filter(l=> wanted.has(String(l.title||'').trim().toLowerCase())).map(l=>({
          title: l.title, variant: l.variant_title || '', quantity: l.quantity,
          options: [l.sku ? 'SKU : ' + l.sku : '', ...(Array.isArray(l.properties) ? l.properties : []).filter(p=> p && p.name && !String(p.name).startsWith('_') && p.value !== '').map(p=> p.name + ' : ' + p.value)].filter(Boolean).join(' · ') }));
        await env.SHOPS.put('hook:last:' + hook[1], JSON.stringify({ at: new Date().toISOString(), ref: o.name || '', kept: lines.length, total: (o.line_items||[]).length }));
        // Toujours 200 : Shopify désactive un webhook qui échoue à répétition.
        if(!o.name || !lines.length) return json(env, req, { ok:true, added:0 });
        return json(env, req, { ok:true, added: await queueStoreOrder(env, { brandId: hook[1], ref: o.name, date: o.created_at, source: 'Shopify (réception directe)', lines }) });
      }
      if(url.pathname === '/storeorders' && req.method === 'GET'){
        const bid = url.searchParams.get('brandId');
        const denied = await checkBrandAccess(env, req, bid);
        if(denied) return json(env, req, { error: denied }, 403);
        return json(env, req, { orders: JSON.parse(await env.SHOPS.get('storeorders:' + bid) || '[]') });
      }
      if(url.pathname === '/storeorders/ack' && req.method === 'POST'){
        const body = await req.json();
        const denied = await checkBrandAccess(env, req, body.brandId);
        if(denied) return json(env, req, { error: denied }, 403);
        const refs = new Set(Array.isArray(body.refs) ? body.refs : []);
        const key = 'storeorders:' + body.brandId;
        const pending = JSON.parse(await env.SHOPS.get(key) || '[]').filter(p=> !refs.has(p.ref));
        await env.SHOPS.put(key, JSON.stringify(pending));
        return json(env, req, { ok:true, left: pending.length });
      }
      // Ruptures et réassort : l'outil publie les lignes en rupture ; la tâche quotidienne (Claude, Gmail) renvoie
      // les dates de commande et numéros de suivi trouvés dans les mails fournisseurs ; l'outil les applique.
      if(url.pathname === '/ruptures' && req.method === 'POST'){
        if(!(await checkAdmin(env, req))) return json(env, req, { error:'Réservé à Printtex' }, 403);
        const body = await req.json();
        const list = Array.isArray(body.ruptures) ? body.ruptures.slice(0, 500) : [];
        await env.SHOPS.put('ruptures', JSON.stringify({ updatedAt: new Date().toISOString(), ruptures: list }));
        return json(env, req, { ok:true, count: list.length });
      }
      if(url.pathname === '/routine/ruptures' && req.method === 'GET'){
        if(!routineOk()) return json(env, req, { error:'Clé invalide' }, 403);
        const r = JSON.parse(await env.SHOPS.get('ruptures') || '{"ruptures":[]}');
        r.lastRun = await env.SHOPS.get('routine:lastRun') || '';
        return json(env, req, r);
      }
      if(url.pathname === '/routine/updates' && req.method === 'POST'){
        if(!routineOk()) return json(env, req, { error:'Clé invalide' }, 403);
        const body = await req.json();
        const pending = JSON.parse(await env.SHOPS.get('updates') || '[]');
        const keys = ['restockOrderedAt', 'restockEta', 'restockTracking'];
        let added = 0;
        for(const u of (Array.isArray(body.updates) ? body.updates : []).slice(0, 200)){
          if(!u || !ID_RE.test(u.brandId || '') || !ID_RE.test(u.taskId || '') || !keys.some(k=>u[k])) continue;
          if(u.restockTracking && !TRACK_RE.test(String(u.restockTracking))) delete u.restockTracking;
          ['restockOrderedAt','restockEta'].forEach(k=>{ if(u[k] && !/^\d{4}-\d{2}-\d{2}/.test(String(u[k]))) delete u[k]; });
          if(!keys.some(k=>u[k])) continue;
          const clean = { id: 'u' + Date.now() + Math.random().toString(36).slice(2,6), brandId: String(u.brandId), taskId: String(u.taskId),
            supplier: String(u.supplier || '').slice(0,60), ref: String(u.ref || '').slice(0,80), note: String(u.note || '').slice(0,300), at: new Date().toISOString() };
          keys.forEach(k=>{ if(u[k]) clean[k] = String(u[k]).slice(0,120); });
          if(pending.some(p=> p.taskId === clean.taskId && keys.every(k=> (p[k]||'') === (clean[k]||'')))) continue;
          pending.push(clean); added++;
        }
        await env.SHOPS.put('updates', JSON.stringify(pending.slice(-500)));
        if(body.lastRun) await env.SHOPS.put('routine:lastRun', String(body.lastRun));
        return json(env, req, { ok:true, added });
      }
      if(url.pathname === '/updates' && req.method === 'GET'){
        if(!(await checkAdmin(env, req))) return json(env, req, { error:'Réservé à Printtex' }, 403);
        return json(env, req, { updates: JSON.parse(await env.SHOPS.get('updates') || '[]') });
      }
      if(url.pathname === '/updates/ack' && req.method === 'POST'){
        if(!(await checkAdmin(env, req))) return json(env, req, { error:'Réservé à Printtex' }, 403);
        const body = await req.json();
        const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
        const pending = JSON.parse(await env.SHOPS.get('updates') || '[]').filter(p=> !ids.has(p.id));
        await env.SHOPS.put('updates', JSON.stringify(pending));
        return json(env, req, { ok:true, left: pending.length });
      }
      // Mails aux marques (rupture, commande du textile, suivi, réception, commande prête), envoyés par Brevo.
      if(url.pathname === '/mail/status' && req.method === 'GET'){
        if(!(await checkAdmin(env, req))) return json(env, req, { error:'Réservé à Printtex' }, 403);
        return json(env, req, { configured: !!env.BREVO_API_KEY, from: env.MAIL_FROM || '' });
      }
      if(url.pathname === '/digest' && req.method === 'POST'){
        if(!(await checkAdmin(env, req))) return json(env, req, { error:'Réservé à Printtex' }, 403);
        const body = await req.json();
        const line = String(body.line || '').slice(0, 300);
        if(!line) return json(env, req, { error:'Ligne vide' }, 400);
        const to = await brandEmail(env, req, body.brandId);
        if(to.error) return json(env, req, { error: to.error }, 400);
        const key = 'digest:' + body.brandId;
        const cur = JSON.parse(await env.SHOPS.get(key) || 'null') || { email: to.email, name: to.name, items: [] };
        cur.email = to.email; cur.name = to.name;
        cur.items.push(line);
        await env.SHOPS.put(key, JSON.stringify(cur));
        return json(env, req, { ok:true, waiting: cur.items.length });
      }
      if(url.pathname === '/mail' && req.method === 'POST'){
        if(!(await checkAdmin(env, req))) return json(env, req, { error:'Réservé à Printtex' }, 403);
        if(!env.BREVO_API_KEY) return json(env, req, { error:'Brevo n\'est pas encore configuré' }, 503);
        const body = await req.json();
        const subject = String(body.subject || '').slice(0, 200);
        const text = String(body.text || '').slice(0, 5000);
        if(!subject || !text) return json(env, req, { error:'Mail vide' }, 400);
        const to = await brandEmail(env, req, body.brandId);
        if(to.error) return json(env, req, { error: to.error }, 400);
        const r = await fetch('https://api.brevo.com/v3/smtp/email', {
          method:'POST',
          headers:{ 'api-key': env.BREVO_API_KEY, 'Content-Type':'application/json', 'Accept':'application/json' },
          body: JSON.stringify({
            sender:{ name: env.MAIL_FROM_NAME || 'Printtex', email: env.MAIL_FROM },
            to:[{ email: to.email, name: to.name || undefined }],
            replyTo:{ email: env.MAIL_REPLY_TO || env.MAIL_FROM },
            subject, textContent: text
          })
        });
        const data = await r.json().catch(()=>({}));
        if(!r.ok) return json(env, req, { error: 'Brevo : ' + (data.message || r.status) }, 502);
        return json(env, req, { ok:true, to: to.email, messageId: data.messageId || '' });
      }
      const brandId = url.searchParams.get('brandId');
      if(url.pathname === '/disconnect' && req.method === 'POST'){
        const denied = await checkBrandAccess(env, req, brandId);
        if(denied) return json(env, req, { error: denied }, 403);
        await env.SHOPS.delete('brand:' + brandId);
        return json(env, req, { ok:true });
      }
      if(req.method === 'GET' && ['/status','/products','/orders'].includes(url.pathname)){
        const denied = await checkBrandAccess(env, req, brandId);
        if(denied) return json(env, req, { error: denied }, 403);
        const raw = await env.SHOPS.get('brand:' + brandId);
        if(!raw) return json(env, req, { connected:false });
        const conf = JSON.parse(raw);
        if(url.pathname === '/status') return json(env, req, { connected:true, shop: conf.shop, connectedAt: conf.connectedAt });
        if(url.pathname === '/products'){
          if(conf.shop === 'demo') return json(env, req, { products: DEMO_PRODUCTS });
          const data = await shopify(conf, 'products.json?limit=250&fields=id,title,image,status');
          return json(env, req, { products: (data.products||[]).filter(p=>p.status !== 'archived').map(p=>({ id:String(p.id), title:p.title, image: p.image ? p.image.src : '' })) });
        }
        // Commandes : seulement les infos utiles à la fabrication (aucune adresse ni coordonnée client).
        const since = url.searchParams.get('since') || conf.connectedAt;
        if(conf.shop === 'demo') return json(env, req, { orders: demoOrders() });
        const data = await shopify(conf, `orders.json?status=any&limit=250&created_at_min=${encodeURIComponent(since)}&fields=id,name,created_at,cancelled_at,line_items`);
        const orders = (data.orders||[]).map(o=> o.cancelled_at ? { id:String(o.id), name:o.name, cancelled:true, lines:[] } : ({
          id:String(o.id), name:o.name, created_at:o.created_at,
          lines:(o.line_items||[]).map(l=>({ id:String(l.id), product_id: l.product_id ? String(l.product_id) : '', title:l.title, variant_title:l.variant_title || '', quantity:l.quantity, properties:(l.properties||[]).filter(p=>p && p.name && !String(p.name).startsWith('_')).map(p=>({ name:p.name, value:String(p.value) })) }))
        }));
        return json(env, req, { orders });
      }
      return json(env, req, { error:'Introuvable' }, 404);
    }catch(e){
      return json(env, req, { error: e && e.message ? e.message : 'Erreur' }, 500);
    }
  }
};
