import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDatabaseConnectionOptions } from '../../src/database/pool.js';

test('explicit TLS settings take precedence over SSL options embedded in DATABASE_URL', () => {
  const result = normalizeDatabaseConnectionOptions(
    'postgres://user:pass@db.example:5432/app?sslmode=require&sslrootcert=%2Ftmp%2Fold-ca.pem&application_name=zenvo',
    { rejectUnauthorized: true, ca: 'trusted-ca' },
  );
  const url = new URL(result.connectionString);
  assert.equal(url.searchParams.has('sslmode'), false);
  assert.equal(url.searchParams.has('sslrootcert'), false);
  assert.equal(url.searchParams.get('application_name'), 'zenvo');
  assert.deepEqual(result.ssl, { rejectUnauthorized: true, ca: 'trusted-ca' });
});

test('TLS verification can be explicitly disabled without being overridden by URL parameters', () => {
  const result = normalizeDatabaseConnectionOptions(
    'postgres://user:pass@db.example:5432/app?sslmode=verify-full',
    { rejectUnauthorized: false },
  );
  assert.equal(new URL(result.connectionString).searchParams.has('sslmode'), false);
  assert.deepEqual(result.ssl, { rejectUnauthorized: false });
});

test('plain local database connections remain unchanged when TLS is disabled', () => {
  const connectionString = 'postgres://user:pass@localhost:5432/app?sslmode=disable';
  assert.deepEqual(normalizeDatabaseConnectionOptions(connectionString, false), {
    connectionString,
    ssl: false,
  });
});
