const asyncAuto = require('async/auto');
const asyncify = require('async/asyncify');
const {isPointCompressed} = require('tiny-secp256k1');
const {parsePaymentRequest} = require('ln-service');
const {returnResult} = require('asyncjs-util');

const {protocolVersion} = require('./conf/swap_service');

const asKey = n => Buffer.from(n.toString('base64'), 'base64');
const bufferAsHex = buffer => buffer.toString('hex');
const defaultUserAgent = 'nodejs';
const hexAsBuffer = hex => Buffer.from(hex, 'hex');
const isAmount = n => Number.isSafeInteger(n) && n >= 0;
const msPerSec = 1e3;
const mtokensAsTokens = n => Number((n + BigInt(999)) / BigInt(1e3));
const paymentRequiredError = 'payment required';
const {round} = Math;

/** Create a Taproot swap out request

  Get the `timeout` value by getting swap out terms to determine a CLTV delta

  Pass the `deposit` and `fee` of a swap out quote as `max_deposit` and
  `max_fee` to get an error when the payment requests ask for more

  {
    fund_at: <Request Funding On-Chain Before ISO 8601 Date String>
    hash: <Swap Hash String>
    [max_deposit]: <Maximum Deposit Tokens Number>
    [max_fee]: <Maximum Total Fee Tokens Number>
    metadata: <Authentication Metadata Object>
    network: <Network Name String>
    public_key: <Public Key Hex String>
    service: <gRPC Swap Service Object>
    timeout: <Requested Timeout Height Number>
    tokens: <Swap Tokens Number>
    [user_agent]: <User Agent String>
  }

  @returns via cbk or Promise
  {
    service_public_key: <Service Public Key Hex String>
    swap_execute_request: <Execute Swap Payment Request String>
    swap_fund_request: <Swap Funding Payment Request String>
  }
*/
module.exports = (args, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!args.fund_at) {
          return cbk([400, 'ExpectedFundAtDateToCreateTaprootSwapOut']);
        }

        if (!args.hash) {
          return cbk([400, 'ExpectedSwapHashToCreateTaprootSwapOut']);
        }

        if (args.max_deposit !== undefined && !isAmount(args.max_deposit)) {
          return cbk([400, 'ExpectedValidMaxDepositToCreateTaprootSwapOut']);
        }

        if (args.max_fee !== undefined && !isAmount(args.max_fee)) {
          return cbk([400, 'ExpectedValidMaxFeeToCreateTaprootSwapOut']);
        }

        if (!args.metadata) {
          return cbk([400, 'ExpectedAuthMetadataToCreateTaprootSwapOut']);
        }

        if (!args.network) {
          return cbk([400, 'ExpectedNetworkToCreateTaprootSwapOut']);
        }

        if (!args.public_key) {
          return cbk([400, 'ExpectedPublicKeyToCreateTaprootSwapOut']);
        }

        if (!args.service || !args.service.newLoopOutSwap) {
          return cbk([400, 'ExpectedServiceToCreateTaprootSwap']);
        }

        if (!args.timeout) {
          return cbk([400, 'ExpectedSwapServerTimeoutHeightToCreateSwapOut']);
        }

        if (!args.tokens) {
          return cbk([400, 'ExpectedTokensToCreateSwap']);
        }

        return cbk();
      },

      // Create the swap
      create: ['validate', ({}, cbk) => {
        const deadline = round(new Date(args.fund_at).getTime() / msPerSec);

        return args.service.newLoopOutSwap({
          amt: args.tokens.toString(),
          expiry: args.timeout,
          protocol_version: protocolVersion,
          receiver_key: hexAsBuffer(args.public_key),
          swap_hash: hexAsBuffer(args.hash),
          swap_publication_deadline: deadline.toString(),
          user_agent: args.user_agent || defaultUserAgent,
        },
        args.metadata,
        (err, res) => {
          // Exit early when the service requires a macaroon
          if (!!err && err.details === paymentRequiredError) {
            return cbk([402, 'PaymentRequiredToCreateTaprootSwap']);
          }

          if (!!err) {
            return cbk([503, 'UnexpectedErrorCreatingTaprootSwap', {err}]);
          }

          if (!res) {
            return cbk([503, 'ExpectedResponseWhenCreatingTaprootSwap']);
          }

          return cbk(null, res);
        });
      }],

      // Check the created swap details
      swap: ['create', asyncify(({create}) => {
        if (!create.prepay_invoice) {
          throw [503, 'ExpectedPrepayInvoiceInTaprootSwapResponse'];
        }

        try {
          parsePaymentRequest({request: create.prepay_invoice});
        } catch (err) {
          throw [503, 'FailedToParseSwapDepositRequestInSwap', {err}];
        }

        if (!create.swap_invoice) {
          throw [503, 'ExpectedSwapInvoiceInTaprootSwapResponse'];
        }

        try {
          parsePaymentRequest({request: create.swap_invoice});
        } catch (err) {
          throw [503, 'FailedToParseSwapInvoiceInTaprootSwap', {err}];
        }

        const {id} = parsePaymentRequest({request: create.swap_invoice});

        if (id !== args.hash) {
          throw [503, 'ExpectedFundingRequestToTaprootSwapHash'];
        }

        if (!create.sender_key) {
          throw [503, 'ExpectedPubKeyInTaprootSwapCreationResponse'];
        }

        const serviceKey = asKey(create.sender_key);

        // The service key is part of the swap address, it has to be valid
        if (!isPointCompressed(serviceKey)) {
          throw [503, 'ExpectedValidPubKeyInTaprootSwapCreationResponse'];
        }

        return {
          service_public_key: bufferAsHex(serviceKey),
          swap_execute_request: create.prepay_invoice,
          swap_fund_request: create.swap_invoice,
        };
      })],

      // Check what the payment requests cost against the maximums
      amounts: ['create', 'swap', asyncify(({create}) => {
        const hasMaxDeposit = args.max_deposit !== undefined;
        const hasMaxFee = args.max_fee !== undefined;

        // Exit early when there is no maximum to check the amounts against
        if (!hasMaxDeposit && !hasMaxFee) {
          return;
        }

        const execute = parsePaymentRequest({request: create.prepay_invoice});
        const fund = parsePaymentRequest({request: create.swap_invoice});

        // The deposit in whole tokens, a fraction of a token is rounded up
        const deposit = execute.safe_tokens;

        // A request with no amount cannot be checked against a maximum
        if (!deposit || !fund.safe_tokens) {
          throw [503, 'ExpectedAmountsInTaprootSwapPaymentRequests'];
        }

        // The deposit is paid ahead of the swap and the service can keep it
        if (hasMaxDeposit && deposit > args.max_deposit) {
          throw [503, 'ExpectedLowerDepositInTaprootSwapResponse', {deposit}];
        }

        // Fractions of a token are added up before the total is rounded up
        const total = BigInt(execute.mtokens) + BigInt(fund.mtokens);

        // The fee is what both requests cost over the tokens of the swap
        const fee = mtokensAsTokens(total) - args.tokens;

        if (hasMaxFee && fee > args.max_fee) {
          throw [503, 'ExpectedLowerFeeInTaprootSwapResponse', {fee}];
        }

        return;
      })],
    },
    returnResult({reject, resolve, of: 'swap'}, cbk));
  });
};
