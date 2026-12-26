const asyncAuto = require('async/auto');
const asyncReflect = require('async/reflect');
const {getChainFeeRate} = require('ln-service');
const {returnResult} = require('asyncjs-util');

const {getBlockstreamChainFeeRate} = require('./../blockstream');

const isRate = n => Number.isFinite(n) && n > 0;

/** Get chain fee rate

  The request function is only used when there is no fee rate from lnd

  A fee rate estimate has no maximum: check the fee rate before paying it

  {
    confirmation_target: <Confirmation Target Number>
    [lnd]: <Authenticated LND gRPC API Object>
    [network]: <Network Name String>
    [request]: <Request Function>
  }

  @returns via cbk
  {
    tokens_per_vbyte: <Tokens Per VByte Fee Number>
  }
*/
module.exports = (args, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!args.confirmation_target) {
          return cbk([400, 'ExpectedConfirmationTargetToGetChainFeeRate']);
        }

        if (!args.lnd && !args.request) {
          return cbk([400, 'ExpectedRequestFunctionOrLndObjToGetChainFeeRate']);
        }

        if (!args.network && !!args.request) {
          return cbk([400, 'ExpectedNetworkToGetChainFeeRate']);
        }

        return cbk();
      },

      // Get chain fee rate from lnd, a failure is held on to
      getLndFeeRate: ['validate', asyncReflect(({}, cbk) => {
        // Exit early when there is no lnd to ask
        if (!args.lnd) {
          return cbk();
        }

        return getChainFeeRate({
          confirmation_target: args.confirmation_target,
          lnd: args.lnd,
        },
        cbk);
      })],

      // Get chain fees from Blockstream when lnd has no valid fee rate
      getBlockstreamFeeRate: ['getLndFeeRate', ({getLndFeeRate}, cbk) => {
        const lndFeeRate = getLndFeeRate.value || {};

        // Exit early when lnd has a fee rate, Blockstream is not asked
        if (isRate(lndFeeRate.tokens_per_vbyte)) {
          return cbk();
        }

        // Exit early when there is no request function to ask Blockstream
        if (!args.request) {
          return cbk();
        }

        return getBlockstreamChainFeeRate({
          confirmation_target: args.confirmation_target,
          network: args.network,
          request: args.request,
        },
        cbk);
      }],

      // Tokens per vbyte
      tokens: [
        'getBlockstreamFeeRate',
        'getLndFeeRate',
        ({getBlockstreamFeeRate, getLndFeeRate}, cbk) =>
      {
        // Exit early when lnd failed and there is no other fee rate
        if (!getBlockstreamFeeRate && !!getLndFeeRate.error) {
          return cbk(getLndFeeRate.error);
        }

        const feeRate = getBlockstreamFeeRate || getLndFeeRate.value;

        // A fee rate from a chain data source is checked before it is used
        if (!isRate(feeRate.tokens_per_vbyte)) {
          return cbk([503, 'ExpectedValidChainFeeRateEstimate']);
        }

        return cbk(null, {tokens_per_vbyte: feeRate.tokens_per_vbyte});
      }],
    },
    returnResult({reject, resolve, of: 'tokens'}, cbk));
  });
};
