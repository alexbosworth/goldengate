const asyncAuto = require('async/auto');
const asyncify = require('async/asyncify');
const {controlBlock} = require('p2tr');
const {idForTransaction} = require('@alexbosworth/blockchain');
const {outputScriptForAddress} = require('@alexbosworth/blockchain');
const {returnResult} = require('asyncjs-util');
const {signTransaction} = require('ln-service');
const {sizeOfTransaction} = require('@alexbosworth/blockchain');
const {v1HashToSign} = require('p2tr');

const {dustLimitForScript} = require('./../transactions');
const {encodeTransaction} = require('./../transactions');
const getSharedAddressKeys = require('./get_shared_address_keys');
const isValidRefundSignature = require('./is_valid_refund_signature');
const {names} = require('./../conf/networks');
const {sharedAddressScript} = require('./../script');

const asTx = components => encodeTransaction(components).transaction;
const {ceil} = Math;
const emptyScript = '';
const {isArray} = Array;
const isFeeRate = n => Number.isFinite(n) && n > 0;
const isHash = n => typeof n === 'string' && /^[0-9A-F]{64}$/i.test(n);
const {isInteger} = Number;
const isLocator = n => Number.isInteger(n) && n >= 0 && n <= 0x7fffffff;
const {isSafeInteger} = Number;
const lockTime = 0;
const maxLocktimeHeight = 499999999;
const maxTokens = 21e14;
const maxVout = 4294967295;
const outpoint = n => `${n.transaction_id}:${n.transaction_vout}`;
const placeholderSignature = Buffer.alloc(64).toString('hex');
const sighashDefault = 0;
const sumOf = utxos => utxos.reduce((sum, n) => sum + n.tokens, 0);
const txVersion = 2;
const xOnlyKey = key => key.slice(2);

