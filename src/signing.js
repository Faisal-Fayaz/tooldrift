// Baseline signing: Ed25519 detached signatures over the canonical snapshot.
//
// `accept` records *that* a human approved a baseline (approval stamp). A
// signature proves *which key* approved it, and lets CI verify that the
// baseline in git is the one that was reviewed — not swapped for a poisoned
// server's surface with a fresh approval stamp typed in by hand.
//
//   tooldrift keygen --out-dir .tooldrift/keys        # once, keep private key offline
//   tooldrift sign --baseline snap.json --key .tooldrift/keys/tooldrift.key
//   tooldrift check --baseline snap.json --public-key .tooldrift/keys/tooldrift.pub --require-signature -- …

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stableStringify } from './snapshot.js';

export const SIGNATURE_ALG = 'ed25519';

export function signingPayload(snapshot) {
  return stableStringify({
    server: snapshot.server ?? null,
    instructions: snapshot.instructions ?? null,
    tools: snapshot.tools ?? [],
    prompts: snapshot.prompts ?? [],
    resources: snapshot.resources ?? [],
  });
}

export function publicKeyFingerprint(publicKeyPem) {
  const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

export async function generateSigningKeys(outDir) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  await mkdir(outDir, { recursive: true });
  const keyPath = join(outDir, 'tooldrift.key');
  const pubPath = join(outDir, 'tooldrift.pub');
  await writeFile(keyPath, privatePem, { mode: 0o600 });
  await chmod(keyPath, 0o600).catch(() => {});
  await writeFile(pubPath, publicPem);
  return { keyPath, pubPath, fingerprint: publicKeyFingerprint(publicPem) };
}

export function signSnapshot(snapshot, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  const signature = cryptoSign(null, Buffer.from(signingPayload(snapshot), 'utf8'), key);
  const publicPem = key.type === 'private' ? createPublicKey(key).export({ type: 'spki', format: 'pem' }) : null;
  return {
    alg: SIGNATURE_ALG,
    fingerprint: publicPem ? publicKeyFingerprint(publicPem) : null,
    surfaceHash: snapshot.surfaceHash ?? null,
    contentHash: snapshot.contentHash ?? null,
    signedAt: new Date().toISOString(),
    signature: signature.toString('base64'),
  };
}

export function verifySnapshotSignature(snapshot, sigObj, publicKeyPem) {
  if (!sigObj || typeof sigObj !== 'object') return { ok: false, reason: 'signature file is not a JSON object' };
  if (sigObj.alg !== SIGNATURE_ALG) return { ok: false, reason: `unsupported signature alg "${sigObj.alg}"` };
  if (sigObj.surfaceHash !== (snapshot.surfaceHash ?? null) || sigObj.contentHash !== (snapshot.contentHash ?? null)) {
    return { ok: false, reason: 'signature was made for a different snapshot (hash mismatch) — baseline changed after signing' };
  }
  let pub;
  try {
    pub = createPublicKey(publicKeyPem);
  } catch (err) {
    return { ok: false, reason: `unusable public key: ${err.message}` };
  }
  if (sigObj.fingerprint && sigObj.fingerprint !== publicKeyFingerprint(publicKeyPem)) {
    return { ok: false, reason: 'public key fingerprint does not match the signing key' };
  }
  let ok = false;
  try {
    ok = cryptoVerify(null, Buffer.from(signingPayload(snapshot), 'utf8'), pub, Buffer.from(String(sigObj.signature ?? ''), 'base64'));
  } catch (err) {
    return { ok: false, reason: `signature verification errored: ${err.message}` };
  }
  return ok ? { ok: true } : { ok: false, reason: 'signature does not verify against this snapshot and public key' };
}

export async function loadSignatureFile(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read signature ${path}: ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`cannot parse signature ${path}: ${err.message}`);
  }
}

export async function saveSignatureFile(path, sigObj) {
  await writeFile(path, `${JSON.stringify(sigObj, null, 2)}\n`, 'utf8');
}

export async function readPublicKey(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read public key ${path}: ${err.message}`);
  }
}

export async function readPrivateKey(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read private key ${path}: ${err.message}`);
  }
}
