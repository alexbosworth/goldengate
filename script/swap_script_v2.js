const {createHash} = require('crypto');

const bip65Encode = require('bip65').encode;
const {hashForP2pkh} = require('@alexbosworth/blockchain');
const {isPointCompressed} = require('tiny-secp256k1');
const {OP_1} = require('bitcoin-ops');
const {OP_CHECKLOCKTIMEVERIFY} = require('bitcoin-ops');
const {OP_CHECKSEQUENCEVERIFY} = require('bitcoin-ops');
const {OP_CHECKSIG} = require('bitcoin-ops');
const {OP_CHECKSIGVERIFY} = require('bitcoin-ops');
const {OP_DUP} = require('bitcoin-ops');
const {OP_ELSE} = require('bitcoin-ops');
const {OP_ENDIF} = require('bitcoin-ops');
const {OP_EQUALVERIFY} = require('bitcoin-ops');
const {OP_HASH160} = require('bitcoin-ops');
const {OP_NOTIF} = require('bitcoin-ops');
const {OP_SIZE} = require('bitcoin-ops');
const {scriptElementsAsScript} = require('@alexbosworth/blockchain');

const encodeScriptNumber = require('./encode_script_number');
const getPublicKey = require('./get_public_key');

const encodeNumber = number => encodeScriptNumber({number}).encoded;
const hash160 = key => hashForP2pkh({key}).hash;
const hexAsBuffer = hex => Buffer.from(hex, 'hex');
const isHash = n => typeof n === 'string' && /^[0-9A-F]{64}$/i.test(n);
const isKey = n => typeof n === 'string' && /^0[2-3][0-9A-F]{64}$/i.test(n);
const pubKey = key => getPublicKey({private_key: key}).public_key;
const ripemd160 = buffer => createHash('ripemd160').update(buffer).digest();
const secretByteLength = 32;
const sha256 = preimage => createHash('sha256').update(preimage).digest('hex');

/** Get swap v2 redeem script / witness program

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
    script: <Hex Serialized Witness Script String>
  }
*/
module.exports = args => {
  if (!args.claim_private_key && !args.claim_public_key) {
    throw new Error('ExpectedEitherPrivateKeyOrPublicKeyForSwapScript');
  }

  if (!args.hash && !args.secret) {
    throw new Error('ExpectedEitherHashOrSecretForSwapScript');
  }

  if (!args.refund_private_key && !args.refund_public_key) {
    throw new Error('ExpectedRefundPublicOrPrivateKeyForSwapScript');
  }

  if (!args.timeout) {
    throw new Error('ExpectedSwapTimeoutExpirationCltvForSwapScript');
  }

  // Only a point on the curve has a private key that can sign for it
  const isValidKey = key => isKey(key) && isPointCompressed(hexAsBuffer(key));

  // Only compressed public keys are standard in witness scripts
  if (!!args.claim_public_key && !isValidKey(args.claim_public_key)) {
    throw new Error('ExpectedCompressedClaimPublicKeyForSwapScript');
  }

  // The script expects a preimage of the same size as the hash
  if (!!args.hash && !isHash(args.hash)) {
    throw new Error('ExpectedValidPreimageHashForSwapScript');
  }

  if (!!args.refund_public_key && !isValidKey(args.refund_public_key)) {
    throw new Error('ExpectedCompressedRefundPublicKeyForSwapScript');
  }

  // A secret that is not 32 bytes is not a preimage that the script takes
  if (!!args.secret && hexAsBuffer(args.secret).length !== secretByteLength) {
    throw new Error('ExpectedValidSecretForSwapScript');
  }

  const claimPrivKey = args.claim_private_key;
  const hash = args.hash || sha256(hexAsBuffer(args.secret));
  const refundPrivKey = args.refund_private_key;

  const swapHash = hexAsBuffer(hash);

  try {
    const cltv = encodeNumber(bip65Encode({blocks: args.timeout}));

    const claim = args.claim_public_key || pubKey(claimPrivKey);
    const refund = args.refund_public_key || pubKey(refundPrivKey);

    const elements = [
      hexAsBuffer(claim), OP_CHECKSIG,
      OP_NOTIF,
        OP_DUP, OP_HASH160, hash160(hexAsBuffer(refund)),
        OP_EQUALVERIFY,
        OP_CHECKSIGVERIFY,
        cltv, OP_CHECKLOCKTIMEVERIFY,
      OP_ELSE,
        OP_SIZE, encodeNumber(swapHash.length),
        OP_EQUALVERIFY,
        OP_HASH160, ripemd160(swapHash), OP_EQUALVERIFY,
        OP_1,
        OP_CHECKSEQUENCEVERIFY,
      OP_ENDIF,
    ];

    const {script} = scriptElementsAsScript({elements});

    return {script};
  } catch (err) {
    throw Error('FailedToComposeSwapScriptElements');
  }
};
