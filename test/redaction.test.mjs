import assert from 'node:assert/strict';
import test from 'node:test';
import { redactSensitiveText } from '../src/shared/redaction.ts';

test('D-2：共享脱敏覆盖 Basic、JWT、AWS、GitLab、AIza、pk-、预签名 URL 与跨行 PEM（保留行数）', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  const input = [
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    `token=${jwt}`,
    'aws=AKIAIOSFODNN7EXAMPLE alt=ASIAIOSFODNN7EXAMPLE',
    'gitlab=glpat-1234567890abcdef',
    'google=AIzaSyDummyKey1234567890abcdef',
    'stripe=pk-1234567890abcdef1234',
    'https://bucket.s3.amazonaws.com/file?X-Amz-Signature=deadbeef&X-Amz-Credential=abc',
  ].join('\n');
  const out = redactSensitiveText(input, {});
  for (const leaked of [
    'dXNlcjpwYXNzd29yZA==', jwt, 'AKIAIOSFODNN7EXAMPLE', 'ASIAIOSFODNN7EXAMPLE',
    'glpat-1234567890abcdef', 'AIzaSyDummyKey1234567890abcdef', 'pk-1234567890abcdef1234',
    'deadbeef',
  ]) {
    assert.equal(out.includes(leaked), false, `不应泄露凭据: ${leaked}`);
  }
  assert.match(out, /\[已隐藏\]/u);
  assert.match(redactSensitiveText('Basic dXNlcjpwYXNzd29yZA==', {}), /^Basic \[已隐藏\]$/u);
  assert.match(out, /X-Amz-Signature|\[已隐藏\]/u);

  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEA12345',
    'abcdef1234567890',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const redactedPem = redactSensitiveText(pem, {});
  assert.equal(redactedPem.split('\n').length, pem.split('\n').length, '跨行 PEM 脱敏必须保持原始行数');
  assert.equal(redactedPem.includes('MIIEowIBAAKCAQEA12345'), false);
  assert.equal(redactedPem.includes('BEGIN RSA PRIVATE KEY'), false);
});
