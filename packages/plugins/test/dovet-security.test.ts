/**
 * Security regression tests for Dovet SSRF validation and client error redaction (`dovet-security.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { DovetRelayClient, DovetRelayError, normalizeDovetServerUrl } from '../src/index.js';

describe('@osmat/plugins Dovet SSRF validation & secret redaction', () => {
  it('blocks IPv4, IPv6-mapped, IPv4-compatible, SIIT, NAT64, AWS IPv6 IMDS, and trailing-dot metadata URLs', () => {
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/latest/meta-data/',
      'https://169.254.0.1/',
      'https://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'https://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data/',
      'https://[::169.254.169.254]/',
      'https://[::a9fe:a9fe]/',
      'https://[::ffff:0:169.254.169.254]/',
      'https://[::ffff:0:a9fe:a9fe]/',
      'https://[64:ff9b::169.254.169.254]/',
      'https://[64:ff9b::a9fe:a9fe]/',
      'https://[fd00:ec2::254]/latest/meta-data/',
      'https://[fd00:0ec2:0000:0000:0000:0000:0000:0254]/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://metadata.google.internal./computeMetadata/v1/',
      'https://METADATA.GOOGLE.INTERNAL.../computeMetadata/v1/',
      'https://metadata.goog/',
      'https://metadata.goog./',
    ];

    for (const url of blockedUrls) {
      let caught: unknown;
      try {
        normalizeDovetServerUrl(url);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected ${url} to be blocked`).toBeInstanceOf(DovetRelayError);
      expect((caught as DovetRelayError).code, `unexpected error code for ${url}`).toBe('DOVET_METADATA_BLOCKED');
    }
  });

  it('preserves valid localhost, LAN, Tailnet, and HTTPS relays while rejecting public plaintext HTTP', () => {
    expect(normalizeDovetServerUrl('http://localhost:8080/')).toBe('http://localhost:8080');
    expect(normalizeDovetServerUrl('http://localhost.:8080/')).toBe('http://localhost.:8080');
    expect(normalizeDovetServerUrl('http://127.0.0.1:8080/relay/')).toBe('http://127.0.0.1:8080/relay');
    expect(normalizeDovetServerUrl('http://[::1]:8080/')).toBe('http://[::1]:8080');
    expect(normalizeDovetServerUrl('http://10.0.0.8:8080')).toBe('http://10.0.0.8:8080');
    expect(normalizeDovetServerUrl('http://172.16.4.2:8080')).toBe('http://172.16.4.2:8080');
    expect(normalizeDovetServerUrl('http://192.168.1.25:8080')).toBe('http://192.168.1.25:8080');
    expect(normalizeDovetServerUrl('http://100.64.12.34:8080')).toBe('http://100.64.12.34:8080');
    expect(normalizeDovetServerUrl('http://dovet.tailnet.ts.net:8080')).toBe('http://dovet.tailnet.ts.net:8080');
    expect(normalizeDovetServerUrl('http://nas.local:8080')).toBe('http://nas.local:8080');
    expect(normalizeDovetServerUrl('https://relay.example.com/v2/')).toBe('https://relay.example.com/v2');

    let caught: unknown;
    try {
      normalizeDovetServerUrl('http://relay.example.com');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DovetRelayError);
    expect((caught as DovetRelayError).code).toBe('DOVET_HTTPS_REQUIRED');
  });

  it('redacts authCode and Bearer tokens across network, HTTP 500, JSON envelope, stream, and probe errors', async () => {
    const secret = 'dovet-secret-token-2026-xyz';
    const bearer = 'eyJhbGciOiJIUzI1NiJ9.payload.sig';

    // 1. Network error in request()
    const netClient = new DovetRelayClient({
      serverUrl: 'https://relay.example.com',
      authCode: secret,
      maxRetries: 0,
      fetchImpl: async () => {
        throw new Error(`connect failed with ${secret} and Bearer ${bearer}`);
      },
    });
    await expect(netClient.listRooms()).rejects.toMatchObject({ code: 'DOVET_UNREACHABLE' });
    try {
      await netClient.listRooms();
    } catch (err) {
      const e = err as DovetRelayError;
      expect(e.message).not.toContain(secret);
      expect(e.message).not.toContain(bearer);
      expect(e.detail ?? '').not.toContain(secret);
      expect(e.detail ?? '').not.toContain(bearer);
      expect(e.detail).toContain('***');
    }

    // 2. HTTP 500 response body in request()
    const http500Client = new DovetRelayClient({
      serverUrl: 'https://relay.example.com',
      authCode: secret,
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(`upstream 500 echoed auth=${secret} Authorization: Bearer ${bearer}`, { status: 500 }),
    });
    try {
      await http500Client.listRooms();
      expect.unreachable('expected HTTP 500 to throw');
    } catch (err) {
      const e = err as DovetRelayError;
      expect(e.code).toBe('DOVET_UPSTREAM_ERROR');
      expect(e.message).not.toContain(secret);
      expect(e.detail ?? '').not.toContain(secret);
      expect(e.detail ?? '').not.toContain(bearer);
      expect(e.detail).toContain('***');
    }

    // 3. JSON envelope rejection in readJsonEnvelope()
    const envClient = new DovetRelayClient({
      serverUrl: 'https://relay.example.com',
      authCode: secret,
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 500, msg: `relay rejected key ${secret} (Bearer ${bearer})` }), { status: 200 }),
    });
    try {
      await envClient.listRooms();
      expect.unreachable('expected JSON envelope error to throw');
    } catch (err) {
      const e = err as DovetRelayError;
      expect(e.code).toBe('DOVET_RELAY_REJECTED');
      expect(e.message).not.toContain(secret);
      expect(e.message).not.toContain(bearer);
      expect(e.message).toContain('***');
    }

    // 4. Stream read failure in openFileStream()
    const streamClient = new DovetRelayClient({
      serverUrl: 'https://relay.example.com',
      authCode: secret,
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              throw new Error(`socket reset while streaming ${secret} Bearer ${bearer}`);
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/octet-stream' } },
        ),
    });
    const opened = await streamClient.openFileStream('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'report.bin');
    const reader = opened.stream.getReader();
    try {
      await reader.read();
      expect.unreachable('expected stream read to fail');
    } catch (err) {
      const e = err as DovetRelayError;
      expect(e.code).toBe('DOVET_UNREACHABLE');
      expect(e.message).not.toContain(secret);
      expect(e.message).not.toContain(bearer);
      expect(e.detail ?? '').not.toContain(secret);
      expect(e.detail ?? '').not.toContain(bearer);
    } finally {
      reader.releaseLock();
    }

    // 5. probe() catch fallback
    const probeClient = new DovetRelayClient({
      serverUrl: 'https://relay.example.com',
      authCode: secret,
      maxRetries: 0,
      fetchImpl: async () => {
        throw new Error(`probe failed for ${secret} Bearer ${bearer}`);
      },
    });
    const probeResult = await probeClient.probe();
    expect(probeResult.ok).toBe(false);
    expect(probeResult.message ?? '').not.toContain(secret);
    expect(probeResult.message ?? '').not.toContain(bearer);
    expect(probeResult.message ?? '').toContain('***');
  });
});
