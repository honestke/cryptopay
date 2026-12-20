import { secp256k1 } from "@noble/curves/secp256k1.js";
import { HDKey } from "@scure/bip32";
import { type Address, bytesToHex } from "viem";
import { publicKeyToAddress } from "viem/accounts";

export class XpubError extends Error {}

/**
 * Validates an extended PUBLIC key. Private keys are refused outright: the
 * gateway is watch-only and must never be able to move a merchant's funds.
 */
export function parseXpub(xpub: string): HDKey {
  const trimmed = xpub.trim();
  if (/^[xyztuv]prv/i.test(trimmed)) {
    throw new XpubError("That is a PRIVATE key. Never share it. Send the account's extended public key (xpub) instead.");
  }
  let key: HDKey;
  try {
    key = HDKey.fromExtendedKey(trimmed);
  } catch {
    throw new XpubError("Not a valid extended public key");
  }
  if (key.privateKey) throw new XpubError("Private keys are not accepted");
  if (key.depth !== 3) {
    throw new XpubError("Use the account-level xpub (path m/44'/60'/0'), as wallets export it");
  }
  return key;
}

/** The EVM address at receive path 0/index under the account xpub. */
export function deriveAddress(account: HDKey, index: number): Address {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) throw new Error("index out of range");
  const child = account.deriveChild(0).deriveChild(index);
  const uncompressed = secp256k1.Point.fromBytes(child.publicKey!).toBytes(false);
  return publicKeyToAddress(bytesToHex(uncompressed));
}
