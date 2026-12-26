
const {
  closeConnection,
  migrationConnectionOptions,
  mysql,
  parseArguments,
  requireConfirmedDatabase,
  runtimeConfig
} = require('./db-cli-config');

const { runMigrations } = require('../src/db/migration-runner');

function parseMigrationOptions(args) {
  const retryFlag = '--retry-failed-version';
  const retryIndex = args.indexOf(retryFlag);

  let retryFailedVersion = null;
  let baseArgs = args;

  if (retryIndex !== -1) {
    if (
      args.indexOf(retryFlag, retryIndex + 1) !== -1 ||
      !args[retryIndex + 1] ||
      !/^[1-9]\d*$/.test(args[retryIndex + 1])
    ) {
      throw new Error(
        'Use --retry-failed-version followed by one positive migration version.'
      );
    }

    retryFailedVersion = Number(args[retryIndex + 1]);

    if (!Number.isSafeInteger(retryFailedVersion)) {
      throw new Error('Invalid retry migration version.');
    }

    baseArgs = [
      ...args.slice(0, retryIndex),
      ...args.slice(retryIndex + 2)
    ];
  }

  const options = parseArguments(baseArgs, [
    'database',
    'confirm-database'
  ]);

  return {
    ...options,
    retryFailedVersion
  };
}

async function main() {
  const config = runtimeConfig();

  const options = parseMigrationOptions(
    process.argv.slice(2)
  );

  requireConfirmedDatabase(config, options);

  let connection;

  try {
    connection = await mysql.createConnection(
      migrationConnectionOptions(config)
    );

    const result = await runMigrations({
      connection,
      databaseName: config.dbName,
      retryFailedVersion: options.retryFailedVersion
    });

    console.log(
      `Migrations complete: ${result.applied} applied.`
    );
  } finally {
    await closeConnection(connection);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('Migration command failed:', error);

    if (error.cause) {
      console.error('Underlying database error:', error.cause);
    }

    process.exitCode = 1;
  });
}

module.exports = {
  parseMigrationOptions
};