const {createHash} = require('node:crypto');
const {deepEqual} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {componentsOfTransaction} = require('@alexbosworth/blockchain');
const {createPsbt} = require('psbt');
const {decodePsbt} = require('psbt');
const {idForTransaction} = require('@alexbosworth/blockchain');
const {makeLnd} = require('mock-lnd');
const {makeRpcError} = require('mock-lnd');
const {numberAsCompactInt} = require('@alexbosworth/blockchain');
const {payInvoice} = require('mock-lnd');
const {pointFromScalar} = require('tiny-secp256k1');
const {v1HashToSign} = require('p2tr');

const {encodeTransaction} = require('./../../transactions');
const {sharedAddressCosigner} = require('./../macros');
const {sharedAddressScript} = require('./../../');
const {signSwapInCoopSettlement} = require('./../../');

const bufferAsHex = buffer => Buffer.from(buffer).toString('hex');
const clientKey = '031b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f';
const clientSecret = Buffer.alloc(32, 1).toString('hex');
const expiry = 14400;
const hexAsBuffer = hex => Buffer.from(hex, 'hex');
const metadata = {get: () => []};
const otherId = Buffer.alloc(32, 8).toString('hex');
const otherSecret = Buffer.alloc(32, 3).toString('hex');
const outpoint = n => `${n.transaction_id}:${n.transaction_vout}`;
const psbtError = 'ExpectedHexSerializedPartiallySignedBitcoinTransaction';
const serverScript = `0014${Buffer.alloc(20, 4).toString('hex')}`;
const serviceKey = '024d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766';
const sha256 = hex => createHash('sha256').update(Buffer.from(hex, 'hex'));
const swapSecret = Buffer.alloc(32, 9).toString('hex');
const upper = n => ({...n, transaction_id: n.transaction_id.toUpperCase()});
const upperAt = (n, s) => n.script !== s ? n : {...n, script: s.toUpperCase()};
const upperPrevout = n => ({...n, script: n.script.toUpperCase()});

const id = sha256(swapSecret).digest('hex');

const address = sharedAddressScript({
  expiry,
  client_public_key: clientKey,
  network: 'btc',
  server_public_key: serviceKey,
});

// The client key of another shared address
const otherKey = bufferAsHex(pointFromScalar(hexAsBuffer(otherSecret)));

// Another shared address of the client
const otherAddress = sharedAddressScript({
  expiry,
  client_public_key: otherKey,
  network: 'btc',
  server_public_key: serviceKey,
});

// The shared address that the service cosigns a utxo with
const cosignedAddress = utxo => {
  // Exit early when the utxo is at the default shared address
  if (utxo.key_family === undefined) {
    return undefined;
  }

  return {client_public_key: otherKey, root_hash: otherAddress.root_hash};
};

const utxos = [
  {tokens: 200000, transaction_id: sha256('01').digest('hex'), vout: 1},
  {tokens: 100000, transaction_id: sha256('02').digest('hex'), vout: 3},
].map(utxo => ({
  tokens: utxo.tokens,
  transaction_id: utxo.transaction_id,
  transaction_vout: utxo.vout,
}));

const foreign = {
  script: serverScript,
  tokens: 500000,
  transaction_id: sha256('03').digest('hex'),
  transaction_vout: 0,
};

// Utxos where the second utxo is at the other shared address
const mixed = [utxos[0], {...utxos[1], key_family: 42061, key_index: 2}];

// The output script of the shared address that a utxo is at
const scriptOf = utxo => {
  return (!cosignedAddress(utxo) ? address : otherAddress).output_script;
};

