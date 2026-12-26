const {equal} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {makeLnd} = require('mock-lnd');
const {makeRpcError} = require('mock-lnd');

const {getChainFeeRate} = require('./../../chain');

// A fake LND where the fee estimate fails
const failingLnd = () => makeLnd({
  failures: [{details: 'err', method: 'estimateFee', type: 'wallet'}],
});

// A fake request that answers with a fee rate for the fee estimates
const feeRequest = rate => {
  return ({}, cbk) => cbk(null, {statusCode: 200}, {'6': rate});
};

// A fake LND that gives a fee estimate that is not a number
const invalidRateLnd = () => {
  const lnd = makeLnd({});

  lnd.wallet.estimateFee = ({}, cbk) => cbk(null, {sat_per_kw: 'rate'});

  return lnd;
};

const tests = [
  {
    args: {},
    description: 'A confirmation target is required',
    error: [400, 'ExpectedConfirmationTargetToGetChainFeeRate'],
  },
  {
    args: {confirmation_target: 1},
    description: 'A request method is required',
    error: [400, 'ExpectedRequestFunctionOrLndObjToGetChainFeeRate'],
  },
  {
    args: {confirmation_target: 1, request: ({}, cbk) => cbk()},
    description: 'A network is required',
    error: [400, 'ExpectedNetworkToGetChainFeeRate'],
  },
  {
    args: {
      confirmation_target: 7,
      network: 'btctestnet',
      request: ({}, cbk) => cbk(null, {statusCode: 200}, {'6': 5}),
    },
    description: 'Get chain fee rate from Blockstream',
    expected: 5,
  },
  {
    args: {
      confirmation_target: 7,
      network: 'btctestnet',
      request: ({}, cbk) => cbk(null, {statusCode: 200}, {'6': 'rate'}),
    },
    description: 'A valid fee rate is expected from Blockstream',
    error: [503, 'ExpectedValidChainFeeRateEstimate'],
  },
  {
    args: {
      confirmation_target: 6,
      lnd: makeLnd({chain: {fee_tokens_per_vbyte: 5}}),
    },
    description: 'Get chain fee rate from lnd',
    expected: 5,
  },
  {
    args: {
      confirmation_target: 6,
      lnd: makeLnd({chain: {fee_tokens_per_vbyte: 5}}),
      network: 'btctestnet',
      request: feeRequest(9),
    },
    description: 'The lnd fee rate is used ahead of the Blockstream fee rate',
    expected: 5,
  },
  {
    args: {
      confirmation_target: 6,
      lnd: makeLnd({chain: {fee_tokens_per_vbyte: 5}}),
      network: 'btctestnet',
      request: ({}, cbk) => cbk('err'),
    },
    description: 'A Blockstream failure is not an error with an lnd fee rate',
    expected: 5,
  },
  {
    args: {
      confirmation_target: 6,
      lnd: failingLnd(),
      network: 'btctestnet',
      request: feeRequest(9),
    },
    description: 'The Blockstream fee rate is used when lnd fails',
    expected: 9,
  },
  {
    args: {
      confirmation_target: 6,
      lnd: invalidRateLnd(),
      network: 'btctestnet',
      request: feeRequest(9),
    },
    description: 'The Blockstream fee rate is used for an invalid lnd rate',
    expected: 9,
  },
  {
    args: {confirmation_target: 6, lnd: failingLnd()},
    description: 'An lnd failure is returned without a request function',
    error: [
      503,
      'UnexpectedErrorGettingFeeFromLnd',
      {err: makeRpcError({details: 'err'})},
    ],
  },
  {
    args: {confirmation_target: 6, lnd: invalidRateLnd()},
    description: 'A valid fee rate is expected from lnd',
    error: [503, 'ExpectedValidChainFeeRateEstimate'],
  },
  {
    args: {
      confirmation_target: 6,
      lnd: failingLnd(),
      network: 'btctestnet',
      request: ({}, cbk) => cbk('err'),
    },
    description: 'A Blockstream failure is returned when lnd fails as well',
    error: [503, 'UnexpectedErrorGettingFeeEstimates', {err: 'err'}],
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(getChainFeeRate(args), error, 'Got expected error');
    } else {
      const rate = await getChainFeeRate(args);

      equal(rate.tokens_per_vbyte, expected, 'Got chain fee rate');
    }

    return;
  });
});
