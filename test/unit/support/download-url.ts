import expect from 'unexpected';
import config from 'config';

import { downloadURL, isPrivateIP } from '../../../app/support/download-url';

describe('downloadURL SSRF protection', () => {
  describe('isPrivateIP', () => {
    for (const ip of [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
    ]) {
      it(`should classify ${ip} as private`, () => {
        expect(isPrivateIP(ip), 'to be true');
      });
    }

    for (const ip of [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '2606:2800:220:1:248:1893:25c8:1946',
      '::ffff:8.8.8.8',
    ]) {
      it(`should classify ${ip} as public`, () => {
        expect(isPrivateIP(ip), 'to be false');
      });
    }
  });

  describe('downloadURL', () => {
    let origAllowPrivateIPs: boolean;

    beforeEach(() => {
      origAllowPrivateIPs = config.downloadURL.allowPrivateIPs;
      config.downloadURL.allowPrivateIPs = false;
    });

    afterEach(() => {
      config.downloadURL.allowPrivateIPs = origAllowPrivateIPs;
    });

    it('should reject non-http protocols', async () => {
      await expect(
        downloadURL('file:///etc/passwd'),
        'to be rejected with',
        'Unsupported URL protocol',
      );
    });

    for (const url of [
      'http://127.0.0.1/secret',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/secret',
    ]) {
      it(`should reject private URL ${url} with a generic error`, async () => {
        await expect(downloadURL(url), 'to be rejected with', 'Unable to download file');
      });
    }
  });
});