// Make a sweep PSBT that spends the utxos along with a foreign input
const makeSweep = ({change, changeScript, extra, otherChange, spent}) => {
  const asUtxo = n => ({id: n.transaction_id, vout: n.transaction_vout});

  const spends = (spent || utxos)
    .map(utxo => ({
      script: scriptOf(utxo),
      tokens: utxo.tokens,
      transaction_id: utxo.transaction_id,
      transaction_vout: utxo.transaction_vout,
    }))
    .concat(foreign)
    .concat(extra || []);

  const outputs = [{script: serverScript, tokens: 700000}];

  if (!!change) {
    const script = changeScript || address.output_script;

    outputs.push({script, tokens: change});
  }

  // Change of another swap can go to another shared address
  if (!!otherChange) {
    outputs.push({script: otherAddress.output_script, tokens: otherChange});
  }

  const {psbt} = createPsbt({
    outputs,
    utxos: spends.map(asUtxo),
  });

  return {psbt, spends};
};

// Make a PSBT with a sweep transaction that spends a utxo twice
const makeDoubleSpendPsbt = () => {
  const [utxo] = utxos;

  const {transaction} = encodeTransaction({
    inputs: [utxo, utxo].map(spent => ({
      id: spent.transaction_id,
      script: '',
      sequence: 0,
      vout: spent.transaction_vout,
    })),
    locktime: 0,
    outputs: [{script: serverScript, tokens: 1}],
    version: 2,
  });

  const tx = Buffer.from(transaction, 'hex');

  // The PSBT has the transaction, then empty maps for the inputs and output
  return Buffer.concat([
    Buffer.from('70736274ff', 'hex'),
    Buffer.from([1, 0]),
    numberAsCompactInt({number: tx.length}).encoded,
    tx,
    Buffer.alloc(1 + 2 + 1),
  ])
  .toString('hex');
};

// A fake LND with the client key and the swap invoice
const swapLnd = ({failures, is_unpaid}) => {
  const lnd = makeLnd({
    failures,
    keys: [
      {family: 42060, index: 7, secret: clientSecret},
      {family: 42061, index: 2, secret: otherSecret},
    ],
  });

  // A fake LND adds the invoice right away
  lnd.default.addInvoice({
    r_preimage: hexAsBuffer(swapSecret),
    value: '251000',
  },
  () => {});

  // Exit early when the swap is not paid
  if (!!is_unpaid) {
    return lnd;
  }

  payInvoice({id, lnd});

  return lnd;
};

// A fake LND that gives signing sessions a key that is not the address key
const otherKeyLnd = () => {
  const lnd = swapLnd({});

  const {muSig2CreateSession} = lnd.signer;

  lnd.signer.muSig2CreateSession = (args, cbk) => {
    return muSig2CreateSession(args, (err, res) => {
      const internalKey = res.taproot_internal_key;

      return cbk(err, {...res, combined_key: internalKey});
    });
  };

  return lnd;
};

const sweep = makeSweep({change: 49000});

const swap = {utxos, id, tokens: 251000};

// A prevout script given as a buffer of its hex text
// A change script given as a buffer of its hex text
const bufferChange = Buffer.from(otherAddress.output_script);

const bufferScript = Buffer.from(sweep.spends[0].script);

// A fake swap service that keeps the pushes of sweep signatures
const makeService = swapUtxos => {
  const cosigner = sharedAddressCosigner({
    client_public_key: clientKey,
    root_hash: address.root_hash,
  });

  const pushes = [];

  // Every service starts the same sessions in order, so the nonces match
  const nonces = (swapUtxos || utxos).map(utxo => ({
    nonce: cosigner.nonceFor(outpoint(utxo), cosignedAddress(utxo)),
    transaction_id: utxo.transaction_id,
    transaction_vout: utxo.transaction_vout,
  }));

  return {
    cosigner,
    nonces,
    pushes,
    pushStaticAddressSweeplessSigs: (args, auth, cbk) => {
      if (auth !== metadata) {
        return cbk([400, 'ExpectedAuthenticationMetadataPassedThrough']);
      }

      pushes.push(args);

      return cbk();
    },
  };
};

// The service nonces for the swap utxos
const {nonces} = makeService();

// Another swap that is batched in a sweep with the swap
const other = {
  tokens: 80000,
  transaction_id: sha256('05').digest('hex'),
  transaction_vout: 2,
};

const otherSwap = {utxos: [other], id: otherId, tokens: 50000};

const extra = {...other, script: address.output_script};

