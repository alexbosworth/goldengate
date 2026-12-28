const {callbackify} = require('node:util');
const {deepEqual} = require('node:assert').strict;
const {equal} = require('node:assert').strict;
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const asyncRetry = require('async/retry');
const {componentsOfTransaction} = require('@alexbosworth/blockchain');
const {createChainAddress} = require('ln-service');
const {fundPsbt} = require('ln-service');
const {getChainTransactions} = require('ln-service');
const {getWalletInfo} = require('ln-service');
const {idForTransaction} = require('@alexbosworth/blockchain');
const {outputScriptForAddress} = require('@alexbosworth/blockchain');
const {sendToChainOutputScripts} = require('ln-service');
const {signPsbt} = require('ln-service');

const {broadcastTransaction} = require('./../../');
const {getChainFeeRate} = require('./../../');
const {getHeight} = require('./../../');
const {spawnLightningPair} = require('./../macros');
const {subscribeToBlocks} = require('./../../');
const {subscribeToSpend} = require('./../../');
const {waitForSameChainTip} = require('./../macros');

const api = 'https://blockstream.info/regtest/api';
const apiFeeRate = 7;
const capacity = 1e6;
const confirmationTarget = 6;
const delay = 100;
const feeRate = 2;
const interval = 50;
const maturity = 100;
const network = 'btcregtest';
const notFoundCode = 404;
const okCode = 200;
const spendTokens = 100000;
const times = 2400;
const tokens = 200000;

// Find the wallet transaction that spends an output
const findSpend = ({id, transactions, vout}) => {
  return transactions.find(({transaction}) => {
    const {inputs} = componentsOfTransaction({transaction});

    return inputs.some(n => n.id === id && n.vout === vout);
  });
};

// Get the body of an API response from the node, or nothing when not found
const responseBody = async ({heights, lnd, url}) => {
  // The API estimate is not an estimate that an LND gives
  if (url === `${api}/fee-estimates`) {
    return {[confirmationTarget]: apiFeeRate};
  }

  const tip = await getWalletInfo({lnd});

  // Keep the height of a tip, more blocks can come before its lookup
  heights[tip.current_block_hash] = tip.current_block_height;

  if (url === `${api}/blocks/tip/hash`) {
    return tip.current_block_hash;
  }

  if (url === `${api}/blocks/tip/height`) {
    return String(tip.current_block_height);
  }

  const [type, id, detail, vout] = url.slice(`${api}/`.length).split('/');

  if (type === 'block' && !!heights[id]) {
    return {height: heights[id]};
  }

  const wallet = await getChainTransactions({lnd});

  const transactions = wallet.transactions.filter(n => !!n.transaction);

  if (type === 'tx' && detail === 'hex') {
    return (transactions.find(tx => tx.id === id) || {}).transaction;
  }

  // Exit early when the request is not for the spend of an output
  if (type !== 'tx' || detail !== 'outspend') {
    return;
  }

  const spend = findSpend({id, transactions, vout: Number(vout)});

  // Exit early when the output is not spent
  if (!spend) {
    return {spent: false};
  }

  return {
    spent: true,
    status: {confirmed: !!spend.is_confirmed},
    txid: spend.id,
  };
};

// Answer Blockstream API requests from a node, keeping the requested URLs
const blockstreamApi = ({lnd}) => {
  const heights = {};
  const urls = [];

  const request = ({url}, cbk) => {
    urls.push(url);

    return callbackify(responseBody)({heights, lnd, url}, (err, body) => {
      if (!!err) {
        return cbk(err);
      }

      const statusCode = body === undefined ? notFoundCode : okCode;

      return cbk(null, {statusCode}, body);
    });
  };

  return {request, urls};
};

