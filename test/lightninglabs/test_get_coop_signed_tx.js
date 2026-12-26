const {deepEqual} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {beginGroupSigningSession} = require('ln-service');
const {hashForTree} = require('p2tr');
const {makeLnd} = require('mock-lnd');
const {makeRpcError} = require('mock-lnd');
const {pointFromScalar} = require('tiny-secp256k1');
const {updateGroupSigningSession} = require('ln-service');

const fixtures = require('./../taproot/fixtures');
const {getCoopSignedTx} = require('./../../');

const bufferAsHex = buffer => buffer.toString('hex');
const fundingHash = '2e8aeea80aa054b666bbb268753ce4e1587b3c450046077a3bf8fc4a07c16386';
const fundingPayment = Buffer.alloc(32, 1).toString('hex');
const hashToSign = 'd1c13d08d4b04aeaf83e25f32b86b078b16f04c096c42212b2e70d3e90c42c58';
const hexAsBuffer = hex => Buffer.from(hex, 'hex');
const invalidNonce = 'error registering nonces: error registering other signer public nonce: invalid public nonce point';
const invalidSignature = 'error combining signatures: error combining partial signature: error combining partial signature: final signature is invalid';
const metadata = {get: () => []};
const sweepPsbt = '70736274ff01005202000000010cb9318f1cbe8688e71ca9e61a9b2e361d1fb47adf92ee4152d274f15cca2ebd010000000000000000017a410f0000000000160014362a2872a1c9988ef71c31bb332dfff68d895f0d00000000000103040000000001012b40420f00000000002251205417babb3f2fbe2ae11eea7e61f30dfb25b326c7090002906bc7bb8a61f15ec50000';

// The sweep was checked with an independent implementation
const coopSweep = '020000000001010cb9318f1cbe8688e71ca9e61a9b2e361d1fb47adf92ee4152d274f15cca2ebd010000000000000000017a410f0000000000160014362a2872a1c9988ef71c31bb332dfff68d895f0d0140e4806079d1ab18621f8be89fa927d4515834a15d39a3122c422c7d9f435872f222f12eff5f8232c246d31be28925611495415205bc73d288428fe8e547cc9c4b00000000';

const claimKey = pointFromScalar(hexAsBuffer(fixtures.claim_private_key));
const refundKey = pointFromScalar(hexAsBuffer(fixtures.refund_private_key));
const rootHash = hashForTree({branches: fixtures.script_branches}).hash;

// A fake swap service that cosigns the swap sweep with the refund key
const makeService = ({respond}) => {
  const lnd = makeLnd({secret: fixtures.refund_private_key});

  // The response of the service is its signature, unless it is changed
  const change = respond || (res => res);

  // Cosign the sweep hash with the nonce of the client
  const cosign = async ({nonce}) => {
    const session = await beginGroupSigningSession({
      lnd,
      key_family: 6,
      key_index: 0,
      public_keys: [bufferAsHex(Buffer.from(claimKey))],
      root_hash: rootHash,
    });

    const {signature} = await updateGroupSigningSession({
      lnd,
      hash: hashToSign,
      id: session.id,
      nonces: [bufferAsHex(nonce)],
    });

    return {
      nonce: hexAsBuffer(session.nonce),
      partial_signature: hexAsBuffer(signature),
    };
  };

  return {
    muSig2SignSweep: (args, auth, cbk) => {
      if (auth !== metadata) {
        return cbk([400, 'ExpectedAuthenticationMetadataPassedThrough']);
      }

      if (bufferAsHex(args.payment_address) !== fundingPayment) {
        return cbk([400, 'InvalidPaymentAddressSpecified']);
      }

      if (args.protocol_version !== 'MUSIG2') {
        return cbk([400, 'InvalidProtocolVersionSpecified']);
      }

      if (bufferAsHex(args.swap_hash) !== fundingHash) {
        return cbk([400, 'InvalidSwapHashSpecified']);
      }

      if (bufferAsHex(args.sweep_tx_psbt) !== sweepPsbt) {
        return cbk([400, 'InvalidSweepPsbtSpecified']);
      }

      const cosigning = cosign({nonce: args.nonce});

      return cosigning.then(res => cbk(null, change(res)), cbk);
    },
  };
};

// A fake swap service that cosigns without looking at the metadata
const openService = () => {
  const {muSig2SignSweep} = makeService({});

  return {
    muSig2SignSweep: (args, {}, cbk) => muSig2SignSweep(args, metadata, cbk),
  };
};

// A fake client LND that signs with the claim key
const clientLnd = ({failures}) => makeLnd({
  failures,
  keys: [{family: 805, index: 0, secret: fixtures.claim_private_key}],
});

// A fake client LND where a signer method fails
const failingLnd = method => clientLnd({
  failures: [{method, details: 'err', type: 'signer'}],
});

