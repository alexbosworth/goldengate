const asyncAuto = require('async/auto');
const asyncify = require('async/asyncify');
const asyncMapSeries = require('async/mapSeries');
const {componentsOfTransaction} = require('@alexbosworth/blockchain');
const {decodePsbt} = require('psbt');
const {getInvoice} = require('ln-service');
const {idForTransaction} = require('@alexbosworth/blockchain');
const {returnResult} = require('asyncjs-util');
const {v1HashToSign} = require('p2tr');

const getSharedAddressKeys = require('./get_shared_address_keys');
const partialSignSharedAddress = require('./partial_sign_shared_address');
const {sharedAddressScript} = require('./../script');

const asOutpoint = n => ({transaction_id: n.id, transaction_vout: n.vout});
const flatten = arr => [].concat(...arr);
const hexAsBuffer = hex => Buffer.from(hex, 'hex');
const {isArray} = Array;
const isBelow = (a, b) => BigInt(a) < BigInt(b);
const isChange = (n, m) => n.script === m.script && n.tokens === m.tokens;
const isHash = n => typeof n === 'string' && /^[0-9A-F]{64}$/i.test(n);
const isHex = n => typeof n === 'string' && /^[0-9A-F]+$/i.test(n);
const {isInteger} = Number;
const isLocator = n => Number.isInteger(n) && n >= 0 && n <= 0x7fffffff;
const isNonce = n => typeof n === 'string' && /^[0-9A-F]{132}$/i.test(n);
const isP2tr = n => typeof n === 'string' && /^5120[0-9A-F]{64}$/i.test(n);
const {isSafeInteger} = Number;
const isSameHash = (a, b) => a.toLowerCase() === b.toLowerCase();
const isSameScript = (a, b) => a.toLowerCase() === b.toLowerCase();
const {keys} = Object;
const outpoint = n => `${n.transaction_id}:${n.transaction_vout}`;
const reversed = buffer => Buffer.from(buffer).reverse();
const sighashDefault = 0;
const sumOf = utxos => utxos.reduce((sum, n) => sum + n.tokens, 0);

