const {deepEqual} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {makeLnd} = require('mock-lnd');
const {makeRpcError} = require('mock-lnd');
const {pointFromScalar} = require('tiny-secp256k1');

const {deriveNewSharedAddress} = require('./../../');
const {sharedAddressScript} = require('./../../');

const bufferAsHex = buffer => Buffer.from(buffer).toString('hex');
const firstSecret = Buffer.alloc(32, 5);
const secondSecret = Buffer.alloc(32, 6);
const serviceKey = '024d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766';

const firstKey = bufferAsHex(pointFromScalar(firstSecret, true));
const secondKey = bufferAsHex(pointFromScalar(secondSecret, true));

// A failure of LND to give the next key
const nextKeyFailure = {
  details: 'err',
  method: 'deriveNextKey',
  type: 'wallet',
};

// A fake LND with the first two keys of a key family
const clientLnd = failures => makeLnd({
  failures,
  keys: [
    {family: 42061, index: 0, secret: bufferAsHex(firstSecret)},
    {family: 42061, index: 1, secret: bufferAsHex(secondSecret)},
  ],
});

// A fake LND that gives a next key that is not a point on the curve
const badKeyLnd = () => {
  const lnd = clientLnd();

  lnd.wallet.deriveNextKey = ({}, cbk) => cbk(null, {
    key_loc: {key_family: 42061, key_index: 0},
    raw_key_bytes: Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 255)]),
  });

  return lnd;
};

// The new shared address of a client key and key index
const addressFor = ({index, key}) => {
  const address = sharedAddressScript({
    client_public_key: key,
    expiry: 14400,
    network: 'btc',
    server_public_key: serviceKey,
  });

  return {
    address: address.address,
    client_public_key: key,
    key_family: 42061,
    key_index: index,
    output_script: address.output_script,
  };
};

const makeArgs = overrides => {
  const args = {
    expiry: 14400,
    key_family: 42061,
    lnd: clientLnd(),
    network: 'btc',
    service_public_key: serviceKey,
  };

  Object.keys(overrides).forEach(k => args[k] = overrides[k]);

  return args;
};

// Derive a number of new shared addresses one after another
const addressesOf = async ({args, count}) => {
  const first = await deriveNewSharedAddress(args);

  // Exit early when only one address is derived
  if (count === 1) {
    return [first];
  }

  return [first, await deriveNewSharedAddress(args)];
};

const tests = [
  {
    args: makeArgs({expiry: undefined}),
    description: 'A shared address expiry is expected',
    error: [400, 'ExpectedExpiryToDeriveNewSharedAddress'],
  },
  {
    args: makeArgs({expiry: 0x10000}),
    description: 'A shared address expiry has to fit a relative timelock',
    error: [400, 'ExpectedLowerExpiryToDeriveNewSharedAddress'],
  },
  {
    args: makeArgs({key_family: undefined}),
    description: 'A key family is expected',
    error: [400, 'ExpectedKeyFamilyToDeriveNewSharedAddress'],
  },
  {
    args: makeArgs({key_family: 2 ** 31}),
    description: 'A key family is expected to fit a key locator',
    error: [400, 'ExpectedKeyFamilyToDeriveNewSharedAddress'],
  },
  {
    args: makeArgs({lnd: undefined}),
    description: 'An LND object is expected',
    error: [400, 'ExpectedLndToDeriveNewSharedAddress'],
  },
  {
    args: makeArgs({network: 'network'}),
    description: 'A known network is expected',
    error: [400, 'ExpectedKnownNetworkToDeriveNewSharedAddress'],
  },
  {
    args: makeArgs({service_public_key: undefined}),
    description: 'A service key is expected',
    error: [400, 'ExpectedServiceKeyToDeriveNewSharedAddress'],
  },
  {
    args: makeArgs({service_public_key: `04${serviceKey.slice(2)}`}),
    description: 'A valid service key is expected',
    error: [400, 'ExpectedServiceKeyToDeriveNewSharedAddress'],
  },
  {
    args: makeArgs({lnd: clientLnd([nextKeyFailure])}),
    description: 'An error getting the next key is passed back',
    error: [
      503,
      'UnexpectedErrGettingPublicKeyFromSeed',
      {err: makeRpcError({details: 'err'})},
    ],
  },
  {
    args: makeArgs({lnd: badKeyLnd()}),
    description: 'A next key that is not a valid key is an error',
    error: [
      400,
      'FailedToDeriveNewSharedAddress',
      {err: new Error('ExpectedValidClientPublicKeyForSharedAddressScript')},
    ],
  },
  {
    args: makeArgs({}),
    count: 2,
    description: 'Every new shared address has the next key of the family',
    expected: [
      addressFor({index: 0, key: firstKey}),
      addressFor({index: 1, key: secondKey}),
    ],
  },
];

tests.forEach(({args, count, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(deriveNewSharedAddress(args), error, 'Got error');
    } else {
      deepEqual(await addressesOf({args, count}), expected, 'Got addresses');
    }

    return;
  });
});
