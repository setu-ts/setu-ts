/**
 * Reading of the `idp.certs` option while the plugin registers. Internal.
 *
 * node-saml first reads a certificate when a response arrives, so an unreadable
 * or weak one would be found by the first user. `node:crypto` is imported here,
 * when a `saml` provider is configured, because node-saml needs it as well.
 *
 * Validity dates are not checked: SAML trusts the configured key, not the dates.
 *
 * @module
 */

import { AuthPluginConfigurationError } from '../errors.ts';
import { withRealLineBreaks } from '../utils/pem.ts';
import { MIN_RSA_BITS } from '../utils/rsa-size.ts';

const BEGIN = '-----BEGIN CERTIFICATE-----';
const END = '-----END CERTIFICATE-----';

/**
 * Checks every configured certificate and returns it as PEM, so the library
 * verifies against the certificate that was checked.
 *
 * @param name - The provider's name, for the error
 * @param certs - PEM certificates, or their base64 text without the PEM lines
 * @returns The certificates as PEM
 * @throws {AuthPluginConfigurationError} When an entry is not one readable X.509
 *   certificate with an RSA key of at least 2048 bits; names the entry's position
 */
export async function readCertificates(
  name: string,
  certs: readonly string[],
): Promise<readonly string[]> {
  const { X509Certificate } = await import('node:crypto');
  return certs.map((cert, index) => {
    const refuse = (reason: string): never => {
      throw new AuthPluginConfigurationError(
        `auth-plugin: signIn['${name}'] idp.certs[${index}] ${reason}`,
      );
    };
    const text = withRealLineBreaks(cert).trim();
    if (text.split('-----BEGIN ').length > 2) {
      refuse('holds more than one PEM block; give each certificate its own entry');
    }
    let parsed: InstanceType<typeof X509Certificate>;
    try {
      parsed = new X509Certificate(text.startsWith('-----') ? text : `${BEGIN}\n${text}\n${END}`);
    } catch {
      return refuse('is not a readable X.509 certificate in PEM form');
    }
    const key = parsed.publicKey;
    const bits = key.asymmetricKeyDetails?.modulusLength;
    if (key.asymmetricKeyType !== 'rsa' || bits === undefined) {
      return refuse('must hold an RSA key');
    }
    if (bits < MIN_RSA_BITS) {
      refuse(`holds an RSA key of ${bits} bits; at least ${MIN_RSA_BITS} are needed`);
    }
    return parsed.toString();
  });
}
