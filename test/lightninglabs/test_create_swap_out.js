const {deepEqual} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const {createSignedRequest} = require('ln-service');
const {createUnsignedRequest} = require('ln-service');
const {pointFromScalar} = require('tiny-secp256k1');
const {sign} = require('tiny-secp256k1');

const {createSwapOut} = require('./../../');

const hash = '0001020304050607080900010203040506070809000102030405060708090102';
const request = 'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp';
const serviceKey = '024d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766';

const makeService = ({overrides}) => {
  const res = {
    prepay_invoice: request,
    sender_key: Buffer.from(serviceKey, 'hex'),
    swap_invoice: request,
  };

  Object.keys(overrides || {}).forEach(k => res[k] = overrides[k]);

  return {
    newLoopOutSwap: (args, {}, cbk) => {
      if (args.protocol_version !== 'MUSIG2') {
        return cbk([400, 'InvalidProtocolVersionSpecified']);
      }

      if (args.swap_publication_deadline !== '1000000000') {
        return cbk([400, 'InvalidPublicationDeadlineSpecified']);
      }

      return cbk(null, res);
    },
  };
};

// Make a signed payment request to the swap hash, for an amount if given
const makeRequest = ({mtokens, tokens}) => {
  const key = Buffer.alloc(32, 1);

  const destination = Buffer.from(pointFromScalar(key)).toString('hex');

  const unsigned = createUnsignedRequest({
    destination,
    mtokens,
    tokens,
    created_at: new Date(1e12).toISOString(),
    description: 'description',
    features: [],
    id: hash,
    network: 'bitcoin',
  });

  const signature = sign(Buffer.from(unsigned.hash, 'hex'), key);

  return createSignedRequest({
    destination,
    hrp: unsigned.hrp,
    signature: Buffer.from(signature).toString('hex'),
    tags: unsigned.tags,
  }).request;
};

// The requests of a swap of 250,000 with a fee of 1,000: deposit and funding
const depositRequest = makeRequest({tokens: 30000});
const fundingRequest = makeRequest({tokens: 221000});

// Amounts with fractions of a token that add up to the same whole tokens
const fractionalDeposit = {mtokens: '30000500'};
const fractionalFunding = {mtokens: '220999500'};

// A swap service that asks for a deposit and for the funding of the swap
const quotedService = ({deposit, funding}) => makeService({
  overrides: {
    prepay_invoice: !deposit ? depositRequest : makeRequest(deposit),
    swap_invoice: !funding ? fundingRequest : makeRequest(funding),
  },
});

const makeArgs = overrides => {
  const args = {
    hash,
    fund_at: new Date(1e12).toISOString(),
    metadata: {},
    network: 'btc',
    public_key: Buffer.alloc(33, 2).toString('hex'),
    service: makeService({}),
    timeout: 150,
    tokens: 250000,
  };

  Object.keys(overrides).forEach(k => args[k] = overrides[k]);

  return args;
};

