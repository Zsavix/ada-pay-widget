// SIMULERT lommebok. Bruker Cardanos referansebibliotek (CSL) uavhengig av vår egen CBOR-kode.
// Nøkkelen lages i minnet for hver test og lagres aldri.
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import CSL from "@emurgo/cardano-serialization-lib-nodejs";
import { encodeBech32, FALLBACK_PROTOCOL_PARAMS, type ProtocolParams } from "../src/sdk/index.js";

const big = (v: bigint | number) => CSL.BigNum.from_str(String(v));

export function mockWallet(balances: bigint[] = [5_000_000_000n]) {
  const key = CSL.PrivateKey.generate_ed25519();
  const credential = CSL.Credential.from_keyhash(key.to_public().hash());
  const address = CSL.BaseAddress.new(0, credential, credential).to_address();
  const utxo = (lovelace: bigint, token?: bigint) => {
    const value = CSL.Value.new(big(lovelace));
    if (token !== undefined) {
      const assets = CSL.Assets.new();
      assets.insert(CSL.AssetName.new(Buffer.from("TEST")), big(token));
      const multi = CSL.MultiAsset.new();
      multi.insert(CSL.ScriptHash.from_bytes(Buffer.alloc(28, 3)), assets);
      value.set_multiasset(multi);
    }
    return CSL.TransactionUnspentOutput.new(CSL.TransactionInput.new(CSL.TransactionHash.from_bytes(randomBytes(32)), 0), CSL.TransactionOutput.new(address, value)).to_hex();
  };
  const utxos = balances.map((b) => utxo(b));
  const sign = (unsigned: string) => {
    const hash = CSL.FixedTransaction.from_hex(unsigned).transaction_hash();
    const keys = CSL.Vkeywitnesses.new();
    keys.add(CSL.make_vkey_witness(hash, key));
    const set = CSL.TransactionWitnessSet.new();
    set.set_vkeys(keys);
    return set.to_hex();
  };
  return { changeAddress: address.to_hex(), utxos, utxo, sign };
}

/** Leser en signert transaksjon med CSL og sjekker signatur, gebyr, min-utgang og metadata-hash. */
export function inspect(signed: string, recipient: string, params: ProtocolParams = FALLBACK_PROTOCOL_PARAMS) {
  const fixed = CSL.FixedTransaction.from_hex(signed);
  const tx = CSL.Transaction.from_hex(signed);
  const body = tx.body();
  const aux = tx.auxiliary_data();
  assert.ok(aux, "transaksjonen har metadata");
  assert.equal(body.auxiliary_data_hash()!.to_hex(), CSL.hash_auxiliary_data(aux).to_hex());
  const hash = fixed.transaction_hash();
  const keys = tx.witness_set().vkeys()!;
  assert.ok(keys.len() >= 1);
  assert.ok(keys.get(0).vkey().public_key().verify(hash.to_bytes(), keys.get(0).signature()), "gyldig signatur over kroppen");
  const fee = BigInt(body.fee().to_str());
  const minimum = BigInt(CSL.min_fee(tx, CSL.LinearFee.new(big(params.minFeeA), big(params.minFeeB))).to_str());
  assert.ok(fee >= minimum, "gebyr " + fee + " >= " + minimum);
  assert.ok(fee < minimum + 20_000n, "gebyret er ikke unødig høyt");
  const outputs = Array.from({ length: body.outputs().len() }, (_, i) => body.outputs().get(i));
  for (const out of outputs) {
    assert.ok(BigInt(out.amount().coin().to_str()) >= BigInt(CSL.min_ada_for_output(out, CSL.DataCost.new_coins_per_byte(big(params.coinsPerUtxoByte))).to_str()), "over min-UTxO");
  }
  const to = (address: string) => outputs.filter((o) => o.address().to_hex() === CSL.Address.from_bech32(address).to_hex());
  const paid = to(recipient).reduce((sum, o) => sum + BigInt(o.amount().coin().to_str()), 0n);
  const metadata = aux.metadata()!;
  const message = JSON.parse(CSL.decode_metadatum_to_json_str(metadata.get(big(674))!, CSL.MetadataJsonSchema.NoConversions)) as { msg: string[] };
  return {
    txHash: hash.to_hex(),
    paid,
    fee,
    ttl: BigInt(body.ttl_bignum()!.to_str()),
    message,
    labels: metadata.len(),
    outputs,
    inputs: body.inputs().len(),
    total: outputs.reduce((sum, o) => sum + BigInt(o.amount().coin().to_str()), 0n),
  };
}

export const recipientFor = (fill: number) => encodeBech32("addr_test", Buffer.concat([Buffer.from([0x60]), Buffer.alloc(28, fill)]));
