const EventEmitter = require('events');

const asyncWhilst = require('async/whilst');
const {subscribeToBlocks} = require('ln-service');

const {getChainTip} = require('./../blockstream');

const {now} = Date;
const requestDelayMs = 1000 * 60 * 10;
const tickDelayMs = 20;

/** Subscribe to blocks

  Either lnd or request method is required
  A network is required if request method is used
  The request method is used when there is no lnd or when lnd fails

  {
    [delay]: <Poll Delay Milliseconds Number> // default 10 minutes
    [lnd]: <Authenticated LND API Object>
    [network]: <Network Name String>
    [request]: <Request Function>
  }

  @throws
  <Error>

  @returns
  <EventEmitter Object>

  @event 'block'
  {
    height: <Block Height Number>
    id: <Block Hash String>
  }
*/
module.exports = ({delay, lnd, network, request}) => {
  if (!lnd && !request) {
    throw new Error('ExpectedLndOrRequestToSubscribeToBlocks');
  }

  if (!!request && !network) {
    throw new Error('ExpectedNetworkNameToSubscribeToBlocks');
  }

  let currentId;
  const emitter = new EventEmitter();
  let lastAttempt = Number();

  // Poll the API for the chain tip while there are block listeners
  const poll = () => asyncWhilst(
    cbk => {
      return setTimeout(() => {
        return cbk(null, !!emitter.listenerCount('block'));
      },
      tickDelayMs);
    },
    cbk => {
      if (now() - lastAttempt < (delay || requestDelayMs)) {
        return cbk();
      }

      return getChainTip({network, request}, (err, res) => {
        lastAttempt = now();

        // An error is only emitted when there are error listeners
        if (!!err && !!emitter.listenerCount('error')) {
          emitter.emit('error', err);
        }

        // Exit early with error
        if (!!err) {
          return cbk(err);
        }

        // Exit early when the tip is unchanged, a reorg changes the block id
        if (currentId === res.id) {
          return cbk();
        }

        currentId = res.id;

        emitter.emit('block', {height: res.height, id: res.id});

        return cbk();
      });
    },
    cbk => emitter.removeAllListeners()
  );

  // Exit early when the API is the only source of blocks
  if (!lnd) {
    poll();

    return emitter;
  }

  try {
    const sub = subscribeToBlocks({lnd});

    sub.on('block', ({height, id}) => {
      // The API does not repeat the block that lnd gave last
      currentId = id;

      return emitter.emit('block', {height, id});
    });

    sub.on('error', err => {
      // Exit early when the API takes over, the lnd failure is not emitted
      if (!!request) {
        sub.removeAllListeners();

        return poll();
      }

      // Exit early when there are no error listeners
      if (!emitter.listenerCount('error')) {
        return;
      }

      return emitter.emit('error', err);
    });

    emitter.on('removeListener', () => {
      // Exit early when there are still listeners
      if (!!emitter.listenerCount('block')) {
        return;
      }

      return sub.removeAllListeners();
    });
  } catch (err) {
    // Without a request function, nothing takes over from an lnd that throws
    if (!request) {
      throw err;
    }

    poll();
  }

  return emitter;
};
