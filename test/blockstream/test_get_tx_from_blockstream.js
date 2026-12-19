const {equal} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {idForTransaction} = require('@alexbosworth/blockchain');
const {transactionFromComponents} = require('@alexbosworth/blockchain');

const {getTxFromBlockstream} = require('./../../blockstream');

const emptyTx = transactionFromComponents({
  inputs: [],
  locktime: 0,
  outputs: [],
  version: 1,
}).transaction;

// A transaction with megabytes of data, like a large inscription
const largeTx = transactionFromComponents({
  inputs: [],
  locktime: 0,
  outputs: [{script: '6a'.repeat(4e6), tokens: 0}],
  version: 1,
}).transaction;

const largeId = idForTransaction({transaction: largeTx}).id;

const requests = [];

const makeRequest = ({err, tx}) => {
  return ({}, cbk) => cbk(err, null, tx || emptyTx);
};

const makeArgs = overrides => {
  const args = {
    id: 'd21633ba23f70118185227be58a63527675641ad37967e2aa461559f577aec43',
    interval: 1,
    network: 'btc',
    request: makeRequest({}),
  };

  Object.keys(overrides).forEach(k => args[k] = overrides[k]);

  return args;
};

const tests = [
  {
    args: makeArgs({id: undefined}),
    description: 'An id is expected',
    error: [400, 'ExpectedTransactionIdToGetRawTransaction'],
  },
  {
    args: makeArgs({network: undefined}),
    description: 'A network is expected',
    error: [400, 'ExpectedNetworkNameToGetRawTransaction'],
  },
  {
    args: makeArgs({network: 'network'}),
    description: 'A known network is expected',
    error: [400, 'UnsupportedNetworkToGetRawTransaction'],
  },
  {
    args: makeArgs({request: undefined}),
    description: 'A request method is expected',
    error: [400, 'ExpectedRequestMethodToGetRawTrasaction'],
  },
  {
    args: makeArgs({request: makeRequest({err: 'err'})}),
    description: 'Errors are passed back',
    error: [503, 'FailedToGetRawTransaction', {err: 'err'}],
  },
  {
    args: makeArgs({request: makeRequest({tx: 'invalid_tx'})}),
    description: 'A hex transaction is expected',
    error: [503, 'ExpectedTransactionInResponse'],
  },
  {
    args: makeArgs({request: makeRequest({tx: `${emptyTx}0`})}),
    description: 'A transaction is expected to be whole bytes of hex',
    error: [503, 'ExpectedTransactionInResponse'],
  },
  {
    args: makeArgs({id: largeId, request: makeRequest({tx: largeTx})}),
    description: 'Got a raw transaction with megabytes of data',
    expected: {transaction: largeTx},
  },
  {
    args: makeArgs({
      interval: undefined,
      request: makeRequest({tx: '00'}),
      retries: 2,
    }),
    description: 'A valid transaction is expected',
    error: [503, 'ExpectedValidTransactionInResponse'],
  },
  {
    args: makeArgs({id: Buffer.alloc(32).toString('hex')}),
    description: 'A transaction with the requested id is expected',
    error: [503, 'ExpectedRawTransactionInResponse'],
  },
  {
    args: makeArgs({
      interval: undefined,
      retries: 2,
      request: ({}, cbk) => {
        requests.push({});

        // The first request fails, the retry gets the transaction
        if (requests.length === 1) {
          return cbk('err');
        }

        return cbk(null, null, emptyTx);
      },
    }),
    description: 'A failed request is retried',
    expected: {transaction: '01000000000000000000'},
  },
  {
    args: makeArgs({}),
    description: 'Got raw transaction',
    expected: {transaction: '01000000000000000000'},
  },
  {
    args: makeArgs({interval: undefined}),
    description: 'Got raw transaction with no retry interval',
    expected: {transaction: '01000000000000000000'},
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(getTxFromBlockstream(args), error, 'Got expected error');
    } else {
      const {transaction} = await getTxFromBlockstream(args);

      equal(transaction, expected.transaction, 'Got expected transaction');
    }

    return;
  });
});
