const {deepEqual} = require('node:assert').strict;
const {equal} = require('node:assert').strict;
const {once} = require('node:events');
const test = require('node:test');

const asyncMapSeries = require('async/mapSeries');
const asyncRetry = require('async/retry');
const {componentsOfTransaction} = require('@alexbosworth/blockchain');
const {createChainAddress} = require('ln-service');
const {createInvoice} = require('ln-service');
const {getChainTransactions} = require('ln-service');
const {getHeight} = require('ln-service');
const {getPublicKey} = require('ln-service');
const {getUtxos} = require('ln-service');
const {pay} = require('ln-service');
const {sendToChainOutputScripts} = require('ln-service');
const {setupChannel} = require('ln-docker-daemons');
const {spawnLightningCluster} = require('ln-docker-daemons');

const {broadcastTransaction} = require('./../../');
const {createSharedAddress} = require('./../../');
const {createSwapIn} = require('./../../');
const {deriveNewSharedAddress} = require('./../../');
const {getSharedUtxos} = require('./../../');
const {getSwapInQuote} = require('./../../');
const {lightningLabsSwapAuth} = require('./../../');
const {lightningLabsSwapService} = require('./../../');
const {sharedAddressScript} = require('./../../');
const {signSwapInCoopSettlement} = require('./../../');
const {signSwapInServiceFallback} = require('./../../');
const {spendSharedUtxos} = require('./../../');
const {staticAddressSwapServer} = require('./../macros');
const {subscribeToSwapInStatus} = require('./../../');
const {waitForSameChainTip} = require('./../macros');
const {waitForSettledInvoice} = require('./../macros');

const bufferAsHex = buffer => buffer.toString('hex');
const cltvDelta = 50;
const expiry = 14400;
const family = 42060;
const feeRate = 2;
const interval = 10;
const macaroon = Buffer.from('macaroon').toString('base64');
const maturity = 100;
const maxCltvDelta = 60;
const network = 'btcregtest';
const newKeyFamily = 42061;
const outpoint = n => `${n.transaction_id}:${n.transaction_vout}`;
const preimage = Buffer.alloc(32).toString('hex');
const size = 2;
const sumOf = utxos => utxos.reduce((sum, n) => sum + n.tokens, 0);
const swapFee = 1000;
const sweepFee = 5000;
const times = 2000;
const tokens = 251000;

// Deposits at the registered shared address and at two new addresses
const deposits = [
  {index: undefined, tokens: 150000},
  {index: 0, tokens: 100000},
  {index: 1, tokens: 100000},
];