/** Sign a refund of expired shared address utxos

  A utxo without a key family or key index is at the default shared address

  The fee rate has no maximum: the fee can be all of the tokens over the dust
  limit of the refund output

  {
    utxos: [{
      [key_family]: <Utxo Shared Address Client Key Family Number>
      [key_index]: <Utxo Shared Address Client Key Index Number>
      tokens: <Utxo Tokens Number>
      transaction_id: <Utxo Transaction Id Hex String>
      transaction_vout: <Utxo Transaction Output Index Number>
    }]
    [block_height]: <Timelock Block Height Number>
    expiry: <Shared Address Expiry Blocks Count Number>
    fee_tokens_per_vbyte: <Fee Tokens Per Virtual Byte Number>
    key_family: <Shared Address Client Key Family Number>
    key_index: <Shared Address Client Key Index Number>
    lnd: <Authenticated LND API Object>
    network: <Network Name String>
    service_public_key: <Shared Address Service Public Key Hex String>
    sweep_address: <Sweep Tokens to Address String>
  }

  @returns via cbk or Promise
  {
    id: <Refund Transaction Id Hex String>
    transaction: <Signed Refund Transaction Hex String>
  }
*/
module.exports = (args, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!isArray(args.utxos) || !args.utxos.length) {
          return cbk([400, 'ExpectedUtxosForSharedUtxosRefund']);
        }

        // A utxo has a transaction id, an output index and a value
        const isUtxo = utxo => {
          if (!utxo || !isHash(utxo.transaction_id)) {
            return false;
          }

          const vout = utxo.transaction_vout;

          if (!isInteger(vout) || vout < 0 || vout > maxVout) {
            return false;
          }

          return isSafeInteger(utxo.tokens) && utxo.tokens > 0;
        };

        if (!args.utxos.every(isUtxo)) {
          return cbk([400, 'ExpectedValidUtxosForSharedUtxosRefund']);
        }

        // A utxo can have its own shared address key
        const isKeyLocator = utxo => {
          if (utxo.key_family !== undefined && !isLocator(utxo.key_family)) {
            return false;
          }

          return utxo.key_index === undefined || isLocator(utxo.key_index);
        };

        if (!args.utxos.every(isKeyLocator)) {
          return cbk([400, 'ExpectedValidUtxoKeysForSharedUtxosRefund']);
        }

        if (sumOf(args.utxos) > maxTokens) {
          return cbk([400, 'ExpectedValidUtxosForSharedUtxosRefund']);
        }

        const outpoints = args.utxos.map(n => outpoint(n).toLowerCase());

        if (new Set(outpoints).size !== outpoints.length) {
          return cbk([400, 'UnexpectedDuplicateSharedUtxoToRefund']);
        }

        if (args.block_height !== undefined && !isInteger(args.block_height)) {
          return cbk([400, 'ExpectedTimelockHeightForSharedUtxosRefund']);
        }

        if (args.block_height < lockTime) {
          return cbk([400, 'ExpectedTimelockHeightForSharedUtxosRefund']);
        }

        if (args.block_height > maxLocktimeHeight) {
          return cbk([400, 'ExpectedTimelockHeightForSharedUtxosRefund']);
        }

        if (!isInteger(args.expiry) || args.expiry < 1) {
          return cbk([400, 'ExpectedExpiryForSharedUtxosRefund']);
        }

        if (!isFeeRate(args.fee_tokens_per_vbyte)) {
          return cbk([400, 'ExpectedFeeRateForSharedUtxosRefund']);
        }

        if (!isLocator(args.key_family)) {
          return cbk([400, 'ExpectedKeyFamilyForSharedUtxosRefund']);
        }

        if (!isLocator(args.key_index)) {
          return cbk([400, 'ExpectedKeyIndexForSharedUtxosRefund']);
        }

        if (!args.lnd) {
          return cbk([400, 'ExpectedAuthenticatedLndForSharedUtxosRefund']);
        }

        if (!args.network || !names[args.network]) {
          return cbk([400, 'ExpectedKnownNetworkForSharedUtxosRefund']);
        }

        if (!args.service_public_key) {
          return cbk([400, 'ExpectedServiceKeyForSharedUtxosRefund']);
        }

        if (!args.sweep_address) {
          return cbk([400, 'ExpectedSweepAddressForSharedUtxosRefund']);
        }

        return cbk();
      },

      // Get the shared address client public keys of the utxos
      getKeys: ['validate', ({}, cbk) => {
        return getSharedAddressKeys({
          key_family: args.key_family,
          key_index: args.key_index,
          lnd: args.lnd,
          utxos: args.utxos,
        },
        cbk);
      }],

      // Get the output script that the utxos are refunded to
      sweepScript: ['validate', asyncify(({}) => {
        try {
          const {script} = outputScriptForAddress({
            address: args.sweep_address,
            network: args.network,
          });

          return script;
        } catch (err) {
          throw [400, 'ExpectedValidSweepAddressForSharedUtxosRefund'];
        }
      })],

      // Derive the shared addresses that the utxos were sent to
      derived: ['getKeys', asyncify(({getKeys}) => {
        // Derive the shared address of a client key
        const derive = key => sharedAddressScript({
          client_public_key: key,
          expiry: args.expiry,
          network: args.network,
          server_public_key: args.service_public_key,
        });

        // The control block proves the timeout path is in the address
        const blockFor = address => controlBlock({
          external_key: address.external_key,
          internal_key: address.internal_key,
          leaf_script: address.timeout_script,
          script_branches: address.script_branches,
        });

        try {
          const addresses = getKeys.utxos.map(n => derive(n.public_key));

          const blocks = addresses.map(n => blockFor(n));

          return {addresses, blocks};
        } catch (err) {
          throw [400, 'FailedToDeriveSharedAddressToRefund', {err}];
        }
      })],

      // The timeout path of the shared address of every utxo
      address: ['derived', 'getKeys', ({derived, getKeys}, cbk) => {
        return cbk(null, derived.addresses.map((address, i) => ({
          block: derived.blocks[i].block,
          key_family: getKeys.utxos[i].key_family,
          key_index: getKeys.utxos[i].key_index,
          output_script: address.output_script,
          signing_key: xOnlyKey(getKeys.utxos[i].public_key),
          timeout_script: address.timeout_script,
        })));
      }],

      // Make the unsigned refund transaction
      unsigned: ['address', 'sweepScript', ({address, sweepScript}, cbk) => {
        // A timelock height holds the refund back until a later block
        const locktime = args.block_height || lockTime;
        const total = sumOf(args.utxos);

        // Utxos are spent through the timeout path after the expiry
        const inputs = args.utxos.map(utxo => ({
          id: utxo.transaction_id,
          script: emptyScript,
          sequence: args.expiry,
          vout: utxo.transaction_vout,
        }));

        // Every utxo is spent through the timeout path of its own address
        const witnesses = address.map(n => [n.timeout_script, n.block]);

        // Timeout path witnesses have a fixed size so the fee is exact
        const dummyInputs = inputs.map((input, vin) => ({
          ...input,
          witness: [placeholderSignature].concat(witnesses[vin]),
        }));

        const {vsize} = sizeOfTransaction({
          transaction: asTx({
            locktime,
            inputs: dummyInputs,
            outputs: [{script: sweepScript, tokens: total}],
            version: txVersion,
          }),
        });

        const fee = ceil(args.fee_tokens_per_vbyte * vsize);

        const dust = dustLimitForScript({script: sweepScript}).tokens;

        // The refund output has to be relayed, so it cannot be dust
        if (total - fee < dust) {
          return cbk([400, 'ExpectedMoreTokensForSharedUtxosRefund', {fee}]);
        }

        const outputs = [{script: sweepScript, tokens: total - fee}];

        return cbk(null, {
          inputs,
          locktime,
          outputs,
          witnesses,
          spends: args.utxos.map((utxo, vin) => ({
            script: address[vin].output_script,
            tokens: utxo.tokens,
          })),
          transaction: asTx({
            inputs,
            locktime,
            outputs,
            version: txVersion,
          }),
        });
      }],

      // Sign the utxo spends with the shared address client keys
      sign: ['address', 'unsigned', ({address, unsigned}, cbk) => {
        return signTransaction({
          inputs: args.utxos.map((utxo, vin) => ({
            vin,
            key_family: address[vin].key_family,
            key_index: address[vin].key_index,
            output_script: address[vin].output_script,
            output_tokens: utxo.tokens,
            sighash: sighashDefault,
            witness_script: address[vin].timeout_script,
          })),
          lnd: args.lnd,
          transaction: unsigned.transaction,
        },
        cbk);
      }],

      // Get the hashes that the utxo spend signatures commit to
      hashes: ['address', 'unsigned', ({address, unsigned}, cbk) => {
        const hashes = unsigned.inputs.map((input, vin) => {
          const {hash} = v1HashToSign({
            vin,
            leaf: {script: address[vin].timeout_script},
            sighash: sighashDefault,
            spends: unsigned.spends,
            transaction: unsigned.transaction,
          });

          return hash;
        });

        return cbk(null, hashes);
      }],

      // Make sure that the signatures can spend the timeout path
      signatures: [
        'address',
        'hashes',
        'sign',
        ({address, hashes, sign}, cbk) =>
      {
        const {signatures} = sign;

        if (signatures.length !== args.utxos.length) {
          return cbk([503, 'ExpectedSignatureForEveryUtxoToRefund']);
        }

        const isValid = (signature, vin) => isValidRefundSignature({
          signature,
          hash: hashes[vin],
          key: address[vin].signing_key,
        });

        if (!signatures.every(isValid)) {
          return cbk([503, 'ExpectedValidSignatureForSharedUtxoRefund']);
        }

        return cbk(null, signatures);
      }],

      // Add the timeout path witnesses to the refund transaction
      refund: ['signatures', 'unsigned', ({signatures, unsigned}, cbk) => {
        const {transaction} = encodeTransaction({
          inputs: unsigned.inputs.map((input, vin) => ({
            ...input,
            witness: [signatures[vin]].concat(unsigned.witnesses[vin]),
          })),
          locktime: unsigned.locktime,
          outputs: unsigned.outputs,
          version: txVersion,
        });

        return cbk(null, {
          transaction,
          id: idForTransaction({transaction}).id,
        });
      }],
    },
    returnResult({reject, resolve, of: 'refund'}, cbk));
  });
};
