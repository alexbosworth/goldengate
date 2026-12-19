const asyncAuto = require('async/auto');
const asyncify = require('async/asyncify');
const asyncReflect = require('async/reflect');
const {isPointCompressed} = require('tiny-secp256k1');
const {parsePaymentRequest} = require('ln-service');
const {returnResult} = require('asyncjs-util');

const cancelSwapIn = require('./cancel_swap_in');
const checkSwapInFallback = require('./check_swap_in_fallback');
const deriveNewSharedAddress = require('./derive_new_shared_address');
const {getPublicKey} = require('./../script');
const getSharedAddressKeys = require('./get_shared_address_keys');
const {makePrivateKey} = require('./../script');
const {requestNetworks} = require('./conf/swap_service');
const {sharedAddressProtocolVersion} = require('./conf/swap_service');
const {sharedAddressScript} = require('./../script');
const {swapInFallbacks} = require('./conf/swap_service');
const swapInFallbackScript = require('./swap_in_fallback_script');
const {swapInPaymentTimeoutSeconds} = require('./conf/swap_service');

const asBuffer = n => Buffer.from(n.toString('base64'), 'base64');
const asDescriptor = n => ({pk_script: n.script, pubkey: n.key});
const bufferAsHex = buffer => buffer.toString('hex');
const defaultUserAgent = 'nodejs';
const dustTokens = 330;
const hexAsBuffer = hex => Buffer.from(hex, 'hex');
const {isArray} = Array;
const isHash = n => typeof n === 'string' && /^[0-9A-F]{64}$/i.test(n);
const isHexKey = n => typeof n === 'string' && /^[0-9A-F]{66}$/i.test(n);
const {isInteger} = Number;
const isLocator = n => Number.isInteger(n) && n >= 0 && n <= 0x7fffffff;
const {isSafeInteger} = Number;
const maxPaymentTimeoutSeconds = 0xffffffff;
const maxVout = 4294967295;
const outpoint = n => `${n.transaction_id}:${n.transaction_vout}`;
const paymentRequiredError = 'payment required';

