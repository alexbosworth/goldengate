const {deepEqual} = require('node:assert').strict;
const test = require('node:test');

const method = require('./../../transactions/dust_limit_for_script');

const hash20 = '00'.repeat(20);
const hash32 = '00'.repeat(32);

const tests = [
  {
    args: {script: `76a914${hash20}88ac`},
    description: 'Pay to public key hash dust limit',
    expected: {tokens: 546},
  },
  {
    args: {script: `a914${hash20}87`},
    description: 'Pay to script hash dust limit',
    expected: {tokens: 540},
  },
  {
    args: {script: `0014${hash20}`},
    description: 'Pay to witness public key hash dust limit',
    expected: {tokens: 294},
  },
  {
    args: {script: `0020${hash32}`},
    description: 'Pay to witness script hash dust limit',
    expected: {tokens: 330},
  },
  {
    args: {script: `5120${hash32}`},
    description: 'Pay to taproot dust limit',
    expected: {tokens: 330},
  },
  {
    args: {script: '51024e73'},
    description: 'A short witness program is a witness program',
    expected: {tokens: 240},
  },
  {
    args: {script: `5128${'00'.repeat(40)}`},
    description: 'A long witness program is a witness program',
    expected: {tokens: 354},
  },
  {
    args: {script: '510100'},
    description: 'A script shorter than a witness program is legacy',
    expected: {tokens: 480},
  },
  {
    args: {script: `5129${'00'.repeat(41)}`},
    description: 'A script longer than a witness program is legacy',
    expected: {tokens: 600},
  },
  {
    args: {script: `6120${hash32}`},
    description: 'A script without a witness version is legacy',
    expected: {tokens: 573},
  },
  {
    args: {script: `5121${hash32}`},
    description: 'A push that is not the rest of the script is legacy',
    expected: {tokens: 573},
  },
  {
    args: {script: `6a${'00'.repeat(260)}`},
    description: 'A long script has a longer script size',
    expected: {tokens: 1260},
  },
];

tests.forEach(({args, description, expected}) => {
  return test(description, (t, end) => {
    deepEqual(method(args), expected, 'Got expected dust limit');

    return end();
  });
});