// Chain methods use the API in place of an LND that goes away
test(`Chain API takes over from a stopped LND`, async () => {
  const {kill, nodes} = await spawnLightningPair({capacity});

  const [client, server] = nodes;
  const subs = [];

  const lnds = [client.lnd, server.lnd];

  // Mine a block with the server node, and get the id of the new tip
  const mine = async () => {
    await server.generate({});

    return (await getWalletInfo({lnd: server.lnd})).current_block_hash;
  };

  try {
    await server.generate({count: maturity});

    await waitForSameChainTip({lnds});

    const {address} = await createChainAddress({lnd: server.lnd});
    const {request, urls} = blockstreamApi({lnd: server.lnd});

    const {script} = outputScriptForAddress({address, network});

    // Make an output to watch, the server can spend it
    const deposit = await sendToChainOutputScripts({
      fee_tokens_per_vbyte: feeRate,
      lnd: server.lnd,
      send_to: [{script, tokens}],
    });

    // Wait for the output to confirm
    const confirmed = await asyncRetry({interval, times}, async () => {
      await mine();

      const {transactions} = await getChainTransactions({lnd: server.lnd});

      const tx = transactions.find(n => n.id === deposit.id);

      if (!tx || !tx.is_confirmed) {
        throw new Error('ExpectedOutputToWatchConfirmed');
      }

      return tx;
    });

    await waitForSameChainTip({lnds});

    // Wait for the client LND to be synced, a syncing LND is not relied on
    await asyncRetry({interval, times}, async () => {
      const wallet = await getWalletInfo({lnd: client.lnd});

      if (!wallet.is_synced_to_chain) {
        throw new Error('ExpectedClientSyncedToChain');
      }
    });

    const {outputs} = componentsOfTransaction({
      transaction: confirmed.transaction,
    });

    const vout = outputs.findIndex(n => n.script === script);

    const chain = {network, request, lnd: client.lnd};

    const blocks = [];
    const errors = [];
    const spends = [];

    const blocksSub = subscribeToBlocks({...chain, delay});

    subs.push(blocksSub);

    blocksSub.on('block', block => blocks.push(block));
    blocksSub.on('error', err => errors.push(err));

    const spendSub = subscribeToSpend({
      ...chain,
      delay_ms: delay,
      min_height: confirmed.confirmation_height,
      output_script: script,
      transaction_id: deposit.id,
      transaction_vout: vout,
    });

    subs.push(spendSub);

    spendSub.on('confirmation', spend => spends.push(spend));
    spendSub.on('error', err => errors.push(err));

    // Wait for the subscription to announce a block
    const waitForBlock = async ({id}) => {
      return await asyncRetry({interval, times}, async () => {
        const block = blocks.find(n => n.id === id);

        if (!block) {
          throw new Error('ExpectedBlockFromSubscription');
        }

        return block;
      });
    };

    const lndTip = await getHeight(chain);

    const lndRate = await getChainFeeRate({
      ...chain,
      confirmation_target: confirmationTarget,
    });

    equal(lndRate.tokens_per_vbyte > 0, true, 'Got a fee rate from LND');

    // LND announces a new block while it is running
    const lndBlock = await waitForBlock({id: await mine()});

    equal(lndBlock.height > lndTip.height, true, 'Got a new block from LND');
    deepEqual(urls, [], 'The API is not asked while LND is running');

    // Stop the client LND and its chain
    await client.docker.kill({});

    await rejects(
      getHeight({lnd: client.lnd}),
      ([code]) => code === 503,
      'The client LND is gone'
    );

    // The API announces a new block now that LND is gone
    const apiBlock = await waitForBlock({id: await mine()});

    // Spend the watched output, LND was gone before the spend
    const {psbt} = await fundPsbt({
      fee_tokens_per_vbyte: feeRate,
      inputs: [{transaction_id: deposit.id, transaction_vout: vout}],
      lnd: server.lnd,
      outputs: [{address, tokens: spendTokens}],
    });

    const {transaction} = await signPsbt({psbt, lnd: server.lnd});

    await broadcastTransaction({transaction, lnd: server.lnd});

    // The API has the spend once it confirms
    await asyncRetry({interval, times}, async () => {
      // Exit early when the subscription got the spend
      if (!!spends.length) {
        return;
      }

      await mine();

      throw new Error('ExpectedSpendFromSubscription');
    });

    const [spend] = spends;

    const spendId = idForTransaction({transaction: spend.transaction}).id;

    equal(spendId, idForTransaction({transaction}).id, 'Got the spend');

    // The height and fee rate come from the API too
    const apiTip = await getHeight(chain);

    const apiRate = await getChainFeeRate({
      ...chain,
      confirmation_target: confirmationTarget,
    });

    const serverTip = await getWalletInfo({lnd: server.lnd});

    equal(apiTip.height, serverTip.current_block_height, 'Got API height');
    equal(apiRate.tokens_per_vbyte, apiFeeRate, 'Got the API fee rate');
    equal(apiBlock.height > lndBlock.height, true, 'Got a block from the API');

    // The change from LND to the API repeats no blocks and gives no errors
    const ids = blocks.map(n => n.id);

    equal(new Set(ids).size, ids.length, 'Each block is announced once');
    deepEqual(errors, [], 'The LND failure is not an error');
  } catch (err) {
    equal(err, null, 'Expected no error');
  } finally {
    subs.forEach(n => n.removeAllListeners());

    await kill();
  }

  return;
});
