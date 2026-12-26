const {equal} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {makeLnd} = require('mock-lnd');
const {makeRpcError} = require('mock-lnd');

const {getHeight} = require('./../../');

// A fake LND where getting the wallet info fails
const failingLnd = () => makeLnd({
  failures: [{details: 'err', method: 'getInfo', type: 'default'}],
});

// A fake LND that says it is synced to the chain at a height
const syncedLnd = height => {
  const lnd = makeLnd({chain: {height}});

  const {getInfo} = lnd.default;

  // A fake LND says that it is not synced, so its wallet info is changed
  lnd.default.getInfo = (args, cbk) => {
    return getInfo(args, (err, res) => {
      return cbk(err, {...res, synced_to_chain: true});
    });
  };

  return lnd;
};

// A fake request that answers with a chain tip height
const heightRequest = height => {
  return ({}, cbk) => cbk(null, {statusCode: 200}, height);
};

const tests = [
  {
    args: {},
    description: 'LND or request is required',
    error: [400, 'ExpectedLndOrRequestToGetChainHeight'],
  },
  {
    args: {request: ({}) => {}},
    description: 'Network is required when request is specified',
    error: [400, 'ExpectedNetworkWhenUsingRequestToGetChainHeight'],
  },
  {
    args: {
      network: 'btctestnet',
      request: ({url}, cbk) => {
        switch (url) {
          case 'https://blockstream.info/testnet/api/blocks/tip/height':
            return cbk(null, {statusCode: 200}, '100');

          default:
            return cbk(new Error('UnexpedtedUrlWhenTestingGetChainTipHeight'));
        }
      },
    },
    description: 'Get chain height',
    expected: {height: 100},
  },
  {
    args: {lnd: makeLnd({chain: {height: 800000}})},
    description: 'Get chain height via lnd',
    expected: {height: 800000},
  },
  {
    args: {
      lnd: syncedLnd(800000),
      network: 'btctestnet',
      request: heightRequest('900000'),
    },
    description: 'The lnd height is used ahead of the Blockstream height',
    expected: {height: 800000},
  },
  {
    args: {
      lnd: syncedLnd(800000),
      network: 'btctestnet',
      request: ({}, cbk) => cbk('err'),
    },
    description: 'Blockstream is not asked when lnd is synced to the chain',
    expected: {height: 800000},
  },
  {
    args: {
      lnd: makeLnd({chain: {height: 800000}}),
      network: 'btctestnet',
      request: heightRequest('900000'),
    },
    description: 'The Blockstream height is used when lnd is still syncing',
    expected: {height: 900000},
  },
  {
    args: {
      lnd: makeLnd({chain: {height: 800000}}),
      network: 'btctestnet',
      request: heightRequest('700000'),
    },
    description: 'The height of a syncing lnd is used when it is ahead',
    expected: {height: 800000},
  },
  {
    args: {
      lnd: makeLnd({chain: {height: 800000}}),
      network: 'btctestnet',
      request: ({}, cbk) => cbk('err'),
    },
    description: 'A Blockstream failure is returned when lnd is still syncing',
    error: [503, 'UnexpectedErrorGettingChainTipHeight', {err: 'err'}],
  },
  {
    args: {
      lnd: failingLnd(),
      network: 'btctestnet',
      request: heightRequest('100'),
    },
    description: 'The Blockstream height is used when lnd fails',
    expected: {height: 100},
  },
  {
    args: {lnd: failingLnd()},
    description: 'An lnd failure is returned without a request function',
    error: [503, 'GetWalletInfoErr', {err: makeRpcError({details: 'err'})}],
  },
  {
    args: {
      lnd: failingLnd(),
      network: 'btctestnet',
      request: ({}, cbk) => cbk('err'),
    },
    description: 'A Blockstream failure is returned when lnd fails as well',
    error: [503, 'UnexpectedErrorGettingChainTipHeight', {err: 'err'}],
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(getHeight(args), error, 'Got expected error');
    } else {
      const {height} = await getHeight(args);

      equal(height, expected.height, 'Got chain height');
    }

    return;
  });
});