const tests = [
  {
    args: makeArgs({fund_at: undefined}),
    description: 'A funding deadline is expected',
    error: [400, 'ExpectedFundAtDateToCreateTaprootSwapOut'],
  },
  {
    args: makeArgs({hash: undefined}),
    description: 'A swap hash is expected',
    error: [400, 'ExpectedSwapHashToCreateTaprootSwapOut'],
  },
  {
    args: makeArgs({max_deposit: -1}),
    description: 'A maximum deposit is expected to be an amount',
    error: [400, 'ExpectedValidMaxDepositToCreateTaprootSwapOut'],
  },
  {
    args: makeArgs({max_deposit: '30000'}),
    description: 'A maximum deposit is expected to be a number',
    error: [400, 'ExpectedValidMaxDepositToCreateTaprootSwapOut'],
  },
  {
    args: makeArgs({max_fee: NaN}),
    description: 'A maximum fee is expected to be an amount',
    error: [400, 'ExpectedValidMaxFeeToCreateTaprootSwapOut'],
  },
  {
    args: makeArgs({metadata: undefined}),
    description: 'Authentication metadata is expected',
    error: [400, 'ExpectedAuthMetadataToCreateTaprootSwapOut'],
  },
  {
    args: makeArgs({network: undefined}),
    description: 'A network name is expected',
    error: [400, 'ExpectedNetworkToCreateTaprootSwapOut'],
  },
  {
    args: makeArgs({public_key: undefined}),
    description: 'A public key is expected',
    error: [400, 'ExpectedPublicKeyToCreateTaprootSwapOut'],
  },
  {
    args: makeArgs({service: undefined}),
    description: 'A service object is expected',
    error: [400, 'ExpectedServiceToCreateTaprootSwap'],
  },
  {
    args: makeArgs({service: {}}),
    description: 'A service object with a create swap method is expected',
    error: [400, 'ExpectedServiceToCreateTaprootSwap'],
  },
  {
    args: makeArgs({timeout: undefined}),
    description: 'A timeout height is expected',
    error: [400, 'ExpectedSwapServerTimeoutHeightToCreateSwapOut'],
  },
  {
    args: makeArgs({tokens: undefined}),
    description: 'A token count is expected',
    error: [400, 'ExpectedTokensToCreateSwap'],
  },
  {
    args: makeArgs({
      service: {
        newLoopOutSwap: ({}, {}, cbk) => cbk({details: 'payment required'}),
      },
    }),
    description: 'Payment required error is passed back',
    error: [402, 'PaymentRequiredToCreateTaprootSwap'],
  },
  {
    args: makeArgs({
      service: {newLoopOutSwap: ({}, {}, cbk) => cbk('err')},
    }),
    description: 'Errors are passed back',
    error: [503, 'UnexpectedErrorCreatingTaprootSwap', {err: 'err'}],
  },
  {
    args: makeArgs({
      service: {newLoopOutSwap: ({}, {}, cbk) => cbk()},
    }),
    description: 'A response is expected',
    error: [503, 'ExpectedResponseWhenCreatingTaprootSwap'],
  },
  {
    args: makeArgs({
      service: makeService({overrides: {prepay_invoice: undefined}}),
    }),
    description: 'A prepay invoice is expected',
    error: [503, 'ExpectedPrepayInvoiceInTaprootSwapResponse'],
  },
  {
    args: makeArgs({
      service: makeService({overrides: {prepay_invoice: 'prepay_invoice'}}),
    }),
    description: 'A valid prepay invoice is expected',
    error: [
      503,
      'FailedToParseSwapDepositRequestInSwap',
      {err: new Error('ExpectedLnPrefix')},
    ],
  },
  {
    args: makeArgs({
      service: makeService({overrides: {swap_invoice: undefined}}),
    }),
    description: 'A swap invoice is expected',
    error: [503, 'ExpectedSwapInvoiceInTaprootSwapResponse'],
  },
  {
    args: makeArgs({
      service: makeService({overrides: {swap_invoice: 'swap_invoice'}}),
    }),
    description: 'A valid swap invoice is expected',
    error: [
      503,
      'FailedToParseSwapInvoiceInTaprootSwap',
      {err: new Error('ExpectedLnPrefix')},
    ],
  },
  {
    args: makeArgs({hash: Buffer.alloc(32).toString('hex')}),
    description: 'A swap invoice paying to the swap hash is expected',
    error: [503, 'ExpectedFundingRequestToTaprootSwapHash'],
  },
  {
    args: makeArgs({
      service: makeService({overrides: {sender_key: undefined}}),
    }),
    description: 'A sender key is expected',
    error: [503, 'ExpectedPubKeyInTaprootSwapCreationResponse'],
  },
  {
    args: makeArgs({
      service: makeService({
        overrides: {sender_key: Buffer.from(serviceKey.slice(2), 'hex')},
      }),
    }),
    description: 'A sender key that is a compressed key is expected',
    error: [503, 'ExpectedValidPubKeyInTaprootSwapCreationResponse'],
  },
  {
    args: makeArgs({
      service: makeService({overrides: {sender_key: Buffer.alloc(33, 3)}}),
    }),
    description: 'A sender key that is a point on the curve is expected',
    error: [503, 'ExpectedValidPubKeyInTaprootSwapCreationResponse'],
  },
  {
    args: makeArgs({
      max_deposit: 30000,
      service: quotedService({deposit: {tokens: 30001}}),
    }),
    description: 'A deposit over the maximum deposit is not accepted',
    error: [
      503,
      'ExpectedLowerDepositInTaprootSwapResponse',
      {deposit: 30001},
    ],
  },
  {
    args: makeArgs({
      max_deposit: 30000,
      service: quotedService({deposit: {mtokens: '30000001'}}),
    }),
    description: 'A deposit amount is rounded up to whole tokens',
    error: [
      503,
      'ExpectedLowerDepositInTaprootSwapResponse',
      {deposit: 30001},
    ],
  },
  {
    args: makeArgs({
      max_fee: 1000,
      service: quotedService({funding: {tokens: 221001}}),
    }),
    description: 'A fee over the maximum from the funding is not accepted',
    error: [503, 'ExpectedLowerFeeInTaprootSwapResponse', {fee: 1001}],
  },
  {
    args: makeArgs({
      max_fee: 1000,
      service: quotedService({deposit: {tokens: 30001}}),
    }),
    description: 'A fee over the maximum from the deposit is not accepted',
    error: [503, 'ExpectedLowerFeeInTaprootSwapResponse', {fee: 1001}],
  },
  {
    args: makeArgs({max_fee: 0, service: quotedService({})}),
    description: 'A maximum fee of zero is a maximum',
    error: [503, 'ExpectedLowerFeeInTaprootSwapResponse', {fee: 1000}],
  },
  {
    args: makeArgs({
      max_fee: 1000,
      service: quotedService({deposit: fractionalDeposit}),
    }),
    description: 'A fee with a fraction of a token is rounded up',
    error: [503, 'ExpectedLowerFeeInTaprootSwapResponse', {fee: 1001}],
  },
  {
    args: makeArgs({
      max_fee: 1000,
      service: quotedService({
        deposit: fractionalDeposit,
        funding: fractionalFunding,
      }),
    }),
    description: 'Fractions of a token are added up before a fee is rounded',
    expected: {
      service_public_key: serviceKey,
      swap_execute_request: makeRequest(fractionalDeposit),
      swap_fund_request: makeRequest(fractionalFunding),
    },
  },
  {
    args: makeArgs({
      max_deposit: 30000,
      service: quotedService({deposit: {}}),
    }),
    description: 'A deposit request needs an amount when there is a maximum',
    error: [503, 'ExpectedAmountsInTaprootSwapPaymentRequests'],
  },
  {
    args: makeArgs({
      max_fee: 1000,
      service: quotedService({funding: {}}),
    }),
    description: 'A funding request needs an amount when there is a maximum',
    error: [503, 'ExpectedAmountsInTaprootSwapPaymentRequests'],
  },
  {
    args: makeArgs({
      max_deposit: 30000,
      max_fee: 1000,
      service: quotedService({}),
    }),
    description: 'A swap at the maximum deposit and maximum fee is created',
    expected: {
      service_public_key: serviceKey,
      swap_execute_request: depositRequest,
      swap_fund_request: fundingRequest,
    },
  },
  {
    args: makeArgs({}),
    description: 'Create a taproot swap, amounts have no maximum by default',
    expected: {
      service_public_key: serviceKey,
      swap_execute_request: request,
      swap_fund_request: request,
    },
  },
];

tests.forEach(({args, description, error, expected}) => {
  return test(description, async () => {
    if (!!error) {
      await rejects(createSwapOut(args), error, 'Got expected error');
    } else {
      const res = await createSwapOut(args);

      deepEqual(res, expected, 'Got expected result');
    }

    return;
  });
});