/** Create a swap in

  Sign the HTLCs with `signSwapInServiceFallback` right away or it is canceled

  Swap change goes to a new shared address with the next key of the new key
  family. Keep the change key index, the change is signed with it

  The new key family is only for keys that are derived as the next key, so
  that a new address never reuses a key that was derived by its index

  A utxo without a key family or key index is at the registered address

  {
    utxos: [{
      [key_family]: <Utxo Shared Address Client Key Family Number>
      [key_index]: <Utxo Shared Address Client Key Index Number>
      tokens: <Utxo Tokens Number>
      transaction_id: <Utxo Transaction Id Hex String>
      transaction_vout: <Utxo Transaction Output Index Number>
    }]
    expiry: <Shared Address Expiry Blocks Count Number>
    fee: <Swap Service Fee Tokens Number>
    [in_through]: <Request Payment In Through Peer With Public Key Hex String>
    [is_fast]: <Request Fast Swap In Bool>
    key_family: <Registered Shared Address Client Key Family Number>
    key_index: <Registered Shared Address Client Key Index Number>
    lnd: <Authenticated LND API Object>
    max_timeout_height: <Maximum HTLC Timeout Height Number>
    metadata: <Authentication Metadata Object>
    new_key_family: <New Shared Address Client Key Family Number>
    [payment_timeout_seconds]: <Service Payment Deadline Seconds Number>
    [private_key]: <HTLC Refund Private Key Hex String>
    [public_key]: <HTLC Refund Public Key Hex String>
    request: <BOLT 11 Payment Request String>
    service: <Swap Service Object>
    service_public_key: <Shared Address Service Public Key Hex String>
    [user_agent]: <User Agent String>
  }

  @returns via cbk or Promise
  {
    address: <Swap HTLC Chain Address String>
    [change_address]: <Change Shared Address String>
    [change_key_family]: <Change Shared Address Client Key Family Number>
    [change_key_index]: <Change Shared Address Client Key Index Number>
    [change_output_script]: <Change Shared Address Output Script Hex String>
    fallbacks: [{
      fee: <Fallback Transaction Fee Tokens Number>
      fee_tokens_per_kw: <Fee Tokens Per Thousand Weight Units Number>
      nonces: [<Service MuSig2 Public Nonce For Utxo Hex String>]
      type: <Fallback Fee Rate Type String>
    }]
    id: <Swap Hash Hex String>
    [private_key]: <HTLC Refund Private Key Hex String>
    script: <Swap HTLC Witness Script Hex String>
    service_public_key: <Service HTLC Public Key Hex String>
    timeout: <Swap HTLC Timeout Height Number>
    tokens: <Swap Tokens Number>
  }
*/
module.exports = (args, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        // A utxo has a transaction id, an output index and a value
        const isUtxo = utxo => {
          if (!utxo || !isHash(utxo.transaction_id)) {
            return false;
          }

          const vout = utxo.transaction_vout;

          if (!isInteger(vout) || vout < 0 || vout > maxVout) {
            return false;
          }

          return isSafeInteger(utxo.tokens) && utxo.tokens > 0;
        };

        // A utxo can be at a shared address with a key of its own
        const isKeyLocator = utxo => {
          if (utxo.key_family !== undefined && !isLocator(utxo.key_family)) {
            return false;
          }

          return utxo.key_index === undefined || isLocator(utxo.key_index);
        };

        if (!isArray(args.utxos) || !args.utxos.length) {
          return cbk([400, 'ExpectedUtxosToCreateSwapIn']);
        }

        if (args.utxos.some(utxo => !isUtxo(utxo))) {
          return cbk([400, 'ExpectedValidUtxosToCreateSwapIn']);
        }

        if (!args.utxos.every(isKeyLocator)) {
          return cbk([400, 'ExpectedValidUtxoKeysToCreateSwapIn']);
        }

        const outpoints = args.utxos.map(n => outpoint(n).toLowerCase());

        if (new Set(outpoints).size !== outpoints.length) {
          return cbk([400, 'ExpectedUniqueUtxosToCreateSwapIn']);
        }

        if (!isSafeInteger(args.fee) || args.fee < 0) {
          return cbk([400, 'ExpectedFeeToCreateSwapIn']);
        }

        const lastHop = args.in_through;

        if (!!lastHop && !isHexKey(lastHop)) {
          return cbk([400, 'ExpectedInThroughPublicKeyForSwapIn']);
        }

        if (!!lastHop && !isPointCompressed(hexAsBuffer(lastHop))) {
          return cbk([400, 'ExpectedInThroughPublicKeyForSwapIn']);
        }

        if (!isInteger(args.max_timeout_height)) {
          return cbk([400, 'ExpectedMaxTimeoutHeightToCreateSwapIn']);
        }

        if (!args.metadata) {
          return cbk([400, 'ExpectedAuthMetadataToCreateSwapIn']);
        }

        const timeout = args.payment_timeout_seconds;

        if (timeout !== undefined && !isInteger(timeout)) {
          return cbk([400, 'ExpectedPaymentTimeoutSecondsForSwapIn']);
        }

        if (timeout !== undefined && timeout < 1) {
          return cbk([400, 'ExpectedPaymentTimeoutSecondsForSwapIn']);
        }

        if (timeout > maxPaymentTimeoutSeconds) {
          return cbk([400, 'ExpectedLowerPaymentTimeoutForSwapIn']);
        }

        // The refund public key is optional, a private key can be used instead
        const hasKey = !!args.public_key;

        if (hasKey && !isHexKey(args.public_key)) {
          return cbk([400, 'ExpectedValidPublicKeyToCreateSwapIn']);
        }

        if (hasKey && !isPointCompressed(hexAsBuffer(args.public_key))) {
          return cbk([400, 'ExpectedValidPublicKeyToCreateSwapIn']);
        }

        if (!args.request) {
          return cbk([400, 'ExpectedPaymentRequestToCreateSwapIn']);
        }

        if (!args.service || !args.service.serverStaticAddressLoopIn) {
          return cbk([400, 'ExpectedServiceToCreateSwapIn']);
        }

        if (!args.service.pushStaticAddressHtlcSigs) {
          return cbk([400, 'ExpectedServiceToCreateSwapIn']);
        }

        if (!isInteger(args.expiry)) {
          return cbk([400, 'ExpectedSharedAddressExpiryToCreateSwapIn']);
        }

        if (!isLocator(args.key_family)) {
          return cbk([400, 'ExpectedKeyFamilyToCreateSwapIn']);
        }

        if (!isLocator(args.key_index)) {
          return cbk([400, 'ExpectedKeyIndexToCreateSwapIn']);
        }

        if (!isLocator(args.new_key_family)) {
          return cbk([400, 'ExpectedNewKeyFamilyToCreateSwapIn']);
        }

        // New keys are kept apart from the keys that are derived by index
        if (args.new_key_family === args.key_family) {
          return cbk([400, 'ExpectedNewKeyFamilyApartFromRegisteredKey']);
        }

        if (!args.lnd) {
          return cbk([400, 'ExpectedAuthenticatedLndToCreateSwapIn']);
        }

        if (!isHexKey(args.service_public_key)) {
          return cbk([400, 'ExpectedSharedAddressServiceKeyToCreateSwapIn']);
        }

        return cbk();
      },

      // Get the shared address client public keys of the utxos
      getKeys: ['validate', ({}, cbk) => {
        return getSharedAddressKeys({
          key_family: args.key_family,
          key_index: args.key_index,
          lnd: args.lnd,
          utxos: args.utxos,
        },
        cbk);
      }],

      // Utxo outpoints to swap, the transaction ids are lowercased
      outpoints: ['validate', ({}, cbk) => {
        return cbk(null, args.utxos.map(n => outpoint(n).toLowerCase()));
      }],

      // HTLC refund keys
      keys: ['validate', asyncify(({}) => {
        // Exit early when the refund key is a public key
        if (!!args.public_key) {
          return {public_key: args.public_key.toLowerCase()};
        }

        const privateKey = args.private_key || makePrivateKey({}).private_key;

        try {
          const swapKey = getPublicKey({private_key: privateKey});

          return {private_key: privateKey, public_key: swapKey.public_key};
        } catch (err) {
          throw [400, 'ExpectedValidPrivateKeyToCreateSwapIn'];
        }
      })],

      // Decode the payment request
      parsedRequest: ['validate', asyncify(({}) => {
        try {
          return parsePaymentRequest({request: args.request});
        } catch (err) {
          throw [400, 'ExpectedValidRequestToCreateSwapIn', {err}];
        }
      })],

      // Determine the swap amount and change from the request and utxos
      swap: ['parsedRequest', ({parsedRequest}, cbk) => {
        if (!requestNetworks[parsedRequest.network]) {
          return cbk([400, 'ExpectedKnownNetworkForSwapInRequest']);
        }

        if (!parsedRequest.tokens) {
          return cbk([400, 'ExpectedRequestTokensToCreateSwapIn']);
        }

        const lastHop = (args.in_through || String()).toLowerCase();

        // The last hop is a peer of the payment destination, not the node
        if (lastHop === parsedRequest.destination) {
          return cbk([400, 'ExpectedInThroughPeerApartFromDestination']);
        }

        const tokens = parsedRequest.tokens + args.fee;

        const total = args.utxos.reduce((sum, n) => sum + n.tokens, 0);

        const change = total - tokens;

        if (change < 0) {
          return cbk([400, 'ExpectedUtxosToCoverSwapInTokens']);
        }

        // Change goes back to a shared address so it cannot be dust
        if (!!change && change < dustTokens) {
          return cbk([400, 'ExpectedNonDustChangeForSwapIn', {change}]);
        }

        return cbk(null, {
          change,
          tokens,
          id: parsedRequest.id,
          network: requestNetworks[parsedRequest.network],
        });
      }],

      // Derive the shared address that every utxo was sent to
      derived: ['getKeys', 'swap', asyncify(({getKeys, swap}) => {
        // Derive the shared address of a client key
        const derive = key => sharedAddressScript({
          client_public_key: key,
          expiry: args.expiry,
          network: swap.network,
          server_public_key: args.service_public_key,
        });

        try {
          return getKeys.utxos.map(n => derive(n.public_key));
        } catch (err) {
          throw [400, 'FailedToDeriveSharedAddressToCreateSwapIn', {err}];
        }
      })],

      // The service checks the shared address that every utxo was sent to
      descriptors: [
        'derived',
        'getKeys',
        'outpoints',
        ({derived, getKeys, outpoints}, cbk) =>
      {
        return cbk(null, outpoints.reduce((sum, id, i) => {
          sum[id] = asDescriptor({
            key: hexAsBuffer(getKeys.utxos[i].public_key),
            script: hexAsBuffer(derived[i].output_script),
          });

          return sum;
        },
        {}));
      }],

      // Swap change goes to a new shared address
      newAddress: ['descriptors', 'swap', ({swap}, cbk) => {
        // Exit early when there is no change
        if (!swap.change) {
          return cbk();
        }

        return deriveNewSharedAddress({
          expiry: args.expiry,
          key_family: args.new_key_family,
          lnd: args.lnd,
          network: swap.network,
          service_public_key: args.service_public_key,
        },
        cbk);
      }],

      // The service checks the change shared address and change amount
      change: [
        'getKeys',
        'newAddress',
        'swap',
        ({getKeys, newAddress, swap}, cbk) =>
      {
        // Exit early when there is no change
        if (!newAddress) {
          return cbk();
        }

        const keys = getKeys.utxos.map(n => n.public_key);

        const usedKeys = [getKeys.public_key].concat(keys);

        // Change never goes back to a key that is already in use
        if (usedKeys.includes(newAddress.client_public_key)) {
          return cbk([400, 'UnexpectedReusedKeyForSwapInChange']);
        }

        return cbk(null, {
          amount: swap.change.toString(),
          static_address: asDescriptor({
            key: hexAsBuffer(newAddress.client_public_key),
            script: hexAsBuffer(newAddress.output_script),
          }),
        });
      }],

      // Create the swap
      create: [
        'change',
        'descriptors',
        'keys',
        'outpoints',
        'swap',
        ({change, descriptors, keys, outpoints, swap}, cbk) =>
      {
        const defaultTimeout = swapInPaymentTimeoutSeconds;
        const lastHop = args.in_through;
        const timeout = args.payment_timeout_seconds;

        return args.service.serverStaticAddressLoopIn({
          amount: !!swap.change ? swap.tokens.toString() : undefined,
          change_output: change,
          deposit_outpoints: outpoints,
          deposit_to_client_pubkeys: descriptors,
          fast: args.is_fast || undefined,
          htlc_client_pub_key: hexAsBuffer(keys.public_key),
          last_hop: !lastHop ? undefined : hexAsBuffer(lastHop),
          payment_timeout_seconds: timeout || defaultTimeout,
          protocol_version: sharedAddressProtocolVersion,
          swap_hash: hexAsBuffer(swap.id),
          swap_invoice: args.request,
          user_agent: args.user_agent || defaultUserAgent,
        },
        args.metadata,
        (err, res) => {
          // Exit early when the service requires a paid macaroon
          if (!!err && err.details === paymentRequiredError) {
            return cbk([402, 'PaymentRequiredToCreateSwapIn']);
          }

          if (!!err) {
            return cbk([503, 'UnexpectedErrorCreatingSwapIn', {err}]);
          }

          if (!res) {
            return cbk([503, 'ExpectedResponseWhenCreatingSwapIn']);
          }

          return cbk(null, res);
        });
      }],

      // Check the details of the created swap
      check: [
        'create',
        'keys',
        'swap',
        asyncReflect(({create, keys, swap}, cbk) =>
      {
        if (!create.htlc_server_pub_key) {
          return cbk([503, 'ExpectedServerHtlcKeyForSwapIn']);
        }

        const serverKey = asBuffer(create.htlc_server_pub_key);

        if (!isPointCompressed(serverKey)) {
          return cbk([503, 'ExpectedValidServerHtlcKeyForSwapIn']);
        }

        if (!isInteger(create.htlc_expiry) || create.htlc_expiry < 1) {
          return cbk([503, 'ExpectedHtlcTimeoutForSwapIn']);
        }

        if (create.htlc_expiry > args.max_timeout_height) {
          return cbk([503, 'ExpectedLowerHtlcTimeoutForSwapIn']);
        }

        // Check the signing details for every HTLC fee rate
        const fallbacks = swapInFallbacks.map(fallback => {
          return checkSwapInFallback({
            utxos_count: args.utxos.length,
            has_change: !!swap.change,
            is_backup: fallback.is_backup,
            signing: create[fallback.info],
            tokens: swap.tokens,
            type: fallback.type,
          });
        });

        const failure = fallbacks.find(n => !!n.error);

        if (!!failure) {
          return cbk(failure.error);
        }

        const fallback = swapInFallbackScript({
          claim_public_key: bufferAsHex(serverKey),
          hash: swap.id,
          network: swap.network,
          refund_public_key: keys.public_key,
          timeout: create.htlc_expiry,
        });

        if (!!fallback.err) {
          const {err} = fallback;

          return cbk([500, 'FailedToDeriveServiceFallbackScript', {err}]);
        }

        return cbk(null, {
          address: fallback.address,
          fallbacks: fallbacks.map(n => n.fallback),
          id: swap.id,
          private_key: keys.private_key,
          script: fallback.script,
          service_public_key: bufferAsHex(serverKey),
          timeout: create.htlc_expiry,
          tokens: swap.tokens,
        });
      })],

      // Cancel the swap when its details are not acceptable
      cancel: ['check', 'swap', ({check, swap}, cbk) => {
        // Exit early when the swap details are acceptable
        if (!check.error) {
          return cbk();
        }

        // A failure to cancel is not returned, the original error is returned
        return cancelSwapIn({
          id: swap.id,
          metadata: args.metadata,
          service: args.service,
        },
        () => cbk(check.error));
      }],

      // Details of the swap, with the new shared address of any swap change
      details: [
        'cancel',
        'check',
        'newAddress',
        ({check, newAddress}, cbk) =>
      {
        // Exit early when there is no swap change
        if (!newAddress) {
          return cbk(null, check.value);
        }

        return cbk(null, {
          ...check.value,
          change_address: newAddress.address,
          change_key_family: newAddress.key_family,
          change_key_index: newAddress.key_index,
          change_output_script: newAddress.output_script,
        });
      }],
    },
    returnResult({reject, resolve, of: 'details'}, cbk));
  });
};
