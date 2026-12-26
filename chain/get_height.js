const asyncAuto = require('async/auto');
const asyncReflect = require('async/reflect');
const {getWalletInfo} = require('ln-service');
const {returnResult} = require('asyncjs-util');

const {getHeightFromBlockstream} = require('./../blockstream');

const {max} = Math;

/** Get the chain tip height

  The request function is used when lnd has no height or is still syncing

  {
    [lnd]: <Authenticated LND gRPC API Object>
    [network]: <Network Name String>
    [request]: <Request Function>a
  }

  @returns via cbk or Promise
  {
    height: <Chain Tip Block Height Number>
  }
*/
module.exports = ({lnd, network, request}, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!lnd && !request) {
          return cbk([400, 'ExpectedLndOrRequestToGetChainHeight']);
        }

        if (!!request && !network) {
          return cbk([400, 'ExpectedNetworkWhenUsingRequestToGetChainHeight']);
        }

        return cbk();
      },

      // Get wallet info, a failure is held on to
      getLndTip: ['validate', asyncReflect(({}, cbk) => {
        // Exit early when there is no lnd to ask
        if (!lnd) {
          return cbk();
        }

        return getWalletInfo({lnd}, cbk);
      })],

      // Get blockstream height when lnd has no height or is still syncing
      getBlockstreamTip: ['getLndTip', ({getLndTip}, cbk) => {
        const info = getLndTip.value || {};

        // Exit early when lnd is at the chain tip, Blockstream is not asked
        if (!!info.is_synced_to_chain) {
          return cbk();
        }

        // Exit early when there is no request function to ask Blockstream
        if (!request) {
          return cbk();
        }

        return getHeightFromBlockstream({network, request}, cbk);
      }],

      // Chain tip height
      tip: [
        'getBlockstreamTip',
        'getLndTip',
        ({getBlockstreamTip, getLndTip}, cbk) =>
      {
        // Exit early when lnd failed and there is no other height
        if (!getBlockstreamTip && !!getLndTip.error) {
          return cbk(getLndTip.error);
        }

        const info = getLndTip.value || {};

        // Exit early when lnd is the only source of the height
        if (!getBlockstreamTip) {
          return cbk(null, {height: info.current_block_height});
        }

        // An lnd that is still syncing can be ahead of Blockstream
        const lndHeight = info.current_block_height || Number();

        return cbk(null, {height: max(getBlockstreamTip.height, lndHeight)});
      }],
    },
    returnResult({reject, resolve, of: 'tip'}, cbk));
  });
};
