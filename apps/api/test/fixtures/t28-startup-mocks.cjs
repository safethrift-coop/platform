const { EventEmitter } = require('node:events');
const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');

SecretsManagerClient.prototype.send = async function (command) {
  return {
    ARN: command.input.SecretId,
    VersionId: 't28-test-version',
    SecretString: JSON.stringify({
      connectionString: process.env.T28_TEST_SECRET_URL,
    }),
  };
};

// The API cases only exercise database startup and HTTP route registration.
require('ioredis');
require.cache[require.resolve('ioredis')].exports = class FixtureRedis extends (
  EventEmitter
) {
  async quit() {}
};