// A batched sweep with the change of both swaps
const full = makeSweep({extra, change: 79000});

// A batched sweep with only the change of the first swap
const short = makeSweep({extra, change: 49000});

// A sweep of all of the swap utxos
const noChange = makeSweep({});

// A batched sweep with the change of the other swap to another address
const split = makeSweep({extra, change: 49000, otherChange: 30000});

// A sweep of utxos at different shared addresses with a change address
const mixedSweep = makeSweep({
  change: 49000,
  changeScript: otherAddress.output_script,
  spent: mixed,
});

// A sweep of utxos at different shared addresses with change back
const mixedBack = makeSweep({change: 49000, spent: mixed});

// The service nonces for the utxos at different shared addresses
const mixedNonces = makeService(mixed).nonces;

// A sweep that also spends an unknown utxo at a swap change address
const changeSweep = makeSweep({
  change: 49000,
  changeScript: otherAddress.output_script,
  extra: {...other, script: otherAddress.output_script},
});

// The change address script with its hex in upper case
const upperScript = otherAddress.output_script.toUpperCase();

// The unknown utxo at the change address with its script hex in upper case
const upperSpends = changeSweep.spends.map(spend => {
  return upperAt(spend, otherAddress.output_script);
});

// A swap with utxos at different shared addresses and a change address
const mixedSwap = {
  id,
  change_output_script: otherAddress.output_script,
  tokens: 251000,
  utxos: mixed,
};

// A fake LND where the payment lookup is slow and signing is not expected
const makeUnpaidLnd = () => {
  const lnd = swapLnd({
    failures: [{
      details: 'UnexpectedSigningSessionForUnpaidSwap',
      method: 'muSig2CreateSession',
      type: 'signer',
    }],
    is_unpaid: true,
  });

  const {lookupInvoice} = lnd.default;

  // A slow payment lookup gives signing time to start if it does not wait
  lnd.default.lookupInvoice = (args, cbk) => {
    return setTimeout(() => lookupInvoice(args, cbk), 50);
  };

  return lnd;
};

// A fake LND where the swap invoice lookup is changed after it is paid
const changedInvoiceLnd = change => {
  const lnd = swapLnd({});

  const {lookupInvoice} = lnd.default;

  lnd.default.lookupInvoice = (args, cbk) => {
    return lookupInvoice(args, (err, res) => cbk(err, change(res)));
  };

  return lnd;
};

// The payment HTLC is paid, but is still pending its final settlement
const pendingSettle = res => ({
  ...res,
  htlcs: res.htlcs.map(htlc => ({...htlc, state: 'PENDING_SETTLE'})),
  state: 'PENDING_SETTLE',
});

// The invoice is settled with less than its amount
const underpaid = res => ({
  ...res,
  htlcs: res.htlcs.map(htlc => ({...htlc, amt_msat: '250999999'})),
});

const makeArgs = overrides => {
  const args = {
    expiry,
    id,
    metadata,
    nonces,
    key_family: 42060,
    key_index: 7,
    lnd: swapLnd({}),
    network: 'btc',
    prevouts: sweep.spends,
    psbt: sweep.psbt,
    service: makeService(),
    service_public_key: serviceKey,
    swaps: [swap],
  };

  Object.keys(overrides).forEach(k => args[k] = overrides[k]);

  return args;
};

// Get the expected push of signatures for a sweep
const expectedPush = ({psbt, signing}) => {
  const transaction = decodePsbt({psbt}).unsigned_transaction;

  // Signatures of the signed utxos are valid with the service signatures
  const signingInfo = signing.reduce((sum, utxo) => {
    sum[outpoint(utxo)] = true;

    return sum;
  },
  {});

  const txId = idForTransaction({transaction}).id;

  return {
    signing_info: signingInfo,
    swap_hash: Buffer.from(id, 'hex'),
    txid: Buffer.from(txId, 'hex').reverse(),
  };
};

