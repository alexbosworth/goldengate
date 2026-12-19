const asyncAuto = require('async/auto');
const asyncify = require('async/asyncify');
const {getPublicKey} = require('ln-service');
const {isPointCompressed} = require('tiny-secp256k1');
const {returnResult} = require('asyncjs-util');

const {names} = require('./../conf/networks');
const {sharedAddressScript} = require('./../script');

const hexAsBuffer = hex => Buffer.from(hex, 'hex');
const isHexKey = n => typeof n === 'string' && /^[0-9A-F]{66}$/i.test(n);
const {isInteger} = Number;
const isLocator = n => Number.isInteger(n) && n >= 0 && n <= 0x7fffffff;
const maxExpiry = 0xffff;

/** Derive a new shared address with the next client key of a key family

  The address uses the service key and expiry of the registered shared
  address, so the service can cosign for it without being asked first

  Keep the key index, utxos at the address are signed with it

  Use a key family that is only for keys that are derived as the next key.
  Deriving a key by its index does not move the next key of its family on,
  so a family that has keys derived by index can give back a used key and
  the address of that key

  Do not use the key family of the registered shared address

  {
    expiry: <Shared Address Expiry Blocks Count Number>
    key_family: <Client Key Family Number>
    lnd: <Authenticated LND API Object>
    network: <Network Name String>
    service_public_key: <Shared Address Service Public Key Hex String>
  }

  @returns via cbk or Promise
  {
    address: <Shared Address String>
    client_public_key: <Client Public Key Hex String>
    key_family: <Client Key Family Number>
    key_index: <Client Key Index Number>
    output_script: <Shared Address Output Script Hex String>
  }
*/
module.exports = (args, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!isInteger(args.expiry) || args.expiry < 1) {
          return cbk([400, 'ExpectedExpiryToDeriveNewSharedAddress']);
        }

        if (args.expiry > maxExpiry) {
          return cbk([400, 'ExpectedLowerExpiryToDeriveNewSharedAddress']);
        }

        if (!isLocator(args.key_family)) {
          return cbk([400, 'ExpectedKeyFamilyToDeriveNewSharedAddress']);
        }

        if (!args.lnd) {
          return cbk([400, 'ExpectedLndToDeriveNewSharedAddress']);
        }

        if (!args.network || !names[args.network]) {
          return cbk([400, 'ExpectedKnownNetworkToDeriveNewSharedAddress']);
        }

        if (!isHexKey(args.service_public_key)) {
          return cbk([400, 'ExpectedServiceKeyToDeriveNewSharedAddress']);
        }

        // A key is only used up once the address can be derived with it
        if (!isPointCompressed(hexAsBuffer(args.service_public_key))) {
          return cbk([400, 'ExpectedServiceKeyToDeriveNewSharedAddress']);
        }

        return cbk();
      },

      // Get the next client key of the key family
      getKey: ['validate', ({}, cbk) => {
        return getPublicKey({family: args.key_family, lnd: args.lnd}, cbk);
      }],

      // Derive the shared address of the client key
      derive: ['getKey', asyncify(({getKey}) => {
        try {
          return sharedAddressScript({
            client_public_key: getKey.public_key,
            expiry: args.expiry,
            network: args.network,
            server_public_key: args.service_public_key,
          });
        } catch (err) {
          throw [400, 'FailedToDeriveNewSharedAddress', {err}];
        }
      })],

      // The new shared address and its client key
      address: ['derive', 'getKey', ({derive, getKey}, cbk) => {
        return cbk(null, {
          address: derive.address,
          client_public_key: getKey.public_key,
          key_family: args.key_family,
          key_index: getKey.index,
          output_script: derive.output_script,
        });
      }],
    },
    returnResult({reject, resolve, of: 'address'}, cbk));
  });
};
