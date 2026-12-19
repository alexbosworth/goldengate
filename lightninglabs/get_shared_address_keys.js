const asyncAuto = require('async/auto');
const asyncMapSeries = require('async/mapSeries');
const {getPublicKey} = require('ln-service');
const {returnResult} = require('asyncjs-util');

const locatorId = n => `${n.key_family}:${n.key_index}`;

/** Get the client public keys of the shared addresses of utxos

  A utxo without a key family or key index uses the default key for it

  {
    key_family: <Default Shared Address Client Key Family Number>
    key_index: <Default Shared Address Client Key Index Number>
    lnd: <Authenticated LND API Object>
    utxos: [{
      [key_family]: <Shared Address Client Key Family Number>
      [key_index]: <Shared Address Client Key Index Number>
    }]
  }

  @returns via cbk or Promise
  {
    public_key: <Default Shared Address Client Public Key Hex String>
    utxos: [{
      key_family: <Shared Address Client Key Family Number>
      key_index: <Shared Address Client Key Index Number>
      public_key: <Shared Address Client Public Key Hex String>
    }]
  }
*/
module.exports = (args, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // The key locator of every utxo
      locators: cbk => {
        return cbk(null, args.utxos.map(utxo => ({
          key_family: utxo.key_family ?? args.key_family,
          key_index: utxo.key_index ?? args.key_index,
        })));
      },

      // Every distinct key locator, starting with the default key
      distinct: ['locators', ({locators}, cbk) => {
        const defaultKey = {
          key_family: args.key_family,
          key_index: args.key_index,
        };

        const all = [defaultKey].concat(locators);

        const ids = all.map(n => locatorId(n));

        const isFirst = (locator, i) => ids.indexOf(locatorId(locator)) === i;

        return cbk(null, all.filter(isFirst));
      }],

      // Get the public key of every distinct key locator
      getKeys: ['distinct', ({distinct}, cbk) => {
        return asyncMapSeries(distinct, (locator, cbk) => {
          return getPublicKey({
            family: locator.key_family,
            index: locator.key_index,
            lnd: args.lnd,
          },
          cbk);
        },
        cbk);
      }],

      // Pair every utxo with its public key
      keys: [
        'distinct',
        'getKeys',
        'locators',
        ({distinct, getKeys, locators}, cbk) =>
      {
        const ids = distinct.map(n => locatorId(n));
        const publicKeys = getKeys.map(n => n.public_key);

        // The position of the distinct key locator of every utxo
        const positions = locators.map(n => ids.indexOf(locatorId(n)));

        return cbk(null, {
          public_key: getKeys[0].public_key,
          utxos: locators.map((locator, i) => ({
            key_family: locator.key_family,
            key_index: locator.key_index,
            public_key: publicKeys[positions[i]],
          })),
        });
      }],
    },
    returnResult({reject, resolve, of: 'keys'}, cbk));
  });
};
