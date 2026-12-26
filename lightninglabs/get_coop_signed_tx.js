const asyncAuto = require('async/auto');
const asyncify = require('async/asyncify');
const {beginGroupSigningSession} = require('ln-service');
const {componentsOfTransaction} = require('@alexbosworth/blockchain');
const {endGroupSigningSession} = require('ln-service');
const {returnResult} = require('asyncjs-util');
const {updateGroupSigningSession} = require('ln-service');

const {encodeTransaction} = require('./../transactions');
const {protocolVersion} = require('./conf/swap_service');
const {taprootCoopPsbt} = require('./../taproot');

const bufferAsHex = buffer => buffer.toString('hex');
const hexAsBuffer = hex => Buffer.from(hex, 'hex');
const {isArray} = Array;
const {isBuffer} = Buffer;
const noAuthMetadata = {get: () => [String()]};

/** Get a cooperative signed sweep transaction for a Taproot MuSig2 sweep

  The fee rate has no maximum: a fee that would leave less than 1,092 tokens
  reduces the sweep output to 1,092 tokens and pays the rest as the fee

  {
    fee_tokens_per_vbyte: <Chain Fee Tokens Per VByte Number>
    funding_hash: <Funding Request Hash Hex String>
    funding_payment: <Funding Request Payment Nonce Hex String>
    key_family: <Signing Key Family Number>
    key_index: <Signing Key Family Number>
    lnd: <Authenticated LND API Object>
    [metadata]: <Authentication Metadata Object>
    network: <Network Name String>
    output_script: <Output Script Hex String>
    public_keys: [<Top Level Public Key Hex String>]
    root_hash: <Root Script Hash Hex String>
    script_branches: [{
      script: <Leaf Script Hex String>
    }]
    [sends]: [{
      address: <Delivery Address String>
      tokens: <Send Tokens Number>
    }]
    service: <Swap Service Object>
    sweep_address: <Sweep Tokens to Address String>
    tokens: <UTXO Tokens Number>
    transaction_id: <UTXO Transaction Id Hex String>
    transaction_vout: <UTXO Transaction Vout Number>
  }

  @returns via cbk or Promise
  {
    transaction: <Signed Transaction Hex String>
  }
*/
module.exports = (args, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!args.fee_tokens_per_vbyte) {
          return cbk([400, 'ExpectedChainFeeRateToGetCoopSignedTransaction']);
        }

        if (!args.funding_hash) {
          return cbk([400, 'ExpectedFundingPreimageHashToGetCoopSignedTx']);
        }

        if (!args.funding_payment) {
          return cbk([400, 'ExpectedPaymentNonceToGetCoopSignedTransaction']);
        }

        if (args.key_family === undefined) {
          return cbk([400, 'ExpectedKeyFamilyToGetCoopSignedTransaction']);
        }

        if (args.key_index === undefined) {
          return cbk([400, 'ExpectedKeyIndexToGetCoopSignedTransaction']);
        }

        if (!args.lnd) {
          return cbk([400, 'ExpectedAuthenticatedLndToGetCoopSignedTx']);
        }

        if (!args.network) {
          return cbk([400, 'ExpectedNetworkNameToGetCoopSignedTransaction']);
        }

        if (!args.output_script) {
          return cbk([400, 'ExpectedOutputScriptToGetCoopSignedTransaction']);
        }

        if (!isArray(args.public_keys)) {
          return cbk([400, 'ExpectedArrayOfPublicKeysToGetCoopSignedTx']);
        }

        if (!args.root_hash) {
          return cbk([400, 'ExpectedRootHashToGetCoopSignedTx']);
        }

        if (!isArray(args.script_branches)) {
          return cbk([400, 'ExpectedArrayOfBranchesToGetCoopSignedTx']);
        }

        if (!args.service || !args.service.muSig2SignSweep) {
          return cbk([400, 'ExpectedSwapServiceToGetCoopSignedTransaction']);
        }

        if (!args.sweep_address) {
          return cbk([400, 'ExpectedSweepAddressToGetCoopSignedTx']);
        }

        if (!args.tokens) {
          return cbk([400, 'ExpectedSweepTokensToGetCoopSignedTx']);
        }

        if (!args.transaction_id) {
          return cbk([400, 'ExpectedTransactionIdToGetCoopSignedTx']);
        }

        if (args.transaction_vout === undefined) {
          return cbk([400, 'ExpectedTransactionOutputIndexToGetCoopSignedTx']);
        }

        return cbk();
      },

      // Assemble the PSBT to submit to the server
      unsigned: ['validate', asyncify(({}) => {
        try {
          const {hash, psbt, transaction} = taprootCoopPsbt({
            fee_tokens_per_vbyte: args.fee_tokens_per_vbyte,
            network: args.network,
            output_script: args.output_script,
            script_branches: args.script_branches,
            sends: args.sends,
            sweep_address: args.sweep_address,
            tokens: args.tokens,
            transaction_id: args.transaction_id,
            transaction_vout: args.transaction_vout,
          });

          return {hash, psbt, transaction};
        } catch (err) {
          throw [400, err.message];
        }
      })],

      // Start a group signing session, only when there is a sweep to sign
      begin: ['unsigned', ({}, cbk) => {
        return beginGroupSigningSession({
          lnd: args.lnd,
          key_family: args.key_family,
          key_index: args.key_index,
          public_keys: args.public_keys,
          root_hash: args.root_hash,
        },
        cbk);
      }],

      // Request the partial signature from the server
      request: ['begin', 'unsigned', ({begin, unsigned}, cbk) => {
        // The open signing session is ended when the request fails
        const fail = (...error) => {
          return endGroupSigningSession({id: begin.id, lnd: args.lnd}, () => {
            return cbk(error);
          });
        };

        // A request without metadata is sent without authentication
        const metadata = args.metadata || noAuthMetadata;

        return args.service.muSig2SignSweep({
          nonce: hexAsBuffer(begin.nonce),
          payment_address: hexAsBuffer(args.funding_payment),
          protocol_version: protocolVersion,
          swap_hash: hexAsBuffer(args.funding_hash),
          sweep_tx_psbt: hexAsBuffer(unsigned.psbt),
        },
        metadata,
        (err, res) => {
          if (!!err) {
            return fail(503, 'UnexpectedErrorGettingCoopSignedTx', {err});
          }

          if (!res) {
            return fail(503, 'ExpectedResponseForCoopSignTxRequest');
          }

          if (!isBuffer(res.nonce)) {
            return fail(503, 'ExpectedCoopSignNonceInCoopSignResponse');
          }

          if (!isBuffer(res.partial_signature)) {
            return fail(503, 'ExpectedCoopPartialSigInCoopSignResponse');
          }

          return cbk(null, {
            nonce: bufferAsHex(res.nonce),
            signature: bufferAsHex(res.partial_signature),
          });
        });
      }],

      // Update the group signing session with the partial signature
      update: [
        'begin',
        'request',
        'unsigned',
        ({begin, request, unsigned}, cbk) =>
      {
        return updateGroupSigningSession({
          hash: unsigned.hash,
          id: begin.id,
          lnd: args.lnd,
          nonces: [request.nonce],
        },
        (err, res) => {
          // Exit early when the sweep is signed, the session stays open
          if (!err) {
            return cbk(null, res);
          }

          // A failure to clean up the session is not an error
          return endGroupSigningSession({id: begin.id, lnd: args.lnd}, () => {
            return cbk(err);
          });
        });
      }],

      // End the group signing session to get a joint signature
      end: ['begin', 'request', 'update', ({begin, request, update}, cbk) => {
        return endGroupSigningSession({
          id: begin.id,
          lnd: args.lnd,
          signatures: [request.signature],
        },
        (err, res) => {
          // Exit early when the signatures are combined, the session is over
          if (!err) {
            return cbk(null, res);
          }

          // A session with signatures that do not combine is still open
          return endGroupSigningSession({id: begin.id, lnd: args.lnd}, () => {
            return cbk(err);
          });
        });
      }],

      // Assemble the signed sweep
      signed: ['end', 'unsigned', ({end, unsigned}, cbk) => {
        const tx = componentsOfTransaction({
          transaction: unsigned.transaction,
        });

        // Attach the joint signature witnesses to the transaction
        const {transaction} = encodeTransaction({
          inputs: tx.inputs.map(input => ({
            id: input.id,
            script: input.script,
            sequence: input.sequence,
            vout: input.vout,
            witness: [end.signature],
          })),
          locktime: tx.locktime,
          outputs: tx.outputs,
          version: tx.version,
        });

        return cbk(null, {transaction});
      }],
    },
    returnResult({reject, resolve, of: 'signed'}, cbk));
  });
};
