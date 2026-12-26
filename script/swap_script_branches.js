const {createHash} = require('crypto');

const bip65Encode = require('bip65').encode;
const {isPointCompressed} = require('tiny-secp256k1');
const {OP_1} = require('bitcoin-ops');
const {OP_CHECKLOCKTIMEVERIFY} = require('bitcoin-ops');
const {OP_CHECKSEQUENCEVERIFY} = require('bitcoin-ops');
const {OP_CHECKSIGVERIFY} = require('bitcoin-ops');
const {OP_EQUALVERIFY} = require('bitcoin-ops');
const {OP_HASH160} = require('bitcoin-ops');
const {OP_SIZE} = require('bitcoin-ops');
const {scriptElementsAsScript} = require('@alexbosworth/blockchain');

const encodeScriptNumber = require('./encode_script_number');
const getPublicKey = require('./get_public_key');

const encodeNumber = number => encodeScriptNumber({number}).encoded;
const hexAsBuffer = hex => !!hex ? Buffer.from(hex, 'hex') : undefined;
const isHash = n => typeof n === 'string' && /^[0-9A-F]{64}$/i.test(n);
const isKey = n => typeof n === 'string' && /^0[2-3][0-9A-F]{64}$/i.test(n);
const pubKey = key => getPublicKey({private_key: key}).public_key;
const ripemd160 = buffer => createHash('ripemd160').update(buffer).digest();
const secretByteLength = 32;
const sha256 = preimage => createHash('sha256').update(preimage).digest('hex');
const shortKey = hexPublicKey => hexPublicKey.slice(2);

/** Get swap script branches for a Taproot spend

  // A hash or secret is required
  // A private key or public key is required

  {
    [claim_private_key]: <Claim Private Key Hex String>
    [claim_public_key]: <Claim Compressed Public Key Hex String>
    [hash]: <Preimage Hash Hex String>
    [refund_private_key]: <Refund Private Key Hex String>
    [refund_public_key]: <Refund Compressed Public Key Hex String>
    [secret]: <Preimage Hex String>
    timeout: <CLTV Timeout Height Number>
  }

  @throws
  <Error> on a script generation error

  @returns
  {
    branches: [{
      script: <Hex Serialized Witness Script String>
    }]
    claim: <Claim Script Hex String>
    hash: <Swap Hash Hex String>
    refund: <Refund Script Hex String>
  }
*/
module.exports = args => {
  if (!args.claim_private_key && !args.claim_public_key) {
    throw new Error('ExpectedEitherPrivateKeyOrPublicKeyForSwapBranches');
  }

  if (!args.hash && !args.secret) {
    throw new Error('ExpectedEitherHashOrSecretForSwapScriptBranches');
  }

  if (!args.refund_private_key && !args.refund_public_key) {
    throw new Error('ExpectedRefundPublicOrPrivateKeyForSwapScriptBranches');
  }

  if (!args.timeout) {
    throw new Error('ExpectedSwapTimeoutExpirationCltvForSwapScriptBranches');
  }

  // Only a point on the curve has a private key that can sign for it
  const isValidKey = key => isKey(key) && isPointCompressed(hexAsBuffer(key));

  // A leaf with a key that is not 32 bytes takes any signature
  if (!!args.claim_public_key && !isValidKey(args.claim_public_key)) {
    throw new Error('ExpectedCompressedClaimPublicKeyForSwapScriptBranches');
  }

  // The script expects a preimage of the same size as the hash
  if (!!args.hash && !isHash(args.hash)) {
    throw new Error('ExpectedValidPreimageHashForSwapScriptBranches');
  }

  if (!!args.refund_public_key && !isValidKey(args.refund_public_key)) {
    throw new Error('ExpectedCompressedRefundPublicKeyForSwapScriptBranches');
  }

  // A secret that is not 32 bytes is not a preimage that the script takes
  if (!!args.secret && hexAsBuffer(args.secret).length !== secretByteLength) {
    throw new Error('ExpectedValidSecretForSwapScriptBranches');
  }

  const claimPrivKey = hexAsBuffer(args.claim_private_key);
  const hash = args.hash || sha256(hexAsBuffer(args.secret));
  const refundPrivKey = hexAsBuffer(args.refund_private_key);

  const swapHash = hexAsBuffer(hash);

  try {
    const cltv = encodeNumber(bip65Encode({blocks: args.timeout}));

    const claim = args.claim_public_key || pubKey(claimPrivKey);
    const refund = args.refund_public_key || pubKey(refundPrivKey);

    const claimElements = [
      hexAsBuffer(shortKey(claim)), OP_CHECKSIGVERIFY,
      OP_SIZE, encodeNumber(swapHash.length),
      OP_EQUALVERIFY,
      OP_HASH160, ripemd160(swapHash), OP_EQUALVERIFY,
      OP_1,
      OP_CHECKSEQUENCEVERIFY,
    ];

    const refundElements = [
      hexAsBuffer(shortKey(refund)), OP_CHECKSIGVERIFY,
      cltv, OP_CHECKLOCKTIMEVERIFY,
    ];

    const claimLeaf = scriptElementsAsScript({elements: claimElements});
    const refundLeaf = scriptElementsAsScript({elements: refundElements});

    return {
      hash,
      claim: claimLeaf.script,
      branches: [claimLeaf, refundLeaf],
      refund: refundLeaf.script,
    };
  } catch (err) {
    throw Error('FailedToComposeSwapScriptBranchElements');
  }
};