const makeArgs = overrides => {
  const args = {
    metadata,
    fee_tokens_per_vbyte: 2,
    funding_hash: fundingHash,
    funding_payment: fundingPayment,
    key_family: 805,
    key_index: 0,
    lnd: clientLnd({}),
    network: 'btctestnet',
    output_script: fixtures.output_script,
    public_keys: [bufferAsHex(Buffer.from(refundKey))],
    root_hash: rootHash,
    script_branches: fixtures.script_branches,
    service: makeService({}),
    sweep_address: fixtures.sweep_address,
    tokens: 1e6,
    transaction_id: fixtures.transaction_id,
    transaction_vout: 1,
  };

  Object.keys(overrides).forEach(k => args[k] = overrides[k]);

  return args;
};

// The sessions that the client LND started, in the order they were started
const startedSessions = ({calls}) => calls
  .filter(n => n.method === 'muSig2CreateSession' && !!n.response)
  .map(n => n.response);

// The indexes of the started sessions that the client LND was asked to end
const cleanedSessions = lnd => {
  const sessions = startedSessions(lnd);

  return lnd.calls.filter(n => n.method === 'muSig2Cleanup').map(call => {
    return sessions.findIndex(session => {
      return session.session_id.equals(call.args.session_id);
    });
  });
};

// Get a signed sweep, then see which sessions the client LND was told to end
const sweepOf = async args => {
  try {
    const res = await getCoopSignedTx(args);

    return {...res, cleaned: cleanedSessions(args.lnd)};
  } catch (err) {
    return {err, cleaned: cleanedSessions(args.lnd)};
  }
};

