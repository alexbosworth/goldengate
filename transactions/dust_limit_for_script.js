const dustRelayTokensPerVbyte = 3;
const legacySpendVbytes = 148;
const maxWitnessProgramBytes = 42;
const minWitnessProgramBytes = 4;
const opSixteen = 0x60;
const opTrue = 0x51;
const valueBytes = 8;
const witnessSpendVbytes = 67;

/** Get the dust limit of an output: outputs below it are not relayed

  This is the Bitcoin Core dust rule at its default 3 sat/vB dust relay fee:
  the fee to make the output and to spend it later. That makes 546 for P2PKH,
  540 for P2SH, 294 for P2WPKH and 330 for P2WSH and P2TR outputs

  {
    script: <Output Script Hex String>
  }

  @returns
  {
    tokens: <Dust Limit Tokens Number>
  }
*/
module.exports = ({script}) => {
  const bytes = Buffer.from(script, 'hex');

  // An output has its value, the size of its script and then its script
  const sizeBytes = bytes.length < 253 ? 1 : 3;

  const outputVbytes = valueBytes + sizeBytes + bytes.length;

  // A witness program is a version and a push of the rest of the script
  const isWitnessProgram = () => {
    if (bytes.length < minWitnessProgramBytes) {
      return false;
    }

    if (bytes.length > maxWitnessProgramBytes) {
      return false;
    }

    const [version, pushBytes] = bytes;

    if (version !== 0 && (version < opTrue || version > opSixteen)) {
      return false;
    }

    return pushBytes + 2 === bytes.length;
  };

  // Spending a witness program puts the signature in the discounted witness
  const spendVbytes = isWitnessProgram() ? witnessSpendVbytes :
    legacySpendVbytes;

  return {tokens: (outputVbytes + spendVbytes) * dustRelayTokensPerVbyte};
};
