import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
  type KeyObject,
} from 'node:crypto';

// Just enough of X.509 to vouch for a handful of hosts. Node can read certificates, not write them.

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const length = Buffer.from(
    body.length.toString(16).padStart(body.length > 0xff ? 4 : 2, '0'),
    'hex',
  );
  return Buffer.concat([Buffer.from([tag, 0x80 | length.length]), length, body]);
}

const sequence = (...parts: Uint8Array[]) => der(0x30, ...parts);
const octets = (body: Uint8Array) => der(0x04, body);
const TRUE = Buffer.from([0x01, 0x01, 0xff]);

function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number) as [number, number, ...number[]];
  const bytes = [a * 40 + b];
  for (const n of rest) {
    const digits = [n & 0x7f];
    for (let left = n >> 7; left > 0; left >>= 7) digits.unshift((left & 0x7f) | 0x80);
    bytes.push(...digits);
  }
  return der(0x06, Buffer.from(bytes));
}

const integer = (bytes: Buffer) =>
  der(0x02, bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);

const time = (at: Date) =>
  der(
    0x17,
    Buffer.from(
      `${at
        .toISOString()
        .replace(/[-:T]|\.\d+/g, '')
        .slice(2)}`,
    ),
  );
const name = (text: string) =>
  sequence(der(0x31, sequence(oid('2.5.4.3'), der(0x0c, Buffer.from(text)))));

const extension = (id: string, critical: boolean, value: Uint8Array) =>
  sequence(oid(id), ...(critical ? [TRUE] : []), octets(value));

const bits = (unused: number, ...bytes: number[]) => der(0x03, Buffer.from([unused, ...bytes]));
const ECDSA_SHA256 = sequence(oid('1.2.840.10045.4.3.2'));
const keyId = (spki: Buffer) => createHash('sha256').update(spki).digest().subarray(0, 20);
const dns = (host: string) => der(0x82, Buffer.from(host));

export interface Certificate {
  cert: string;
  key: string;
}

export class Authority {
  readonly #key: KeyObject;
  readonly #keyId: Buffer;
  readonly #name: Buffer;
  readonly #made = new Map<string, Certificate>();
  readonly #until = new Date(Date.now() + 30 * 24 * 3600_000);
  readonly cert: string;

  /** An authority that can vouch for these hosts and, by its own certificate, for no others. */
  constructor(hosts: string[]) {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
    this.#key = pair.privateKey;
    this.#keyId = keyId(spki);
    this.#name = name(`Remora, only for one run (${randomBytes(4).toString('hex')})`);
    const permitted = der(0xa0, ...hosts.map((host) => sequence(dns(host))));
    this.cert = this.#sign(this.#name, spki, [
      extension('2.5.29.19', true, sequence(TRUE, integer(Buffer.from([0])))),
      extension('2.5.29.15', true, bits(2, 0x04)),
      extension('2.5.29.14', false, octets(this.#keyId)),
      extension('2.5.29.30', true, sequence(permitted)),
    ]);
  }

  #sign(subject: Buffer, spki: Buffer, extensions: Buffer[]): string {
    const serial = randomBytes(16);
    serial[0] = (serial[0]! & 0x7f) | 0x40;
    const body = sequence(
      der(0xa0, integer(Buffer.from([2]))),
      integer(serial),
      ECDSA_SHA256,
      this.#name,
      sequence(time(new Date(Date.now() - 3600_000)), time(this.#until)),
      subject,
      spki,
      der(0xa3, sequence(...extensions)),
    );
    const signature = sign('sha256', body, this.#key);
    return new X509Certificate(
      sequence(body, ECDSA_SHA256, der(0x03, Buffer.from([0]), signature)),
    ).toString();
  }

  for(host: string): Certificate {
    const known = this.#made.get(host);
    if (known) return known;
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
    const cert = this.#sign(name(host.slice(0, 64)), spki, [
      extension('2.5.29.15', true, bits(7, 0x80)),
      extension('2.5.29.37', false, sequence(oid('1.3.6.1.5.5.7.3.1'))),
      extension('2.5.29.35', false, sequence(der(0x80, this.#keyId))),
      extension('2.5.29.17', false, sequence(dns(host))),
    ]);
    const key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const made = { cert, key };
    this.#made.set(host, made);
    return made;
  }
}
