const asyncRetry = require('async/retry');
const {getInvoice} = require('ln-service');

const interval = 50;
const times = 2400;

/** Wait for an invoice to be settled

  An invoice that released its secret can still be pending its final
  settlement, and its payment can still be reclaimed until it settles

  {
    id: <Invoice Payment Hash Hex String>
    lnd: <Authenticated LND API Object>
  }

  @returns via Promise
*/
module.exports = async ({id, lnd}) => {
  return await asyncRetry({interval, times}, async () => {
    const invoice = await getInvoice({id, lnd});

    if (!invoice.is_confirmed) {
      throw new Error('ExpectedSettledInvoice');
    }

    return;
  });
};
