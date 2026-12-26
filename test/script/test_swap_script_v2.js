const {equal} = require('node:assert').strict;
const test = require('node:test');
const {throws} = require('node:assert').strict;

const {swapScriptV2} = require('./../../');

const hash = Buffer.alloc(32).toString('hex');
const offCurveKey = `02${Buffer.alloc(32, 5).toString('hex')}`;
const privateKey = '79957dc2091c8b024e14ee7f338869174ae39674342f40cc804cb099145d1d97';
const publicKey = '027e919ee986cd0ad6e012932c709e82396321a82faee5355ca5def9d0934b526c';
const secret = 'bdb8e03b149a48e3c706663b8cee7c7590bee386d5d8b5620fd504c848437e6e';
const secretSwapScript = '21031cb9fba5d8cbc3dad06185e49de60fac484944c3c12682b604e0261b5375d3bfac6476a914f848f45b3156887fef19906babb85af645735d4e88ad038a2017b16782012088a914c792bea2f08a4dcada80a2e848e01f236bd139278851b268';
const timeout = 1515658;

const tests = [
  {
    args: {
      claim_private_key: '79957dc2091c8b024e14ee7f338869174ae39674342f40cc804cb099145d1d97',
      secret: 'bdb8e03b149a48e3c706663b8cee7c7590bee386d5d8b5620fd504c848437e6e',
      refund_public_key: '027e919ee986cd0ad6e012932c709e82396321a82faee5355ca5def9d0934b526c',
      timeout: 1515658,
    },
    description: 'Derive script from privkey, preimage secret, service key.',
    expected: '21031cb9fba5d8cbc3dad06185e49de60fac484944c3c12682b604e0261b5375d3bfac6476a914f848f45b3156887fef19906babb85af645735d4e88ad038a2017b16782012088a914c792bea2f08a4dcada80a2e848e01f236bd139278851b268',
  },
  {
    args: {
      claim_private_key: '79957dc2091c8b024e14ee7f338869174ae39674342f40cc804cb099145d1d97',
      secret: 'bdb8e03b149a48e3c706663b8cee7c7590bee386d5d8b5620fd504c848437e6e',
      refund_public_key: '027e919ee986cd0ad6e012932c709e82396321a82faee5355ca5def9d0934b526c',
      timeout: 'foo',
    },
    description: 'Normal values are expected.',
    error: 'FailedToComposeSwapScriptElements',
  },
  {
    args: {
      claim_public_key: '027e919ee986cd0ad6e012932c709e82396321a82faee5355ca5def9d0934b526c',
      hash: Buffer.alloc(32).toString('hex'),
      refund_private_key: '79957dc2091c8b024e14ee7f338869174ae39674342f40cc804cb099145d1d97',
      timeout: 1515658,
    },
    description: 'Derive script v2 given hash, refund privkey, claim pubkey',
    expected: '21027e919ee986cd0ad6e012932c709e82396321a82faee5355ca5def9d0934b526cac6476a914382f1ac022fce4ff91259403111a6ebaf1e4831a88ad038a2017b16782012088a914d1a70126ff7a149ca6f9b638db084480440ff8428851b268',
  },
  {
    args: {},
    description: 'Derive script requires claim private key or public key',
    error: 'ExpectedEitherPrivateKeyOrPublicKeyForSwapScript',
  },
  {
    args: {
      claim_private_key: '79957dc2091c8b024e14ee7f338869174ae39674342f40cc804cb099145d1d97',
    },
    description: 'Swap script requires preimage when swapping out',
    error: 'ExpectedEitherHashOrSecretForSwapScript',
  },
  {
    args: {
      claim_public_key: '027e919ee986cd0ad6e012932c709e82396321a82faee5355ca5def9d0934b526c',
    },
    description: 'Swap script requires hash',
    error: 'ExpectedEitherHashOrSecretForSwapScript',
  },
  {
    args: {
      claim_private_key: '79957dc2091c8b024e14ee7f338869174ae39674342f40cc804cb099145d1d97',
      secret: 'bdb8e03b149a48e3c706663b8cee7c7590bee386d5d8b5620fd504c848437e6e',
    },
    description: 'Swap script requires refund public key when swapping out',
    error: 'ExpectedRefundPublicOrPrivateKeyForSwapScript',
  },
  {
    args: {
      claim_public_key: '027e919ee986cd0ad6e012932c709e82396321a82faee5355ca5def9d0934b526c',
      hash: Buffer.alloc(32).toString('hex'),
    },
    description: 'Swap script requires refund private key when swapping out',
    error: 'ExpectedRefundPublicOrPrivateKeyForSwapScript',
  },
  {
    args: {
      claim_private_key: '79957dc2091c8b024e14ee7f338869174ae39674342f40cc804cb099145d1d97',
      secret: 'bdb8e03b149a48e3c706663b8cee7c7590bee386d5d8b5620fd504c848437e6e',
      refund_public_key: '027e919ee986cd0ad6e012932c709e82396321a82faee5355ca5def9d0934b526c',
    },
    description: 'Swap script requires timeout',
    error: 'ExpectedSwapTimeoutExpirationCltvForSwapScript',
  },
  {
    args: {
      claim_public_key: '027e919ee986cd0ad6e012932c709e82396321a82faee5355ca5def9d0934b526c',
      hash: Buffer.alloc(32).toString('hex'),
      refund_private_key: '79957dc2091c8b024e14ee7f338869174ae39674342f40cc804cb099145d1d97',
    },
    description: 'Swap script requires timeout when swapping in',
    error: 'ExpectedSwapTimeoutExpirationCltvForSwapScript',
  },
  {
    args: {
      hash,
      timeout,
      claim_public_key: publicKey.slice(2),
      refund_private_key: privateKey,
    },
    description: 'Swap script requires a claim public key that is not x-only',
    error: 'ExpectedCompressedClaimPublicKeyForSwapScript',
  },
  {
    args: {
      hash,
      timeout,
      claim_public_key: `04${publicKey.slice(2)}`,
      refund_private_key: privateKey,
    },
    description: 'Swap script requires a compressed claim public key prefix',
    error: 'ExpectedCompressedClaimPublicKeyForSwapScript',
  },
  {
    args: {
      hash,
      timeout,
      claim_public_key: Buffer.from(publicKey, 'hex'),
      refund_private_key: privateKey,
    },
    description: 'Swap script requires a claim public key hex string',
    error: 'ExpectedCompressedClaimPublicKeyForSwapScript',
  },
  {
    args: {
      hash,
      timeout,
      claim_private_key: privateKey,
      refund_public_key: publicKey.slice(2),
    },
    description: 'Swap script requires a refund public key that is not x-only',
    error: 'ExpectedCompressedRefundPublicKeyForSwapScript',
  },
  {
    args: {
      hash,
      timeout,
      claim_private_key: privateKey,
      refund_public_key: `${publicKey}00`,
    },
    description: 'Swap script requires a refund public key of 33 bytes',
    error: 'ExpectedCompressedRefundPublicKeyForSwapScript',
  },
  {
    args: {
      timeout,
      claim_public_key: publicKey,
      hash: hash.slice(24),
      refund_private_key: privateKey,
    },
    description: 'Swap script requires a preimage hash of 32 bytes',
    error: 'ExpectedValidPreimageHashForSwapScript',
  },
  {
    args: {
      timeout,
      claim_public_key: publicKey,
      hash: `zz${hash.slice(2)}`,
      refund_private_key: privateKey,
    },
    description: 'Swap script requires a preimage hash hex string',
    error: 'ExpectedValidPreimageHashForSwapScript',
  },
  {
    args: {
      hash,
      timeout,
      claim_public_key: offCurveKey,
      refund_private_key: privateKey,
    },
    description: 'Swap script requires a claim public key on the curve',
    error: 'ExpectedCompressedClaimPublicKeyForSwapScript',
  },
  {
    args: {
      hash,
      timeout,
      claim_private_key: privateKey,
      refund_public_key: offCurveKey,
    },
    description: 'Swap script requires a refund public key on the curve',
    error: 'ExpectedCompressedRefundPublicKeyForSwapScript',
  },
  {
    args: {
      timeout,
      claim_public_key: publicKey,
      refund_private_key: privateKey,
      secret: secret.slice(32),
    },
    description: 'Swap script requires a preimage secret of 32 bytes',
    error: 'ExpectedValidSecretForSwapScript',
  },
  {
    args: {
      timeout,
      claim_public_key: publicKey,
      refund_private_key: privateKey,
      secret: `zz${secret.slice(2)}`,
    },
    description: 'Swap script requires a preimage secret hex string',
    error: 'ExpectedValidSecretForSwapScript',
  },
  {
    args: {
      timeout,
      claim_private_key: privateKey,
      refund_public_key: publicKey,
      secret: Buffer.from(secret, 'hex'),
    },
    description: 'Swap script takes the bytes of a preimage secret',
    expected: secretSwapScript,
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      throws(() => swapScriptV2(args), new Error(error), 'Error returned');
    } else {
      const {script} = swapScriptV2(args);

      equal(script, expected, 'Swap script derived');
    }

    return;
  });
});
