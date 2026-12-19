const {deepEqual} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {makeLnd} = require('mock-lnd');
const {makeRpcError} = require('mock-lnd');
const {pointFromScalar} = require('tiny-secp256k1');

const method = require('./../../lightninglabs/get_shared_address_keys');

const bufferAsHex = buffer => Buffer.from(buffer).toString('hex');
const clientSecret = Buffer.alloc(32, 1);
const otherSecret = Buffer.alloc(32, 3);

const clientKey = bufferAsHex(pointFromScalar(clientSecret, true));
const otherKey = bufferAsHex(pointFromScalar(otherSecret, true));

// A fake LND with the client keys of two shared addresses
const clientLnd = failures => makeLnd({
  failures,
  keys: [
    {family: 42060, index: 7, secret: bufferAsHex(clientSecret)},
    {family: 42061, index: 2, secret: bufferAsHex(otherSecret)},
  ],
});

// The default key and the key of the other shared address
const defaultKey = {key_family: 42060, key_index: 7, public_key: clientKey};
const other = {key_family: 42061, key_index: 2, public_key: otherKey};

const makeArgs = overrides => {
  const args = {key_family: 42060, key_index: 7, lnd: clientLnd(), utxos: []};

  Object.keys(overrides).forEach(k => args[k] = overrides[k]);

  return args;
};

// Get the keys, along with the count of key lookups in LND
const keysOf = async args => {
  const res = await method(args);

  const lookups = args.lnd.calls.filter(n => n.method === 'deriveKey');

  return {...res, lookups: lookups.length};
};

const tests = [
  {
    args: makeArgs({
      lnd: clientLnd([{details: 'err', method: 'deriveKey', type: 'wallet'}]),
    }),
    description: 'An error getting a public key is passed back',
    error: [
      503,
      'UnexpectedErrGettingPublicKeyFromSeed',
      {err: makeRpcError({details: 'err'})},
    ],
  },
  {
    args: makeArgs({}),
    description: 'The default key is returned when there are no utxos',
    expected: {lookups: 1, public_key: clientKey, utxos: []},
  },
  {
    args: makeArgs({utxos: [{}, {}]}),
    description: 'Utxos without key locators use the default key',
    expected: {
      lookups: 1,
      public_key: clientKey,
      utxos: [defaultKey, defaultKey],
    },
  },
  {
    args: makeArgs({utxos: [{}, {key_family: 42061, key_index: 2}]}),
    description: 'A utxo can have its own shared address key',
    expected: {lookups: 2, public_key: clientKey, utxos: [defaultKey, other]},
  },
  {
    args: makeArgs({
      utxos: [
        {key_family: 42061, key_index: 2},
        {key_family: 42061, key_index: 2},
        {key_family: 42060, key_index: 7},
      ],
    }),
    description: 'A key is looked up once for all the utxos that use it',
    expected: {
      lookups: 2,
      public_key: clientKey,
      utxos: [other, other, defaultKey],
    },
  },
  {
    args: makeArgs({utxos: [{key_index: 7}, {key_family: 42060}]}),
    description: 'A utxo key locator part that is not passed is the default',
    expected: {
      lookups: 1,
      public_key: clientKey,
      utxos: [defaultKey, defaultKey],
    },
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(method(args), error, 'Got error');
    } else {
      deepEqual(await keysOf(args), expected, 'Got expected keys');
    }

    return;
  });
});
