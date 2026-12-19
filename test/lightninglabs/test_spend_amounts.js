const {deepEqual} = require('node:assert').strict;
const test = require('node:test');

const method = require('./../../lightninglabs/spend_amounts');

// Spend amounts with change that is dust below 330 tokens
const amounts = {change_dust: 330, fee: 100, fee_with_change: 150, total: 1e4};

const tests = [
  {
    args: {change_dust: 330, fee: 100, fee_with_change: 150, total: 10000},
    description: 'Without tokens everything less the fee is spent',
    expected: {change: 0, spend: 9900},
  },
  {
    args: {...amounts, tokens: 5000},
    description: 'Excess tokens come back as change',
    expected: {change: 4850, spend: 5000},
  },
  {
    args: {...amounts, tokens: 9600},
    description: 'Excess tokens that would be dust change go to miners',
    expected: {change: 0, spend: 9600},
  },
  {
    args: {...amounts, tokens: 9400},
    description: 'Change that is not dust for a taproot output is change',
    expected: {change: 450, spend: 9400},
  },
  {
    args: {...amounts, change_dust: 546, tokens: 9400},
    description: 'Change that is dust for its output script goes to miners',
    expected: {change: 0, spend: 9400},
  },
  {
    args: {...amounts, tokens: 9950},
    description: 'Utxos that cannot pay for the tokens have no amounts',
    expected: {},
  },
];

tests.forEach(({args, description, expected}) => {
  return test(description, (t, end) => {
    deepEqual(method(args), expected, 'Got expected amounts');

    return end();
  });
});
