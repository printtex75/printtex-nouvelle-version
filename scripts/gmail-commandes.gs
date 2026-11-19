// Printtex — lecture des mails de commande des boutiques, dans le compte Gmail de Printtex (Google Apps Script).
// Tourne chez Google toutes les 15 minutes, ordinateur éteint compris. Rien à changer chez les marques :
// elles envoient déjà la copie de leurs commandes Shopify à printtex75+commandes@gmail.com.
// Chaque mail lu reçoit le libellé « printtex-lu ». Seuls les produits cochés par l'atelier sont gardés.
// Installation : coller ce fichier dans script.google.com, mettre la clé dans Paramètres du projet →
// Propriétés du script (nom PRINTTEX_KEY), puis exécuter « installer » une fois et autoriser.

var SERVICE = 'https://printtex-shopify.printtex75.workers.dev';
var RECHERCHE = 'deliveredto:printtex75+commandes@gmail.com -label:printtex-lu newer_than:10d';

function installer(){
  ScriptApp.getProjectTriggers().forEach(function(t){ ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('lireCommandes').timeBased().everyMinutes(15).create();
  lireCommandes();
}

function appel(chemin, corps){
  var cle = PropertiesService.getScriptProperties().getProperty('PRINTTEX_KEY');
  if(!cle) throw new Error('Clé PRINTTEX_KEY absente des propriétés du script');
  var r = UrlFetchApp.fetch(SERVICE + chemin, { method: corps ? 'post' : 'get', contentType: 'application/json',
    headers: { 'X-Printtex-Key': cle }, payload: corps ? JSON.stringify(corps) : undefined, muteHttpExceptions: true });
  if(r.getResponseCode() !== 200) throw new Error('Service Printtex : ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200));
  return JSON.parse(r.getContentText());
}

function lireCommandes(){
  var stores = appel('/routine/stores').stores || [];
  var lu = GmailApp.getUserLabelByName('printtex-lu') || GmailApp.createLabel('printtex-lu');
  var fils = GmailApp.search(RECHERCHE, 0, 50), commandes = [], traites = [];
  fils.forEach(function(fil){
    fil.getMessages().forEach(function(m){
      var o = commandeDuMail(m.getSubject(), m.getPlainBody(), m.getFrom(), stores);
      if(o) { o.date = m.getDate().toISOString(); commandes.push(o); }
    });
    traites.push(fil);
  });
  appel('/routine/orders', { orders: commandes, lastRun: new Date().toISOString() });
  traites.forEach(function(fil){ fil.addLabel(lu); });
  console.log(commandes.length + ' commande(s) envoyée(s), ' + traites.length + ' mail(s) lu(s)');
}

// Mail Shopify « [BOUTIQUE] Commande #1234 placée par … » → { brandId, ref, source, lines } (null si rien à faire).
function commandeDuMail(sujet, texte, de, stores){
  var nomBoutique = (String(sujet).match(/^\s*\[([^\]]+)\]/) || [])[1] || '';
  var ref = (String(sujet).match(/(#[A-Za-z0-9-]+)/) || [])[1] || (String(texte).match(/(#[A-Za-z0-9-]+)\s*•/) || [])[1];
  var cle = function(s){ return String(s || '').trim().toLowerCase(); };
  var store = stores.filter(function(s){ return nomBoutique && cle(s.marque) === cle(nomBoutique); })[0]
    || stores.filter(function(s){ return s.storeUrl && (cle(texte).indexOf(cle(s.storeUrl)) >= 0 || cle(de).indexOf(cle(s.storeUrl)) >= 0); })[0];
  if(!store || !ref) return null;
  var voulus = {};
  (store.produits || []).forEach(function(p){ voulus[cle(p.titre)] = true; });
  var lines = articles(texte).filter(function(l){ return voulus[cle(l.title)]; });
  return lines.length ? { brandId: store.brandId, ref: ref, source: String(sujet).slice(0, 100), lines: lines } : null;
}

// Articles entre « Résumé de la commande » et « Sous-total » : titre, « 30,00€ × 2 », variante « M • SKU: X », options…, prix.
function articles(texte){
  var L = String(texte).replace(/\r/g, '').split('\n').map(function(s){ return s.trim(); }).filter(Boolean);
  var debut = L.findIndex(function(s){ return /^(résumé de la commande|order summary)$/i.test(s); });
  var fin = L.findIndex(function(s, i){ return i > debut && /^(sous-total|subtotal)$/i.test(s); });
  if(debut < 0) return [];
  L = L.slice(debut + 1, fin > 0 ? fin : undefined);
  var prix = function(s){ return /^-?[\d\s.,]+\s?€$|^€\s?[\d.,]+$/.test(s); };
  var out = [];
  for(var i = 1; i < L.length; i++){
    var q = L[i].match(/×\s*(\d+)\s*$/);
    if(!q) continue;
    var l = { title: L[i - 1], variant: '', quantity: Number(q[1]), options: '' }, opts = [];
    for(var j = i + 1; j < L.length && !prix(L[j]) && !/×\s*\d+\s*$/.test(L[j]); j++){
      if(j === i + 1){
        L[j].split('•').map(function(s){ return s.trim(); }).forEach(function(p){
          if(/^SKU\s*:/i.test(p)) opts.unshift('SKU : ' + p.replace(/^SKU\s*:\s*/i, ''));
          else if(p) l.variant = l.variant ? l.variant + ' / ' + p : p;
        });
      } else opts.push(L[j]);
    }
    l.options = opts.join(' · ');
    out.push(l);
  }
  return out;
}

if(typeof module !== 'undefined') module.exports = { commandeDuMail: commandeDuMail, articles: articles };
