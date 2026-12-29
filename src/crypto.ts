import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';

export interface Sealed {
  nonce: Uint8Array;
  data: Uint8Array;
}

/** `name` is authenticated with the contents, so a record can't be passed off as another. */
export function seal(key: Uint8Array, name: string, plain: Uint8Array): Sealed {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`remora/1/${name}`));
  return {
    nonce,
    data: Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]),
  };
}

export function open(key: Uint8Array, name: string, sealed: Sealed): Buffer {
  const data = Buffer.from(sealed.data);
  if (data.length < 16) throw new Error('This record is too short');
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.nonce, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(`remora/1/${name}`));
  decipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]);
}

export interface KdfParams {
  n: number;
  r: number;
  p: number;
}

export const KDF: KdfParams = { n: 2 ** 17, r: 8, p: 1 };

export function keyFromPassphrase(
  passphrase: string,
  salt: Uint8Array,
  { n, r, p }: KdfParams = KDF,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      passphrase.normalize('NFKC'),
      salt,
      32,
      { N: n, r, p, maxmem: 256 * n * r },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export const sha256 = (text: string | Uint8Array) =>
  createHash('sha256').update(text).digest('hex');

export function sameText(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
}

export const newToken = (prefix: string) => `${prefix}_${randomBytes(24).toString('base64url')}`;
