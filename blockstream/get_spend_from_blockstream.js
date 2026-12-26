const asyncAuto = require('async/auto');
const asyncify = require('async/asyncify');
const {componentsOfTransaction} = require('@alexbosworth/blockchain');
const {idForTransaction} = require('@alexbosworth/blockchain');
const {returnResult} = require('asyncjs-util');

const {apis} = require('./conf/blockstream-info');

const isHash = n => typeof n === 'string' && /^[0-9A-F]{64}$/i.test(n);
const {isInteger} = Number;

/** Get a spend of an outpoint from Blockstream

  {
    network: <Network Name String>
    request: <Request Function>
    transaction_id: <Transaction Id Hex String>
    transaction_vout: <Transaction Output Index Number>
  }

  @returns via cbk or Promise
  {
    [transaction]: <Transaction Hex String>
  }
*/
module.exports = (args, cbk) => {
  return new Promise((resolve, reject) => {
    return asyncAuto({
      // Check arguments
      validate: cbk => {
        if (!args.network || !apis[args.network]) {
          return cbk([400, 'ExpectedKnownNetworkNameToGetSpend']);
        }

        if (!args.request) {
          return cbk([400, 'ExpectedRequestFunctionToGetSpend']);
        }

        if (!isHash(args.transaction_id)) {
          return cbk([400, 'ExpectedTransactionIdToGetSpend']);
        }

        if (!isInteger(args.transaction_vout) || args.transaction_vout < 0) {
          return cbk([400, 'ExpectedTransactionOutputIndexToGetSpend']);
        }

        return cbk();
      },

      // Get the spend
      getSpend: ['validate', ({}, cbk) => {
        const id = args.transaction_id;
        const vout = args.transaction_vout;

        const url = `${apis[args.network]}/tx/${id}/outspend/${vout}`;

        return args.request({url, json: true}, (err, r, res) => {
          if (!!err) {
            return cbk([503, 'UnexpectedErrorGettingSpend', {err}]);
          }

          if (!r) {
            return cbk([503, 'UnexpectedEmptyResponseGettingSpend']);
          }

          if (r.statusCode !== 200) {
            return cbk([503, 'UnexpectedStatusCodeGettingSpend']);
          }

          if (!res) {
            return cbk([503, 'ExpectedResponseForSpendDataQuery']);
          }

          // Exit early when there is no spend
          if (res.spent === false) {
            return cbk();
          }

          if (res.spent !== true) {
            return cbk([503, 'ExpectedSpendStatusInSpendDataQuery']);
          }

          if (!res.status) {
            return cbk([503, 'ExpectedSpendTransactionStatusInSpendResult']);
          }

          // Exit early when the spend is not confirmed
          if (!res.status.confirmed) {
            return cbk();
          }

          if (!isHash(res.txid)) {
            return cbk([503, 'ExpectedTransactionIdOfSpendInResponse']);
          }

          return cbk(null, res.txid);
        });
      }],

      // Get the raw spending transaction
      getTransaction: ['getSpend', ({getSpend}, cbk) => {
        // Exit early when there is no spend
        if (!getSpend) {
          return cbk();
        }

        const url = `${apis[args.network]}/tx/${getSpend}/hex`;

        return args.request({url}, (err, r, res) => {
          if (!!err) {
            return cbk([503, 'UnexpectedErrorGettingSpend', {err}]);
          }

          if (!r) {
            return cbk([503, 'UnexpectedEmptyResponseGettingSpend']);
          }

          if (r.statusCode !== 200) {
            return cbk([503, 'UnexpectedStatusCodeGettingSpend']);
          }

          if (!res) {
            return cbk([503, 'ExpectedRawHexTransactionForTxLookup']);
          }

          return cbk(null, res);
        });
      }],

      // Parse the raw transaction for its id and the outputs that it spends
      parsed: ['getTransaction', asyncify(({getTransaction}) => {
        // Exit early when there is no spend
        if (!getTransaction) {
          return;
        }

        const transaction = getTransaction;

        try {
          const {id} = idForTransaction({transaction});
          const {inputs} = componentsOfTransaction({transaction});

          return {id, inputs};
        } catch (err) {
          throw [503, 'ExpectedRawTransactionInSpendResponse'];
        }
      })],

      // Check that the raw transaction is the spend of the output
      transaction: [
        'getSpend',
        'getTransaction',
        'parsed',
        ({getSpend, getTransaction, parsed}, cbk) =>
      {
        // Exit early when there is no spend
        if (!parsed) {
          return cbk(null, {});
        }

        // The raw transaction has to be the transaction that the spend names
        if (parsed.id !== getSpend.toLowerCase()) {
          return cbk([503, 'ExpectedSpendingTransactionInSpendResponse']);
        }

        const id = args.transaction_id.toLowerCase();

        // The ids of the transactions that inputs spend are in lowercase hex
        const spends = parsed.inputs.filter(input => input.id === id);

        // An input of the spending transaction has to spend the output
        if (!spends.some(n => n.vout === args.transaction_vout)) {
          return cbk([503, 'ExpectedSpendOfOutputInSpendingTransaction']);
        }

        return cbk(null, {transaction: getTransaction});
      }],
    },
    returnResult({reject, resolve, of: 'transaction'}, cbk));
  });
};