// Utxos at several shared addresses swap in, settle and change is spent
test(`Swap in utxos of multiple shared addresses`, async () => {
  const {kill, nodes} = await spawnLightningCluster({size});

  const [client, server] = nodes;

  const lnds = [client.lnd, server.lnd];

  const swapServer = await staticAddressSwapServer({
    expiry,
    network,
    cltv_delta: cltvDelta,
    fee: swapFee,
    key_family: family,
    lnd: server.lnd,
  });

  const {metadata} = lightningLabsSwapAuth({macaroon, preimage});

  const {service} = lightningLabsSwapService({
    network,
    cert: swapServer.cert,
    socket: swapServer.socket,
  });

  const errors = [];
  const sub = subscribeToSwapInStatus({metadata, service});

  sub.on('error', err => errors.push(err));

  try {
    await client.generate({count: maturity});

    // The service mines its blocks on top of the client blocks
    await waitForSameChainTip({lnds});

    // The service pays the swap with a channel to the client
    await setupChannel({
      generate: server.generate,
      lnd: server.lnd,
      to: client,
    });

    // The client mines its blocks on top of the service blocks
    await waitForSameChainTip({lnds});

    const clientKey = await getPublicKey({family, lnd: client.lnd});

    // Register the client key with the service to make the shared address
    const registered = await createSharedAddress({
      metadata,
      network,
      service,
      public_key: clientKey.public_key,
    });

    // New shared addresses are made with new client keys, offline
    const others = await asyncMapSeries([0, 1], async () => {
      return await deriveNewSharedAddress({
        network,
        expiry: registered.expiry,
        key_family: newKeyFamily,
        lnd: client.lnd,
        service_public_key: registered.service_public_key,
      });
    });

    const shared = sharedAddressScript({
      network,
      client_public_key: clientKey.public_key,
      expiry: registered.expiry,
      server_public_key: registered.service_public_key,
    });

    // The shared address that a deposit goes to
    const addressOf = deposit => {
      return deposit.index === undefined ? shared : others[deposit.index];
    };

    // The client listens for the service to ask it to cosign sweeps
    await swapServer.subscribed;

    const start = await getHeight({lnd: client.lnd});

    // Make a utxo at each of the shared addresses
    const funding = await sendToChainOutputScripts({
      fee_tokens_per_vbyte: feeRate,
      lnd: client.lnd,
      send_to: deposits.map(deposit => ({
        script: addressOf(deposit).output_script,
        tokens: deposit.tokens,
      })),
    });

    // Wait for the utxos to confirm
    await asyncRetry({interval, times}, async () => {
      await client.generate({});

      const {transactions} = await getChainTransactions({lnd: client.lnd});

      const tx = transactions.find(n => n.id === funding.id);

      if (!tx || !tx.is_confirmed) {
        throw new Error('ExpectedSharedUtxosConfirmed');
      }
    });

    const {outputs} = componentsOfTransaction({
      transaction: funding.transaction,
    });

    const utxos = deposits.map(deposit => ({
      deposit,
      script: addressOf(deposit).output_script,
      tokens: deposit.tokens,
      transaction_id: funding.id,
      transaction_vout: outputs.findIndex(output => {
        return output.script === addressOf(deposit).output_script;
      }),
    }));

    // The service knows about the utxos and checks their shared addresses
    swapServer.addUtxos({utxos});

    // A utxo at a new address is signed with the key of that address
    const keyOf = ({deposit}) => {
      // Exit early when the utxo is at the registered shared address
      if (deposit.index === undefined) {
        return {};
      }

      return {
        key_family: others[deposit.index].key_family,
        key_index: others[deposit.index].key_index,
      };
    };

    const swapUtxos = utxos.map(utxo => ({
      ...keyOf(utxo),
      tokens: utxo.tokens,
      transaction_id: utxo.transaction_id,
      transaction_vout: utxo.transaction_vout,
    }));

    const quote = await getSwapInQuote({
      metadata,
      service,
      tokens,
      utxos_count: utxos.length,
    });

    const invoice = await createInvoice({
      lnd: client.lnd,
      tokens: tokens - quote.fee,
    });

    const height = await getHeight({lnd: client.lnd});

    // Swap in, with the change going to another new shared address
    const swap = await createSwapIn({
      expiry,
      metadata,
      service,
      fee: quote.fee,
      key_family: family,
      key_index: clientKey.index,
      lnd: client.lnd,
      max_timeout_height: height.current_block_height + maxCltvDelta,
      new_key_family: newKeyFamily,
      request: invoice.request,
      service_public_key: registered.service_public_key,
      utxos: swapUtxos,
    });

    const change = sumOf(utxos) - tokens;
    const [request] = swapServer.requests.serverStaticAddressLoopIn;

    const descriptors = request.deposit_to_client_pubkeys;

    // Every utxo has the client key of its shared address
    const descriptorKeys = utxos.map(utxo => {
      return bufferAsHex(descriptors[outpoint(utxo)].pubkey);
    });

    deepEqual(
      descriptorKeys,
      [clientKey.public_key].concat(others.map(n => n.client_public_key)),
      'Every utxo has the client key of its shared address'
    );

    const changeKey = request.change_output.static_address.pubkey;

    const isNewKey = !descriptorKeys.includes(bufferAsHex(changeKey));

    equal(isNewKey, true, 'Swap change goes to a new client key');

    equal(request.change_output.amount, String(change), 'Got change amount');

    equal(
      bufferAsHex(request.change_output.static_address.pk_script),
      swap.change_output_script,
      'Change goes to the new shared address'
    );

    // Sign the HTLC transactions, which the service checks as it combines
    const signed = await signSwapInServiceFallback({
      expiry,
      metadata,
      network,
      service,
      change_output_script: swap.change_output_script,
      fallbacks: swap.fallbacks,
      id: swap.id,
      key_family: family,
      key_index: clientKey.index,
      lnd: client.lnd,
      script: swap.script,
      service_public_key: registered.service_public_key,
      tokens: swap.tokens,
      utxos: swapUtxos,
    });

    const htlcs = swapServer.htlcs({id: swap.id});

    // The service makes the same HTLC transactions with change to the address
    signed.transactions.forEach(({id, type}) => {
      const htlc = htlcs.find(n => n.type === type);

      const tx = componentsOfTransaction({transaction: htlc.transaction});

      const isChange = n => n.script === swap.change_output_script;

      equal(htlc.id, id, `Service has the ${type} fee rate HTLC transaction`);
      equal(tx.outputs.find(isChange).tokens, change, 'HTLC tx change');
    });

    // The service pays the swap once the channel is ready to use
    await asyncRetry({interval, times}, async () => {
      return await pay({lnd: server.lnd, request: invoice.request});
    });

    // The payment can be reclaimed until it is settled
    await waitForSettledInvoice({id: swap.id, lnd: client.lnd});

    const {address: serviceAddress} = await createChainAddress({
      lnd: server.lnd,
    });

    const asked = once(sub, 'coop_settlement');

    // The service asks the client to cosign a sweep of the swap utxos
    const swept = swapServer.sweep({
      address: serviceAddress,
      fee: sweepFee,
      id: swap.id,
    });

    const [settlement] = await asked;

    // The client cosigns the sweep now that the swap is paid
    const cosigned = await signSwapInCoopSettlement({
      expiry,
      metadata,
      network,
      service,
      id: settlement.id,
      key_family: family,
      key_index: clientKey.index,
      lnd: client.lnd,
      nonces: settlement.nonces,
      prevouts: settlement.prevouts,
      psbt: settlement.psbt,
      service_public_key: registered.service_public_key,
      swaps: [{
        change_output_script: swap.change_output_script,
        id: swap.id,
        tokens: swap.tokens,
        utxos: swapUtxos,
      }],
    });

    const sweep = await swept;

    equal(cosigned.transaction_id, sweep.id, 'Client cosigned the sweep');

    // The service has the client blocks before it publishes and mines
    await waitForSameChainTip({lnds});

    await broadcastTransaction({
      lnd: server.lnd,
      transaction: sweep.transaction,
    });

    // Wait for the service to receive the swept utxos
    const received = await asyncRetry({interval, times}, async () => {
      await server.generate({});

      const {utxos} = await getUtxos({lnd: server.lnd});

      const utxo = utxos.find(n => n.transaction_id === sweep.id);

      if (!utxo || !utxo.confirmation_count) {
        throw new Error('ExpectedSweepConfirmed');
      }

      return utxo;
    });

    equal(received.tokens, swap.tokens - sweepFee, 'Service swept the swap');

    // The client mines its blocks on top of the service blocks
    await waitForSameChainTip({lnds});

    // The swap change is the only utxo at the new shared address
    const [changeUtxo] = await asyncRetry({interval, times}, async () => {
      const {utxos} = await getSharedUtxos({
        network,
        address: swap.change_address,
        lnd: client.lnd,
        min_height: start.current_block_height,
      });

      if (!utxos.length) {
        throw new Error('ExpectedSwapChangeAtChangeAddress');
      }

      return utxos;
    });

    deepEqual(
      {tokens: changeUtxo.tokens, transaction_id: changeUtxo.transaction_id},
      {tokens: change, transaction_id: sweep.id},
      'The swap change is at the new shared address'
    );

    // The service learns about the change utxo at the new shared address
    swapServer.addUtxos({
      utxos: [{...changeUtxo, script: swap.change_output_script}],
    });

    const {address: clientAddress} = await createChainAddress({
      lnd: client.lnd,
    });

    // The client spends the change with the service
    const spend = await spendSharedUtxos({
      expiry,
      metadata,
      network,
      service,
      fee_tokens_per_vbyte: feeRate,
      key_family: family,
      key_index: clientKey.index,
      lnd: client.lnd,
      service_public_key: registered.service_public_key,
      sweep_address: clientAddress,
      utxos: [{
        key_family: swap.change_key_family,
        key_index: swap.change_key_index,
        tokens: changeUtxo.tokens,
        transaction_id: changeUtxo.transaction_id,
        transaction_vout: changeUtxo.transaction_vout,
      }],
    });

    const [spendRequest] = swapServer.requests.serverPsbtWithdrawDeposits;

    const spendDescriptor = spendRequest.deposit_to_client_pubkeys[
      outpoint(changeUtxo)
    ];

    equal(
      bufferAsHex(spendDescriptor.pk_script),
      swap.change_output_script,
      'The spend names the address of the change'
    );

    await broadcastTransaction({
      lnd: client.lnd,
      transaction: spend.transaction,
    });

    // Wait for the client to receive the spent change
    await asyncRetry({interval, times}, async () => {
      await client.generate({});

      const {utxos} = await getUtxos({lnd: client.lnd});

      const utxo = utxos.find(n => n.transaction_id === spend.id);

      if (!utxo || !utxo.confirmation_count) {
        throw new Error('ExpectedChangeSpendConfirmed');
      }
    });

    deepEqual(errors, [], 'No errors from the swap in status subscription');
  } catch (err) {
    equal(err, null, 'Expected no error');
  } finally {
    sub.removeAllListeners();

    service.close();

    swapServer.stop();

    await kill({});
  }

  return;
});
