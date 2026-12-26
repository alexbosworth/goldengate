const {equal} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {getHeightFromBlockstream} = require('./../../blockstream');

const signetTipUrl = 'https://blockstream.info/signet/api/blocks/tip/height';

// Answer a request with a chain tip height
const respondWith = height => {
  return ({}, cbk) => cbk(null, {statusCode: 200}, height);
};

// Answer only a request for the chain tip height of signet
const signetRequest = ({url}, cbk) => {
  if (url !== signetTipUrl) {
    return cbk(null, {statusCode: 404});
  }

  return cbk(null, {statusCode: 200}, '2');
};

const makeArgs = override => {
  const args = {
    network: 'btctestnet',
    request: ({}, cbk) => cbk(null, {statusCode: 200}, '1'),
  };

  Object.keys(override).forEach(key => args[key] = override[key]);

  return args;
}

const tests = [
  {
    args: makeArgs({network: undefined}),
    description: 'A network name is required',
    error: [400, 'ExpectedKnownNetworkNameToGetChainTipHeight'],
  },
  {
    args: makeArgs({network: 'network'}),
    description: 'A known network name is required',
    error: [400, 'ExpectedKnownNetworkNameToGetChainTipHeight'],
  },
  {
    args: makeArgs({request: undefined}),
    description: 'A request method required',
    error: [400, 'ExpectedRequestFunctionToGetChainTipHeight'],
  },
  {
    args: makeArgs({request: ({}, cbk) => cbk('err')}),
    description: 'Errors from the server are passed back',
    error: [503, 'UnexpectedErrorGettingChainTipHeight', {err: 'err'}],
  },
  {
    args: makeArgs({request: ({}, cbk) => cbk()}),
    description: 'A server response is expected',
    error: [503, 'UnexpectedEmptyResponseGettingChainTipHeight'],
  },
  {
    args: makeArgs({request: ({}, cbk) => cbk(null, {})}),
    description: 'A server OK response is expected',
    error: [503, 'UnexpectedStatusCodeGettingChainTipHeight'],
  },
  {
    args: makeArgs({request: ({}, cbk) => cbk(null, {statusCode: 200})}),
    description: 'A height response is expected',
    error: [503, 'ExpectedHeightInGetChainTipHeightResponse'],
  },
  {
    args: makeArgs({request: ({}, cbk) => cbk(null, {statusCode: 200}, 'mm')}),
    description: 'A numeric height response is expected',
    error: [503, 'UnexpectedHeightValueInChainTipHeightResponse'],
  },
  {
    args: makeArgs({request: respondWith('1.5')}),
    description: 'A whole number height response is expected',
    error: [503, 'UnexpectedHeightValueInChainTipHeightResponse'],
  },
  {
    args: makeArgs({request: respondWith('-1')}),
    description: 'A height response that is not negative is expected',
    error: [503, 'UnexpectedHeightValueInChainTipHeightResponse'],
  },
  {
    args: makeArgs({request: respondWith('0')}),
    description: 'Get a height of zero from Blockstream',
    expected: {height: 0},
  },
  {
    args: makeArgs({}),
    description: 'Get height from Blockstream',
    expected: {height: 1},
  },
  {
    args: makeArgs({network: 'btcsignet', request: signetRequest}),
    description: 'Get the signet height from Blockstream',
    expected: {height: 2},
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(getHeightFromBlockstream(args), error, 'Got error');
    } else {
      const {height} = await getHeightFromBlockstream(args);

      equal(height, expected.height, 'Got blockstream height');
    }

    return;
  });
});