// The sweep transaction id and the signatures pushed for the sweep
const settlementFor = ({psbt, signing}) => {
  const transaction = decodePsbt({psbt}).unsigned_transaction;

  return {
    pushes: [expectedPush({psbt, signing})],
    transaction_id: idForTransaction({transaction}).id,
  };
};

// Check the client signatures of a push combine into valid signatures
const checkedPush = ({args, push}) => {
  const transaction = decodePsbt({psbt: args.psbt}).unsigned_transaction;

  const {inputs} = componentsOfTransaction({transaction});

  const keys = inputs.map(n => `${n.id}:${n.vout}`);

  // Spends are the prevouts in the order of the inputs
  const spends = keys.map(key => {
    return args.prevouts.find(n => outpoint(n).toLowerCase() === key);
  });

  const signingInfo = Object.keys(push.signing_info).reduce((sum, key) => {
    const info = push.signing_info[key];
    const vin = keys.indexOf(key);

    const {hash} = v1HashToSign({spends, transaction, vin, sighash: 0});

    sum[key] = args.service.cosigner.isComplete({
      hash,
      key,
      nonce: bufferAsHex(info.nonce),
      signature: bufferAsHex(info.sig),
    });

    return sum;
  },
  {});

  return {...push, signing_info: signingInfo};
};

// Cosign a sweep and get the signatures that are pushed to the service
const settlementOf = async args => {
  const res = await signSwapInCoopSettlement(args);

  const pushes = args.service.pushes.map(push => checkedPush({args, push}));

  return {...res, pushes};
};