/** Cosign the cooperative settlement of a swap in

  Pass every unsettled swap, a settlement can batch the utxos of many swaps

  The swap payment request has to be paid to `lnd` before it can be cosigned,
  defer cosigning an unpaid swap with `deferSwapInCoopSettlement`

  A swap utxo without a key family or key index is at the default shared
  address, and swap change without a change output script goes back to it

  {
    expiry: <Shared Address Expiry Blocks Count Number>
    id: <Swap Hash Hex String>
    key_family: <Shared Address Client Key Family Number>
    key_index: <Shared Address Client Key Index Number>
    lnd: <Authenticated LND API Object>
    metadata: <Authentication Metadata Object>
    network: <Network Name String>
    nonces: [{
      nonce: <Service MuSig2 Public Nonce Hex String>
      transaction_id: <Utxo Transaction Id Hex String>
      transaction_vout: <Utxo Transaction Output Index Number>
    }]
    prevouts: [{
      script: <Spending Output Script Hex String>
      tokens: <Spending Output Tokens Number>
      transaction_id: <Spending Transaction Id Hex String>
      transaction_vout: <Spending Transaction Output Index Number>
    }]
    psbt: <Settlement Transaction PSBT Hex String>
    service: <Swap Service Object>
    service_public_key: <Shared Address Service Public Key Hex String>
    swaps: [{
      [change_output_script]: <Change Shared Address Output Script Hex String>
      utxos: [{
        [key_family]: <Utxo Shared Address Client Key Family Number>
        [key_index]: <Utxo Shared Address Client Key Index Number>
        tokens: <Utxo Tokens Number>
        transaction_id: <Utxo Transaction Id Hex String>
        transaction_vout: <Utxo Transaction Output Index Number>
      }]
      id: <Swap Hash Hex String>
      tokens: <Swap Tokens Number>
    }]
  }

  @returns via cbk or Promise
  {
    transaction_id: <Settlement Transaction Id Hex String>
  }
*/
module.exports = (args, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!isInteger(args.expiry)) {
          return cbk([400, 'ExpectedSharedAddressExpiryToSignSettlement']);
        }

        if (!isHash(args.id)) {
          return cbk([400, 'ExpectedSwapHashToSignSettlement']);
        }

        if (!isLocator(args.key_family)) {
          return cbk([400, 'ExpectedKeyFamilyToSignSettlement']);
        }

        if (!isLocator(args.key_index)) {
          return cbk([400, 'ExpectedKeyIndexToSignSettlement']);
        }

        if (!args.lnd) {
          return cbk([400, 'ExpectedAuthenticatedLndToSignSettlement']);
        }

        if (!args.metadata) {
          return cbk([400, 'ExpectedAuthMetadataToSignSettlement']);
        }

        if (!args.network) {
          return cbk([400, 'ExpectedNetworkNameToSignSettlement']);
        }

        // An outpoint has a transaction id and an output index
        const isOutpoint = output => {
          if (!output || !isHash(output.transaction_id)) {
            return false;
          }

          const vout = output.transaction_vout;

          return isInteger(vout) && vout >= 0;
        };

        if (!isArray(args.nonces) || !args.nonces.length) {
          return cbk([400, 'ExpectedServiceNoncesToSignSettlement']);
        }

        const isNonceInfo = n => isOutpoint(n) && isNonce(n.nonce);

        if (!args.nonces.every(isNonceInfo)) {
          return cbk([400, 'ExpectedValidNoncesToSignSettlement']);
        }

        // A prevout is an outpoint with an output script and a value
        const isPrevout = prevout => {
          if (!isOutpoint(prevout) || !isHex(prevout.script)) {
            return false;
          }

          // Hex is two characters per byte
          if (!!(prevout.script.length % 2)) {
            return false;
          }

          return isSafeInteger(prevout.tokens) && prevout.tokens >= 0;
        };

        if (!isArray(args.prevouts) || !args.prevouts.every(isPrevout)) {
          return cbk([400, 'ExpectedPrevoutsToSignSettlement']);
        }

        if (!args.psbt) {
          return cbk([400, 'ExpectedPsbtToSignSettlement']);
        }

        if (!args.service || !args.service.pushStaticAddressSweeplessSigs) {
          return cbk([400, 'ExpectedServiceToSignSettlement']);
        }

        if (!args.service_public_key) {
          return cbk([400, 'ExpectedServiceKeyToSignSettlement']);
        }

        if (!isArray(args.swaps) || args.swaps.some(swap => !swap)) {
          return cbk([400, 'ExpectedSwapsToSignSettlement']);
        }

        // A utxo is an outpoint with a value and maybe its own address key
        const isUtxo = utxo => {
          if (!isOutpoint(utxo)) {
            return false;
          }

          if (utxo.key_family !== undefined && !isLocator(utxo.key_family)) {
            return false;
          }

          if (utxo.key_index !== undefined && !isLocator(utxo.key_index)) {
            return false;
          }

          return isSafeInteger(utxo.tokens) && utxo.tokens > 0;
        };

        // A swap has an id, tokens, and utxos that pay for the swap tokens
        const isSwap = swap => {
          if (!isHash(swap.id) || !isArray(swap.utxos)) {
            return false;
          }

          if (!isSafeInteger(swap.tokens) || swap.tokens <= 0) {
            return false;
          }

          const changeScript = swap.change_output_script;

          // Swap change can go to a shared address other than the default
          if (changeScript !== undefined && !isP2tr(changeScript)) {
            return false;
          }

          return swap.utxos.every(isUtxo) && swap.tokens <= sumOf(swap.utxos);
        };

        if (!args.swaps.every(isSwap)) {
          return cbk([400, 'ExpectedValidSwapsToSignSettlement']);
        }

        const ids = args.swaps.map(n => n.id.toLowerCase());

        if (new Set(ids).size !== ids.length) {
          return cbk([400, 'UnexpectedDuplicateSwapToSignSettlement']);
        }

        const utxos = flatten(args.swaps.map(n => n.utxos));

        const utxoIds = utxos.map(n => outpoint(n).toLowerCase());

        // A utxo can only belong to one swap
        if (new Set(utxoIds).size !== utxoIds.length) {
          return cbk([400, 'UnexpectedUtxoInMultipleSwapsToSignSettlement']);
        }

        if (!args.swaps.find(n => isSameHash(n.id, args.id))) {
          return cbk([400, 'ExpectedSwapForCoopSettlement']);
        }

        return cbk();
      },

      // Get the swap payment request to see if the swap is paid
      getInvoice: ['validate', ({}, cbk) => {
        return getInvoice({id: args.id, lnd: args.lnd}, cbk);
      }],

      // The swap utxos are only cosigned away once the swap is paid
      checkPaid: ['getInvoice', ({getInvoice}, cbk) => {
        // A payment pending its final settlement can still be reclaimed
        if (!getInvoice.is_confirmed) {
          return cbk([425, 'ExpectedPaidSwapToSignSettlement']);
        }

        const received = getInvoice.received_mtokens;

        // Only the settled payments are received
        if (isBelow(received, getInvoice.mtokens)) {
          return cbk([400, 'ExpectedFullSwapPaymentToSignSettlement']);
        }

        return cbk();
      }],

      // Get the shared address client public keys of the swap utxos
      getKeys: ['checkPaid', ({}, cbk) => {
        return getSharedAddressKeys({
          key_family: args.key_family,
          key_index: args.key_index,
          lnd: args.lnd,
          utxos: flatten(args.swaps.map(n => n.utxos)),
        },
        cbk);
      }],

      // Derive the shared addresses that the swap utxos were sent to
      derived: ['getKeys', asyncify(({getKeys}) => {
        // Derive the shared address of a client key
        const derive = key => sharedAddressScript({
          client_public_key: key,
          expiry: args.expiry,
          network: args.network,
          server_public_key: args.service_public_key,
        });

        try {
          return {
            address: derive(getKeys.public_key),
            utxos: getKeys.utxos.map(n => derive(n.public_key)),
          };
        } catch (err) {
          throw [400, 'FailedToDeriveSharedAddressToSignSettlement', {err}];
        }
      })],

      // The shared address of every swap utxo, keyed by outpoint
      address: ['derived', 'getKeys', ({derived, getKeys}, cbk) => {
        const utxos = flatten(args.swaps.map(n => n.utxos));

        const byUtxo = utxos.reduce((sum, utxo, i) => {
          sum[outpoint(utxo).toLowerCase()] = {
            key_family: getKeys.utxos[i].key_family,
            key_index: getKeys.utxos[i].key_index,
            output_script: derived.utxos[i].output_script,
            root_hash: derived.utxos[i].root_hash,
          };

          return sum;
        },
        {});

        const scripts = derived.utxos.map(n => n.output_script);

        // Swap change addresses are client addresses too
        const changes = args.swaps
          .map(n => n.change_output_script)
          .filter(n => !!n);

        const known = [derived.address.output_script, ...scripts, ...changes];

        return cbk(null, {
          output_script: derived.address.output_script,
          scripts: known.map(n => n.toLowerCase()),
          utxos: byUtxo,
        });
      }],

      // Get the unsigned sweep transaction out of the PSBT
      sweep: ['checkPaid', asyncify(({}) => {
        try {
          const decoded = decodePsbt({psbt: args.psbt});

          const transaction = decoded.unsigned_transaction;

          const tx = componentsOfTransaction({transaction});

          return {
            inputs: tx.inputs.map(asOutpoint),
            outputs: tx.outputs,
            transaction,
          };
        } catch (err) {
          throw [400, 'ExpectedValidPsbtToSignSettlement', {err}];
        }
      })],

      // Check every sweep input has a unique prevout
      outpoints: ['address', 'sweep', ({sweep}, cbk) => {
        // Inputs are unique since a PSBT cannot spend an outpoint twice
        const inputs = sweep.inputs.map(n => outpoint(n).toLowerCase());

        const prevouts = args.prevouts.map(n => outpoint(n).toLowerCase());

        if (new Set(prevouts).size !== prevouts.length) {
          return cbk([400, 'UnexpectedDuplicatePrevoutInCoopSettlement']);
        }

        // Every input needs its spent output to derive the hashes to sign
        if (inputs.length !== prevouts.length) {
          return cbk([400, 'ExpectedPrevoutForEveryInputInCoopSettlement']);
        }

        if (inputs.some(input => !prevouts.includes(input))) {
          return cbk([400, 'ExpectedPrevoutForEveryInputInCoopSettlement']);
        }

        return cbk(null, {inputs, prevouts});
      }],

      // Check the utxos to sign are swap utxos spent by the sweep
      signing: ['address', 'outpoints', ({address, outpoints}, cbk) => {
        const {inputs, prevouts} = outpoints;
        const swap = args.swaps.find(n => isSameHash(n.id, args.id));

        const swapUtxos = swap.utxos.map(n => outpoint(n).toLowerCase());
        const signing = args.nonces.map(n => outpoint(n).toLowerCase());

        if (new Set(signing).size !== signing.length) {
          return cbk([400, 'UnexpectedDuplicateUtxoInCoopSettlement']);
        }

        // Only utxos of the swap are signed in the sweep
        if (signing.some(id => !swapUtxos.includes(id))) {
          return cbk([400, 'UnexpectedUtxoToSignInCoopSettlement']);
        }

        if (signing.some(id => !inputs.includes(id))) {
          return cbk([400, 'ExpectedUtxoToSignInCoopSettlementInputs']);
        }

        // The utxos to sign have to spend the shared address utxos
        const isUtxoSpend = utxo => {
          const id = outpoint(utxo).toLowerCase();

          const prevout = args.prevouts[prevouts.indexOf(id)];

          if (!isSameScript(prevout.script, address.utxos[id].output_script)) {
            return false;
          }

          const known = swap.utxos[swapUtxos.indexOf(id)];

          return prevout.tokens === known.tokens;
        };

        if (!args.nonces.every(isUtxoSpend)) {
          return cbk([400, 'ExpectedSharedAddressSpendsInCoopSettlement']);
        }

        return cbk();
      }],

      // Check every swept utxo is known and its swap change is paid back
      change: [
        'address',
        'outpoints',
        'signing',
        'sweep',
        ({address, outpoints, sweep}, cbk) =>
      {
        const {inputs} = outpoints;

        // Every shared address utxo in the sweep has to belong to a swap
        const swapsByUtxo = args.swaps.reduce((sum, swap) => {
          swap.utxos.forEach(n => sum[outpoint(n).toLowerCase()] = swap);

          return sum;
        },
        {});

        const isUnknownUtxo = prevout => {
          // Hex case does not change the script
          if (!address.scripts.includes(prevout.script.toLowerCase())) {
            return false;
          }

          return !swapsByUtxo[outpoint(prevout).toLowerCase()];
        };

        if (args.prevouts.some(isUnknownUtxo)) {
          return cbk([400, 'UnexpectedUnknownUtxoInCoopSettlement']);
        }

        // Swaps with utxos in the sweep get change back to a shared address
        const sweptSwaps = inputs
          .map(n => swapsByUtxo[n])
          .filter(n => !!n)
          .filter((swap, i, swaps) => swaps.indexOf(swap) === i);

        // Change to the same shared address is paid in a single output
        const changes = sweptSwaps.reduce((sum, swap) => {
          const change = sumOf(swap.utxos) - swap.tokens;
          const changeTo = swap.change_output_script || address.output_script;

          const script = changeTo.toLowerCase();

          sum[script] = (sum[script] || 0) + change;

          return sum;
        },
        {});

        const missing = keys(changes).find(script => {
          const change = changes[script];

          // Exit early when there is no change to the address
          if (!change) {
            return false;
          }

          const output = {script, tokens: change};

          return !sweep.outputs.find(n => isChange(n, output));
        });

        if (!!missing) {
          const change = changes[missing];

          return cbk([400, 'ExpectedChangeToSharedAddress', {change}]);
        }

        return cbk();
      }],

      // Spends are the outputs spent by the inputs in input order
      spends: ['change', 'outpoints', ({outpoints}, cbk) => {
        const {inputs, prevouts} = outpoints;

        const spends = inputs.map(input => {
          const prevout = args.prevouts[prevouts.indexOf(input)];

          return {script: prevout.script, tokens: prevout.tokens};
        });

        return cbk(null, spends);
      }],

      // Partially sign the swap utxos in the sweep
      sign: [
        'address',
        'outpoints',
        'spends',
        'sweep',
        ({address, outpoints, spends, sweep}, cbk) =>
      {
        return asyncMapSeries(args.nonces, (utxo, cbk) => {
          const id = outpoint(utxo).toLowerCase();

          const {hash} = v1HashToSign({
            spends,
            sighash: sighashDefault,
            transaction: sweep.transaction,
            vin: outpoints.inputs.indexOf(id),
          });

          // The utxo is signed with the key of its shared address
          const shared = address.utxos[id];

          return partialSignSharedAddress({
            hash,
            key_family: shared.key_family,
            key_index: shared.key_index,
            lnd: args.lnd,
            nonce: utxo.nonce,
            output_script: shared.output_script,
            root_hash: shared.root_hash,
            service_public_key: args.service_public_key,
          },
          cbk);
        },
        cbk);
      }],

      // Push the signatures to the swap service
      push: ['sign', 'sweep', ({sign, sweep}, cbk) => {
        const {id} = idForTransaction({transaction: sweep.transaction});

        // Signing info is keyed by the utxo outpoint
        const info = args.nonces.reduce((sum, utxo, i) => {
          sum[outpoint(utxo).toLowerCase()] = {
            nonce: hexAsBuffer(sign[i].nonce),
            sig: hexAsBuffer(sign[i].signature),
          };

          return sum;
        },
        {});

        return args.service.pushStaticAddressSweeplessSigs({
          signing_info: info,
          swap_hash: hexAsBuffer(args.id),
          txid: reversed(hexAsBuffer(id)),
        },
        args.metadata,
        err => {
          if (!!err) {
            return cbk([503, 'UnexpectedErrorPushingSettlementSigs', {err}]);
          }

          return cbk(null, {transaction_id: id});
        });
      }],
    },
    returnResult({reject, resolve, of: 'push'}, cbk));
  });
};
