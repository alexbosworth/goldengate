const {createHash} = require('node:crypto');
const {equal} = require('node:assert').strict;
const {promisify} = require('node:util');
const {randomBytes} = require('node:crypto');
const test = require('node:test');

const asyncRetry = require('async/retry');
const asyncTimeout = require('async/timeout');
const {componentsOfTransaction} = require('@alexbosworth/blockchain');
const {createChainAddress} = require('ln-service');
const {getChainTransactions} = require('ln-service');
const {getHeight} = require('ln-service');
const {getPublicKey} = require('ln-service');
const {getUtxos} = require('ln-service');
const {idForTransaction} = require('@alexbosworth/blockchain');
const {parsePaymentRequest} = require('ln-service');
const {payViaPaymentRequest} = require('ln-service');
const {spawnLoopServerDocker} = require('ln-docker-daemons');

const {attemptTaprootClaim} = require('./../../');
const {broadcastTransaction} = require('./../../');
const {createSwapOut} = require('./../../');
const {getCoopSignedTx} = require('./../../');
const {getSwapOutQuote} = require('./../../');
const {getSwapOutTerms} = require('./../../');
const {lightningLabsSwapAuth} = require('./../../');
const {lightningLabsSwapService} = require('./../../');
const {makePrivateKey} = require('./../../script');
const {releaseSwapOutSecret} = require('./../../');
const {spawnLightningPair} = require('./../macros');
const swapKey = require('./../../script/get_public_key');
const {taprootSwapOutHtlc} = require('./../macros');
const {waitForSameChainTip} = require('./../macros');

const bufferAsHex = buffer => buffer.toString('hex');
const capacity = 5e6;
const family = 805;
const feeRate = 2;
const {floor} = Math;
const fundDelayMs = 1000 * 60;
const interval = 50;
const maturity = 100;
const maxFeeMultiplier = 1000;
const network = 'btcregtest';
const paymentsTimeoutMs = 1000 * 60 * 2;
const settled = promise => promise.then(res => ({res}), err => ({err}));
const sha256 = secret => createHash('sha256').update(secret).digest('hex');
const signTimes = 600;
const times = 2400;

// The index of the output of a transaction that pays to an output script
const outputIndex = ({script, transaction}) => {
  const {outputs} = componentsOfTransaction({transaction});

  return outputs.findIndex(n => n.script === script);
};

// Find a transaction that pays to an output script
const findPayment = ({script, transactions}) => {
  return transactions.find(({transaction}) => {
    return outputIndex({script, transaction}) !== -1;
  });
};

// Wait for the service to fund the HTLC that the client derives
const waitForFunding = async ({lnd, script}) => {
  return await asyncRetry({interval, times}, async () => {
    const {transactions} = await getChainTransactions({lnd});

    const tx = findPayment({script, transactions});

    if (!tx) {
      throw new Error('ExpectedServiceToFundSwapHtlc');
    }

    return tx;
  });
};

// Mine blocks until the funding of an HTLC confirms
const confirmFunding = async ({id, node}) => {
  return await asyncRetry({interval, times}, async () => {
    await node.generate({});

    const {transactions} = await getChainTransactions({lnd: node.lnd});

    const tx = transactions.find(n => n.id === id);

    if (!tx || !tx.is_confirmed) {
      throw new Error('ExpectedHtlcFundingConfirmed');
    }

    return tx;
  });
};

// Wait for payments, a payment that is never settled would hang the test
const waitForPayments = async payments => {
  const wait = asyncTimeout(async () => {
    return await Promise.all(payments);
  },
  paymentsTimeoutMs);

  return await promisify(wait)();
};

