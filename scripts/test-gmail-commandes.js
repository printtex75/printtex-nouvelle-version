// Test du lecteur de mails de commande (node scripts/test-gmail-commandes.js). Mail anonymisé.
const assert = require('assert');
const { commandeDuMail } = require('./gmail-commandes.gs');
const stores = [{ brandId: 'brand_zou', marque: 'SPACE OF ZOU', storeUrl: 'spaceofzou.com', produits: [{ titre: 'T-SHIRT SUSAN LA C*NNE' }, { titre: 'KITTY TEE' }] }];
const mail = `a { color: #005BD3; }\n\nSPACE OF ZOU\n\nNouvelle commande créée 3 articles\n\n#ZOU6804 • 5:02 pm • Nov 13\n\nRésumé de la commande\n\nT-SHIRT SUSAN LA C*NNE\n\n30,00€ × 1\n\nM • SKU: AWDIS180-M\n\n30,00€\n\nKITTY TEE\n\n35,00€ 30,00€ × 2\n\nL / Noir / Dos • SKU: AWDISEPAIS-L\n\nPrénom: Léa\n\n60,00€\n\nMUG\n\n10,00€ × 1\n\n10,00€\n\nSous-total\n\n100,00€\n\nExpédition\n\nClient Test\n\n1 rue Test`;
const o = commandeDuMail('[SPACE OF ZOU] Commande #ZOU6804 placée par Client Test', mail, 'store+1@t.shopifyemail.com', stores);
assert.deepStrictEqual(o, { brandId: 'brand_zou', ref: '#ZOU6804', source: '[SPACE OF ZOU] Commande #ZOU6804 placée par Client Test', lines: [
  { title: 'T-SHIRT SUSAN LA C*NNE', variant: 'M', quantity: 1, options: 'SKU : AWDIS180-M' },
  { title: 'KITTY TEE', variant: 'L / Noir / Dos', quantity: 2, options: 'SKU : AWDISEPAIS-L · Prénom: Léa' }] });
assert.strictEqual(commandeDuMail('[AUTRE] Commande #1', mail, 'x@y.z', stores), null);
assert.strictEqual(JSON.stringify(o).includes('rue Test'), false);
console.log('OK');