const tests = [
  {
    args: makeArgs({expiry: undefined}),
    description: 'A shared address expiry is expected',
    error: [400, 'ExpectedSharedAddressExpiryToSignSettlement'],
  },
  {
    args: makeArgs({id: undefined}),
    description: 'A swap hash is expected',
    error: [400, 'ExpectedSwapHashToSignSettlement'],
  },
  {
    args: makeArgs({id: Buffer.from(id)}),
    description: 'A swap hash is expected to be a hex string',
    error: [400, 'ExpectedSwapHashToSignSettlement'],
  },
  {
    args: makeArgs({key_family: undefined}),
    description: 'A key family is expected',
    error: [400, 'ExpectedKeyFamilyToSignSettlement'],
  },
  {
    args: makeArgs({key_index: undefined}),
    description: 'A key index is expected',
    error: [400, 'ExpectedKeyIndexToSignSettlement'],
  },
  {
    args: makeArgs({key_family: -1}),
    description: 'A key family is expected to not be negative',
    error: [400, 'ExpectedKeyFamilyToSignSettlement'],
  },
  {
    args: makeArgs({key_index: 2 ** 32 + 7}),
    description: 'A key index is expected to fit a key locator',
    error: [400, 'ExpectedKeyIndexToSignSettlement'],
  },
  {
    args: makeArgs({lnd: undefined}),
    description: 'An LND object is expected',
    error: [400, 'ExpectedAuthenticatedLndToSignSettlement'],
  },
  {
    args: makeArgs({metadata: undefined}),
    description: 'Authentication metadata is expected',
    error: [400, 'ExpectedAuthMetadataToSignSettlement'],
  },
  {
    args: makeArgs({network: undefined}),
    description: 'A network name is expected',
    error: [400, 'ExpectedNetworkNameToSignSettlement'],
  },
  {
    args: makeArgs({nonces: []}),
    description: 'Service nonces are expected',
    error: [400, 'ExpectedServiceNoncesToSignSettlement'],
  },
  {
    args: makeArgs({nonces: [{...makeArgs({}).nonces[0], nonce: '00'}]}),
    description: 'Valid service nonces are expected',
    error: [400, 'ExpectedValidNoncesToSignSettlement'],
  },
  {
    args: makeArgs({nonces: [{...nonces[0], transaction_id: 'id'}]}),
    description: 'Service nonces are expected to be for a transaction',
    error: [400, 'ExpectedValidNoncesToSignSettlement'],
  },
  {
    args: makeArgs({nonces: [{...nonces[0], transaction_vout: -1}]}),
    description: 'Service nonces are expected to be for an output',
    error: [400, 'ExpectedValidNoncesToSignSettlement'],
  },
  {
    args: makeArgs({prevouts: [{...sweep.spends[0], tokens: -1}]}),
    description: 'Valid prevouts are expected',
    error: [400, 'ExpectedPrevoutsToSignSettlement'],
  },
  {
    args: makeArgs({prevouts: [{...sweep.spends[0], script: 'zz'}]}),
    description: 'Prevouts are expected to have output scripts',
    error: [400, 'ExpectedPrevoutsToSignSettlement'],
  },
  {
    args: makeArgs({prevouts: [{...sweep.spends[0], script: bufferScript}]}),
    description: 'Prevout scripts are expected to be hex strings',
    error: [400, 'ExpectedPrevoutsToSignSettlement'],
  },
  {
    args: makeArgs({prevouts: [{...sweep.spends[0], script: '0'}]}),
    description: 'Prevout scripts are expected to be whole bytes of hex',
    error: [400, 'ExpectedPrevoutsToSignSettlement'],
  },
  {
    args: makeArgs({psbt: undefined}),
    description: 'A sweep PSBT is expected',
    error: [400, 'ExpectedPsbtToSignSettlement'],
  },
  {
    args: makeArgs({service: {}}),
    description: 'A service to push signatures to is expected',
    error: [400, 'ExpectedServiceToSignSettlement'],
  },
  {
    args: makeArgs({service_public_key: undefined}),
    description: 'A shared address service key is expected',
    error: [400, 'ExpectedServiceKeyToSignSettlement'],
  },
  {
    args: makeArgs({service_public_key: Buffer.alloc(33).toString('hex')}),
    description: 'A valid shared address service key is expected',
    error: [
      400,
      'FailedToDeriveSharedAddressToSignSettlement',
      {err: new Error('ExpectedValidServerPublicKeyForSharedAddressScript')},
    ],
  },
  {
    args: makeArgs({swaps: undefined}),
    description: 'Swaps are expected',
    error: [400, 'ExpectedSwapsToSignSettlement'],
  },
  {
    args: makeArgs({swaps: [{utxos, id, tokens: 300001}]}),
    description: 'Valid swaps are expected',
    error: [400, 'ExpectedValidSwapsToSignSettlement'],
  },
  {
    args: makeArgs({swaps: [{id, tokens: 1, utxos: [{tokens: 1}]}]}),
    description: 'Swap utxos are expected to have outpoints',
    error: [400, 'ExpectedValidSwapsToSignSettlement'],
  },
  {
    args: makeArgs({
      swaps: [{...swap, change_output_script: bufferChange}],
    }),
    description: 'Swap change scripts are expected to be hex strings',
    error: [400, 'ExpectedValidSwapsToSignSettlement'],
  },
  {
    args: makeArgs({
      swaps: [{id, tokens: 1, utxos: [{...utxos[0], key_family: '1'}]}],
    }),
    description: 'Swap utxo key families are expected to be numbers',
    error: [400, 'ExpectedValidSwapsToSignSettlement'],
  },
  {
    args: makeArgs({
      swaps: [{id, tokens: 1, utxos: [{...utxos[0], key_index: '1'}]}],
    }),
    description: 'Swap utxo key indexes are expected to be numbers',
    error: [400, 'ExpectedValidSwapsToSignSettlement'],
  },
  {
    args: makeArgs({swaps: [{...swap, change_output_script: serverScript}]}),
    description: 'Swap change output scripts are expected to be taproot',
    error: [400, 'ExpectedValidSwapsToSignSettlement'],
  },
  {
    args: makeArgs({swaps: [{utxos, id: 'id', tokens: 251000}]}),
    description: 'Swaps are expected to have a swap hash',
    error: [400, 'ExpectedValidSwapsToSignSettlement'],
  },
  {
    args: makeArgs({swaps: [{utxos, id, tokens: 0}]}),
    description: 'Swaps are expected to have tokens',
    error: [400, 'ExpectedValidSwapsToSignSettlement'],
  },
  {
    args: makeArgs({swaps: [{utxos, id: otherId, tokens: 251000}]}),
    description: 'The swap of the sweep is expected',
    error: [400, 'ExpectedSwapForCoopSettlement'],
  },
  {
    args: makeArgs({
      lnd: swapLnd({
        failures: [{details: 'err', method: 'lookupInvoice', type: 'default'}],
      }),
    }),
    description: 'An error looking up the swap payment is passed back',
    error: [
      503,
      'UnexpectedLookupInvoiceErr',
      {err: makeRpcError({details: 'err'})},
    ],
  },
  {
    args: makeArgs({lnd: swapLnd({is_unpaid: true})}),
    description: 'The swap is expected to be paid before cosigning',
    error: [425, 'ExpectedPaidSwapToSignSettlement'],
  },
  {
    args: makeArgs({psbt: 'psbt'}),
    description: 'A valid PSBT is expected',
    error: [
      400,
      'ExpectedValidPsbtToSignSettlement',
      {err: new Error(psbtError)},
    ],
  },
  {
    args: makeArgs({prevouts: sweep.spends.slice(1)}),
    description: 'A prevout is expected for every input',
    error: [400, 'ExpectedPrevoutForEveryInputInCoopSettlement'],
  },
  {
    args: makeArgs({
      prevouts: sweep.spends.slice(1).concat({
        ...foreign,
        transaction_vout: 9,
      }),
    }),
    description: 'Prevouts are expected to be for the inputs',
    error: [400, 'ExpectedPrevoutForEveryInputInCoopSettlement'],
  },
  {
    args: makeArgs({
      prevouts: sweep.spends.concat({...foreign, transaction_vout: 9}),
    }),
    description: 'Prevouts are expected to be only for the inputs',
    error: [400, 'ExpectedPrevoutForEveryInputInCoopSettlement'],
  },
  {
    args: makeArgs({prevouts: sweep.spends.concat(sweep.spends[0])}),
    description: 'Prevouts are expected to be unique',
    error: [400, 'UnexpectedDuplicatePrevoutInCoopSettlement'],
  },
  {
    args: makeArgs({psbt: makeDoubleSpendPsbt()}),
    description: 'Sweep inputs are expected to be unique',
    error: [
      400,
      'ExpectedValidPsbtToSignSettlement',
      {err: new Error('UnexpectedDuplicateInputOutpoint')},
    ],
  },
  {
    args: makeArgs({
      nonces: [makeArgs({}).nonces[0], makeArgs({}).nonces[0]],
    }),
    description: 'Utxos to sign are expected to be unique',
    error: [400, 'UnexpectedDuplicateUtxoInCoopSettlement'],
  },
  {
    args: makeArgs({
      nonces: [{...makeArgs({}).nonces[0], transaction_vout: 2}],
    }),
    description: 'Utxos to sign are expected to be swap utxos',
    error: [400, 'UnexpectedUtxoToSignInCoopSettlement'],
  },
  {
    args: makeArgs({
      nonces: [{
        nonce: nonces[0].nonce,
        transaction_id: sha256('04').digest('hex'),
        transaction_vout: 0,
      }],
      swaps: [{
        utxos: utxos.concat({
          tokens: 1,
          transaction_id: sha256('04').digest('hex'),
          transaction_vout: 0,
        }),
        id,
        tokens: 251000,
      }],
    }),
    description: 'Utxos to sign are expected to be in the sweep',
    error: [400, 'ExpectedUtxoToSignInCoopSettlementInputs'],
  },
  {
    args: makeArgs({
      prevouts: [
        {...sweep.spends[0], tokens: 1},
        ...sweep.spends.slice(1),
      ],
    }),
    description: 'Utxos to sign are expected to spend their known value',
    error: [400, 'ExpectedSharedAddressSpendsInCoopSettlement'],
  },
  {
    args: makeArgs({
      prevouts: [{...sweep.spends[0], script: serverScript}]
        .concat(sweep.spends.slice(1)),
    }),
    description: 'Utxos to sign are expected to spend the shared address',
    error: [400, 'ExpectedSharedAddressSpendsInCoopSettlement'],
  },
  {
    args: makeArgs({
      prevouts: sweep.spends.slice(0, 2).concat({
        ...foreign,
        script: address.output_script,
      }),
    }),
    description: 'Shared address utxos in a sweep are expected to be known',
    error: [400, 'UnexpectedUnknownUtxoInCoopSettlement'],
  },
  {
    args: makeArgs({psbt: makeSweep({}).psbt}),
    description: 'Change is expected to go back to the shared address',
    error: [400, 'ExpectedChangeToSharedAddress', {change: 49000}],
  },
  {
    args: makeArgs({psbt: makeSweep({change: 48999}).psbt}),
    description: 'All of the change is expected back',
    error: [400, 'ExpectedChangeToSharedAddress', {change: 49000}],
  },
  {
    args: makeArgs({
      swaps: [
        {utxos, id, tokens: 251000},
        {utxos: [utxos[0]], id: otherId, tokens: 1000},
      ],
    }),
    description: 'A utxo is expected to be in only one swap',
    error: [400, 'UnexpectedUtxoInMultipleSwapsToSignSettlement'],
  },
  {
    args: makeArgs({
      swaps: [
        {utxos, id, tokens: 251000},
        {utxos, id: id.toUpperCase(), tokens: 300000},
      ],
    }),
    description: 'A swap is expected to be passed only once',
    error: [400, 'UnexpectedDuplicateSwapToSignSettlement'],
  },
  {
    args: makeArgs({
      prevouts: makeSweep({change: 49000, changeScript: serverScript}).spends,
      psbt: makeSweep({change: 49000, changeScript: serverScript}).psbt,
    }),
    description: 'Change is expected to pay to the shared address',
    error: [400, 'ExpectedChangeToSharedAddress', {change: 49000}],
  },
  {
    args: makeArgs({
      service: {pushStaticAddressSweeplessSigs: ({}, {}, cbk) => cbk('err')},
    }),
    description: 'Errors pushing signatures are passed back',
    error: [503, 'UnexpectedErrorPushingSettlementSigs', {err: 'err'}],
  },
  {
    args: makeArgs({lnd: otherKeyLnd()}),
    description: 'A session key that is not the shared address is rejected',
    error: [503, 'UnexpectedSessionKeyForSharedAddress'],
  },
  {
    args: makeArgs({
      prevouts: short.spends,
      psbt: short.psbt,
      swaps: [swap, otherSwap],
    }),
    description: 'A batch of swaps needs the change of every swap',
    error: [400, 'ExpectedChangeToSharedAddress', {change: 79000}],
  },
  {
    args: makeArgs({lnd: makeUnpaidLnd()}),
    description: 'No signing session is started for an unpaid swap',
    error: [425, 'ExpectedPaidSwapToSignSettlement'],
  },
  {
    args: makeArgs({}),
    description: 'Sign a sweep of swap in utxos',
    expected: settlementFor({...sweep, signing: nonces}),
  },
  {
    args: makeArgs({lnd: changedInvoiceLnd(pendingSettle)}),
    description: 'A swap payment pending final settlement is not paid yet',
    error: [425, 'ExpectedPaidSwapToSignSettlement'],
  },
  {
    args: makeArgs({lnd: changedInvoiceLnd(underpaid)}),
    description: 'A swap settled with less than its amount is not cosigned',
    error: [400, 'ExpectedFullSwapPaymentToSignSettlement'],
  },
  {
    args: makeArgs({id: id.toUpperCase()}),
    description: 'Sign a sweep of a swap with an uppercase swap hash',
    expected: settlementFor({...sweep, signing: nonces}),
  },
  {
    args: makeArgs({
      prevouts: noChange.spends,
      psbt: noChange.psbt,
      swaps: [{utxos, id, tokens: 300000}],
    }),
    description: 'Sign a sweep of a swap without change',
    expected: settlementFor({...noChange, signing: nonces}),
  },
  {
    args: makeArgs({
      prevouts: full.spends,
      psbt: full.psbt,
      swaps: [swap, otherSwap],
    }),
    description: 'A batch of swaps is signed with the change of every swap',
    expected: settlementFor({...full, signing: nonces}),
  },
  {
    args: makeArgs({
      prevouts: split.spends,
      psbt: split.psbt,
      swaps: [
        swap,
        {...otherSwap, change_output_script: otherAddress.output_script},
      ],
    }),
    description: 'Change of swaps in a batch can go to different addresses',
    expected: settlementFor({...split, signing: nonces}),
  },
  {
    args: makeArgs({
      prevouts: full.spends,
      psbt: full.psbt,
      swaps: [
        swap,
        {...otherSwap, change_output_script: otherAddress.output_script},
      ],
    }),
    description: 'Change to a change address is not paid to another address',
    error: [400, 'ExpectedChangeToSharedAddress', {change: 49000}],
  },
  {
    args: makeArgs({
      nonces: mixedNonces,
      prevouts: mixedSweep.spends,
      psbt: mixedSweep.psbt,
      service: makeService(mixed),
      swaps: [mixedSwap],
    }),
    description: 'Sign a sweep of utxos at different shared addresses',
    expected: settlementFor({...mixedSweep, signing: mixedNonces}),
  },
  {
    args: makeArgs({
      nonces: mixedNonces,
      prevouts: mixedBack.spends,
      psbt: mixedBack.psbt,
      service: makeService(mixed),
      swaps: [mixedSwap],
    }),
    description: 'Change is expected to go to the change address of a swap',
    error: [400, 'ExpectedChangeToSharedAddress', {change: 49000}],
  },
  {
    args: makeArgs({
      prevouts: changeSweep.spends,
      psbt: changeSweep.psbt,
      swaps: [{...swap, change_output_script: otherAddress.output_script}],
    }),
    description: 'Utxos at a swap change address are expected to be known',
    error: [400, 'UnexpectedUnknownUtxoInCoopSettlement'],
  },
  {
    args: makeArgs({
      prevouts: upperSpends,
      psbt: changeSweep.psbt,
      swaps: [{...swap, change_output_script: otherAddress.output_script}],
    }),
    description: 'Unknown utxos are known by script regardless of hex case',
    error: [400, 'UnexpectedUnknownUtxoInCoopSettlement'],
  },
  {
    args: makeArgs({
      prevouts: changeSweep.spends,
      psbt: changeSweep.psbt,
      swaps: [{...swap, change_output_script: upperScript}],
    }),
    description: 'Change addresses are known regardless of hex case',
    error: [400, 'UnexpectedUnknownUtxoInCoopSettlement'],
  },
  {
    args: makeArgs({
      nonces: mixedNonces,
      prevouts: mixedSweep.spends.map(upperPrevout),
      psbt: mixedSweep.psbt,
      service: makeService(mixed),
      swaps: [mixedSwap],
    }),
    description: 'Prevout scripts are matched regardless of hex case',
    expected: settlementFor({...mixedSweep, signing: mixedNonces}),
  },
  {
    args: makeArgs({
      nonces: mixedNonces,
      service: makeService(mixed),
      swaps: [mixedSwap],
    }),
    description: 'Utxos to sign are expected to spend their own address',
    error: [400, 'ExpectedSharedAddressSpendsInCoopSettlement'],
  },
  {
    args: makeArgs({
      nonces: nonces.slice().reverse(),
      prevouts: sweep.spends.slice().reverse(),
    }),
    description: 'Prevouts and nonces can be in any order',
    expected: settlementFor({...sweep, signing: nonces.slice().reverse()}),
  },
  {
    args: makeArgs({
      nonces: nonces.map(upper),
      swaps: [{utxos: utxos.map(upper), id, tokens: 251000}],
    }),
    description: 'Signing info uses canonical utxo outpoints',
    expected: settlementFor({...sweep, signing: nonces}),
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(signSwapInCoopSettlement(args), error, 'Got error');
    } else {
      deepEqual(await settlementOf(args), expected, 'Got settlement');
    }

    return;
  });
});