const tests = [
  {
    args: makeArgs({}),
    description: 'A cooperatively signed taproot sweep is assembled',
    expected: {cleaned: [], transaction: coopSweep},
  },
  {
    args: makeArgs({fee_tokens_per_vbyte: undefined}),
    description: 'A fee rate is expected',
    error: [400, 'ExpectedChainFeeRateToGetCoopSignedTransaction'],
  },
  {
    args: makeArgs({funding_hash: undefined}),
    description: 'A funding hash is expected',
    error: [400, 'ExpectedFundingPreimageHashToGetCoopSignedTx'],
  },
  {
    args: makeArgs({funding_payment: undefined}),
    description: 'A funding payment nonce is expected',
    error: [400, 'ExpectedPaymentNonceToGetCoopSignedTransaction'],
  },
  {
    args: makeArgs({key_family: undefined}),
    description: 'A key family is expected',
    error: [400, 'ExpectedKeyFamilyToGetCoopSignedTransaction'],
  },
  {
    args: makeArgs({key_index: undefined}),
    description: 'A key index is expected',
    error: [400, 'ExpectedKeyIndexToGetCoopSignedTransaction'],
  },
  {
    args: makeArgs({lnd: undefined}),
    description: 'LND is expected',
    error: [400, 'ExpectedAuthenticatedLndToGetCoopSignedTx'],
  },
  {
    args: makeArgs({metadata: undefined, service: openService()}),
    description: 'A service that needs no metadata signs without metadata',
    expected: {cleaned: [], transaction: coopSweep},
  },
  {
    args: makeArgs({
      metadata: undefined,
      service: {
        muSig2SignSweep: ({}, auth, cbk) => cbk(auth.get('Authorization')),
      },
    }),
    description: 'A request without metadata has no authentication',
    expected: {
      cleaned: [0],
      err: [503, 'UnexpectedErrorGettingCoopSignedTx', {err: ['']}],
    },
  },
  {
    args: makeArgs({network: undefined}),
    description: 'A network is expected',
    error: [400, 'ExpectedNetworkNameToGetCoopSignedTransaction'],
  },
  {
    args: makeArgs({output_script: undefined}),
    description: 'An output script is expected',
    error: [400, 'ExpectedOutputScriptToGetCoopSignedTransaction'],
  },
  {
    args: makeArgs({public_keys: undefined}),
    description: 'Public keys are expected',
    error: [400, 'ExpectedArrayOfPublicKeysToGetCoopSignedTx'],
  },
  {
    args: makeArgs({root_hash: undefined}),
    description: 'A root hash is expected',
    error: [400, 'ExpectedRootHashToGetCoopSignedTx'],
  },
  {
    args: makeArgs({script_branches: undefined}),
    description: 'Script branches are expected',
    error: [400, 'ExpectedArrayOfBranchesToGetCoopSignedTx'],
  },
  {
    args: makeArgs({service: undefined}),
    description: 'A swap service is expected',
    error: [400, 'ExpectedSwapServiceToGetCoopSignedTransaction'],
  },
  {
    args: makeArgs({sweep_address: undefined}),
    description: 'A sweep address is expected',
    error: [400, 'ExpectedSweepAddressToGetCoopSignedTx'],
  },
  {
    args: makeArgs({tokens: undefined}),
    description: 'Tokens are expected',
    error: [400, 'ExpectedSweepTokensToGetCoopSignedTx'],
  },
  {
    args: makeArgs({transaction_id: undefined}),
    description: 'A transaction id is expected',
    error: [400, 'ExpectedTransactionIdToGetCoopSignedTx'],
  },
  {
    args: makeArgs({transaction_vout: undefined}),
    description: 'A transaction output index is expected',
    error: [400, 'ExpectedTransactionOutputIndexToGetCoopSignedTx'],
  },
  {
    args: makeArgs({sweep_address: 'sweep_address'}),
    description: 'A valid sweep address is expected',
    error: [400, 'FailedToAddSweepAddressOutputCalculatingTaprootOutputs'],
  },
  {
    args: makeArgs({
      service: {muSig2SignSweep: ({}, metadata, cbk) => cbk('err')},
    }),
    description: 'An error getting the server signature is passed back',
    expected: {
      cleaned: [0],
      err: [503, 'UnexpectedErrorGettingCoopSignedTx', {err: 'err'}],
    },
  },
  {
    args: makeArgs({
      service: {muSig2SignSweep: ({}, metadata, cbk) => cbk()},
    }),
    description: 'A response from the server is expected',
    expected: {
      cleaned: [0],
      err: [503, 'ExpectedResponseForCoopSignTxRequest'],
    },
  },
  {
    args: makeArgs({
      service: {
        muSig2SignSweep: ({}, metadata, cbk) => cbk(null, {
          partial_signature: Buffer.alloc(32, 9),
        }),
      },
    }),
    description: 'A server nonce is expected',
    expected: {
      cleaned: [0],
      err: [503, 'ExpectedCoopSignNonceInCoopSignResponse'],
    },
  },
  {
    args: makeArgs({
      service: {
        muSig2SignSweep: ({}, metadata, cbk) => cbk(null, {
          nonce: Buffer.alloc(66, 8),
        }),
      },
    }),
    description: 'A server partial signature is expected',
    expected: {
      cleaned: [0],
      err: [503, 'ExpectedCoopPartialSigInCoopSignResponse'],
    },
  },
  {
    args: makeArgs({
      service: makeService({
        respond: res => ({...res, nonce: Buffer.alloc(66, 8)}),
      }),
    }),
    description: 'The session is ended when the server nonce is not valid',
    expected: {
      cleaned: [0],
      err: [
        503,
        'UnexpectedErrorUpdatingMuSig2Session',
        {err: makeRpcError({details: invalidNonce})},
      ],
    },
  },
  {
    args: makeArgs({
      service: makeService({
        respond: res => ({...res, partial_signature: Buffer.alloc(32, 9)}),
      }),
    }),
    description: 'A server signature that is not valid is not combined',
    expected: {
      cleaned: [0],
      err: [
        503,
        'UnexpectedErrorFinishingMuSig2Session',
        {err: makeRpcError({details: invalidSignature})},
      ],
    },
  },
  {
    args: makeArgs({lnd: failingLnd('muSig2Sign')}),
    description: 'The session is ended when signing fails',
    expected: {
      cleaned: [0],
      err: [
        503,
        'UnexpectedErrorSigningMuSig2Session',
        {err: makeRpcError({details: 'err'})},
      ],
    },
  },
  {
    args: makeArgs({lnd: failingLnd('muSig2CombineSig')}),
    description: 'The session is ended when combining signatures fails',
    expected: {
      cleaned: [0],
      err: [
        503,
        'UnexpectedErrorFinishingMuSig2Session',
        {err: makeRpcError({details: 'err'})},
      ],
    },
  },
  {
    args: makeArgs({
      lnd: failingLnd('muSig2Cleanup'),
      service: {muSig2SignSweep: ({}, {}, cbk) => cbk('err')},
    }),
    description: 'A failure to end the session is not an error',
    expected: {
      cleaned: [0],
      err: [503, 'UnexpectedErrorGettingCoopSignedTx', {err: 'err'}],
    },
  },
  {
    args: makeArgs({lnd: failingLnd('muSig2CreateSession')}),
    description: 'There is no session to end when a session cannot be made',
    expected: {
      cleaned: [],
      err: [
        503,
        'UnexpectedErrorCreatingMuSig2Session',
        {err: makeRpcError({details: 'err'})},
      ],
    },
  },
  {
    args: makeArgs({
      lnd: failingLnd('muSig2CreateSession'),
      sweep_address: 'sweep_address',
    }),
    description: 'No signing session is started for an invalid sweep address',
    error: [400, 'FailedToAddSweepAddressOutputCalculatingTaprootOutputs'],
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(getCoopSignedTx(args), error, 'Got expected error');
    } else {
      deepEqual(await sweepOf(args), expected, 'Got expected result');
    }

    return;
  });
});