// Swap outs with the regtest Lightning Labs service are claimed and co-swept
test(`Swap out with the regtest swap service`, async () => {
  const {kill, nodes} = await spawnLightningPair({capacity});

  const [client, server] = nodes;

  const {metadata} = lightningLabsSwapAuth({});

  try {
    // The service funds HTLCs with coins of its LND, which need to mature
    await server.generate({count: maturity});

    await waitForSameChainTip({lnds: [client.lnd, server.lnd]});

    await client.generate({count: maturity});

    await waitForSameChainTip({lnds: [client.lnd, server.lnd]});

    // The service uses the LND of the server node, and follows its chain
    const loopServer = await spawnLoopServerDocker({
      chain_socket: server.docker.chain_socket,
      lnd_cert: server.docker.cert,
      lnd_docker_host: server.docker.docker_host,
      lnd_macaroon: server.docker.macaroon,
    });

    // The swap client connects with TLS, which the TLS socket provides
    const {service} = lightningLabsSwapService({
      network,
      cert: loopServer.cert,
      socket: loopServer.tls_socket,
    });

    try {
      // The service takes requests once it is connected to its LND
      const terms = await asyncRetry({interval, times}, async () => {
        return await getSwapOutTerms({metadata, service});
      });

      const claimKey = makePrivateKey({}).private_key;
      const coopKey = await getPublicKey({family, lnd: client.lnd});
      const height = await getHeight({lnd: client.lnd});
      const secrets = {claim: randomBytes(32), coop: randomBytes(32)};
      const spread = terms.max_cltv_delta - terms.min_cltv_delta;

      // The swaps time out halfway between the shortest and longest timeouts
      const delta = terms.min_cltv_delta + floor(spread / 2);

      const claimPublicKey = swapKey({private_key: claimKey}).public_key;
      const timeout = height.current_block_height + delta;
      const tokens = terms.min_tokens;

      // Make a swap at its quoted cost and pay it, the service holds payments
      const makeSwap = async ({key, secret}) => {
        // The service needs the payments before the publication deadline
        const fundAt = new Date(Date.now() + fundDelayMs).toISOString();
        const hash = sha256(secret);

        const quote = await getSwapOutQuote({
          metadata,
          service,
          timeout,
          tokens,
          delay: fundAt,
        });

        // The payment requests cannot ask for more than the quote
        const swap = await createSwapOut({
          hash,
          metadata,
          network,
          service,
          timeout,
          tokens,
          fund_at: fundAt,
          max_deposit: quote.deposit,
          max_fee: quote.fee,
          public_key: key,
        });

        const fund = parsePaymentRequest({request: swap.swap_fund_request});

        equal(fund.id, hash, 'The swap payment pays to the swap hash');

        const prepaying = settled(payViaPaymentRequest({
          lnd: client.lnd,
          request: swap.swap_execute_request,
        }));

        const paying = settled(payViaPaymentRequest({
          lnd: client.lnd,
          request: swap.swap_fund_request,
        }));

        const htlc = taprootSwapOutHtlc({
          hash,
          timeout,
          claim_public_key: key,
          service_public_key: swap.service_public_key,
        });

        return {hash, htlc, paying, prepaying, swap, payment: fund.payment};
      };

      // The client claims one swap alone, it uses a key it has itself
      const claimed = await makeSwap({
        key: claimPublicKey,
        secret: secrets.claim,
      });

      // The client sweeps the other swap with the service, with an LND key
      const coop = await makeSwap({
        key: coopKey.public_key,
        secret: secrets.coop,
      });

      const claimScript = claimed.htlc.output_script;
      const coopScript = coop.htlc.output_script;

      const [claimFunding, coopFunding] = await Promise.all([
        waitForFunding({lnd: server.lnd, script: claimScript}),
        waitForFunding({lnd: server.lnd, script: coopScript}),
      ]);

      const claimTx = await confirmFunding({
        id: claimFunding.id,
        node: server,
      });

      const coopTx = await confirmFunding({id: coopFunding.id, node: server});

      // The client sees the HTLCs and mines on top of the service blocks
      await waitForSameChainTip({lnds: [client.lnd, server.lnd]});

      const chainTip = await getHeight({lnd: client.lnd});

      const claimVout = outputIndex({
        script: claimScript,
        transaction: claimTx.transaction,
      });

      const coopVout = outputIndex({
        script: coopScript,
        transaction: coopTx.transaction,
      });

      const claimHtlc = componentsOfTransaction({
        transaction: claimTx.transaction,
      });

      const coopHtlc = componentsOfTransaction({
        transaction: coopTx.transaction,
      });

      equal(claimHtlc.outputs[claimVout].tokens, tokens, 'Claim HTLC tokens');
      equal(coopHtlc.outputs[coopVout].tokens, tokens, 'Coop HTLC tokens');

      const {address} = await createChainAddress({lnd: client.lnd});

      // The client gives the service the preimage before it sweeps the HTLC
      await releaseSwapOutSecret({
        metadata,
        service,
        secret: bufferAsHex(secrets.coop),
      });

      // The service settles the swap payment with the released preimage
      const [coopPrepay, coopPayment] = await waitForPayments([
        coop.prepaying,
        coop.paying,
      ]);

      equal(coopPrepay.err, undefined, 'The client pays the coop prepay');
      equal(coopPayment.err, undefined, 'The client pays the coop swap');
      equal(coopPayment.res.secret, bufferAsHex(secrets.coop), 'Coop is paid');

      // The service signs once it knows that the swap payment is settled
      const signed = await asyncRetry({
        interval,
        times: signTimes,
      },
      async () => {
        return await getCoopSignedTx({
          metadata,
          network,
          service,
          tokens,
          fee_tokens_per_vbyte: feeRate,
          funding_hash: coop.hash,
          funding_payment: coop.payment,
          key_family: family,
          key_index: coopKey.index,
          lnd: client.lnd,
          output_script: coopScript,
          public_keys: [coop.swap.service_public_key],
          root_hash: coop.htlc.root_hash,
          script_branches: coop.htlc.branches,
          sweep_address: address,
          transaction_id: coopTx.id,
          transaction_vout: coopVout,
        });
      });

      const sweep = componentsOfTransaction({transaction: signed.transaction});

      const [sweepInput] = sweep.inputs;

      equal(sweepInput.witness.length, 1, 'A coop sweep is a key spend');

      // The chain only takes the sweep when the joint signature is valid
      await broadcastTransaction({
        lnd: client.lnd,
        transaction: signed.transaction,
      });

      // The client claims the other HTLC with the preimage
      const claim = await attemptTaprootClaim({
        network,
        tokens,
        claim_script: claimed.htlc.claim,
        current_height: chainTip.current_block_height,
        deadline_height: timeout,
        external_key: claimed.htlc.external_key,
        internal_key: claimed.htlc.internal_key,
        lnd: client.lnd,
        max_fee_multiplier: maxFeeMultiplier,
        min_fee_rate: feeRate,
        output_script: claimScript,
        private_key: claimKey,
        script_branches: claimed.htlc.branches,
        secret: bufferAsHex(secrets.claim),
        start_height: chainTip.current_block_height,
        sweep_address: address,
        transaction_id: claimTx.id,
        transaction_vout: claimVout,
      });

      const claimId = idForTransaction({transaction: claim.transaction}).id;
      const coopId = idForTransaction({transaction: signed.transaction}).id;

      // Wait for the claim and the cooperative sweep to confirm
      await asyncRetry({interval, times}, async () => {
        await client.generate({});

        const {utxos} = await getUtxos({lnd: client.lnd});

        const confirmed = utxos.filter(n => !!n.confirmation_count);

        const ids = confirmed.map(n => n.transaction_id);

        if (!ids.includes(claimId)) {
          throw new Error('ExpectedHtlcClaimConfirmed');
        }

        if (!ids.includes(coopId)) {
          throw new Error('ExpectedCoopSweepConfirmed');
        }
      });

      // The service settles the swap payment with the preimage of the claim
      const [prepay, payment] = await waitForPayments([
        claimed.prepaying,
        claimed.paying,
      ]);

      equal(prepay.err, undefined, 'The client pays the prepay');
      equal(payment.err, undefined, 'The client pays for the swap');
      equal(payment.res.secret, bufferAsHex(secrets.claim), 'Swap is settled');
    } catch (err) {
      equal(err, null, 'Expected no error');
    } finally {
      service.close();

      await loopServer.kill({});
    }
  } finally {
    await kill();
  }

  return;
});
