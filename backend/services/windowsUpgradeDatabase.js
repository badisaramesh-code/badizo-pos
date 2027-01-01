const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

function validateUpgradeDatabase(credentials, binding) {
  const runtime = binding?.database;
  if (!runtime || !credentials || !LOOPBACK.has(runtime.host) || !LOOPBACK.has(credentials.host)
    || !/^[A-Za-z0-9_]+$/.test(runtime.database || '') || credentials.database !== runtime.database
    || (credentials.port !== undefined && credentials.port !== 3306)
    || (runtime.port !== undefined && runtime.port !== 3306)) {
    throw Error('Upgrade database differs from the supported local runtime binding.');
  }
  return runtime;
}

async function verifyUpgradeDatabaseIdentity(installer, runtime) {
  const sql = 'SELECT @@server_uuid AS serverUuid, DATABASE() AS databaseName';
  const [[[installed]], [[running]]] = await Promise.all([installer.query(sql), runtime.query(sql)]);
  if (!installed?.serverUuid || installed.serverUuid !== running?.serverUuid
    || installed.databaseName !== running.databaseName) {
    throw Error('Installer and POS runtime do not address the same MySQL database.');
  }
}

function upgradeDumpArguments(defaultsFile, runtime) {
  // CLI endpoint options override any stale host/socket/port in the password file.
  // Installer/backup accounts may legitimately differ from the runtime account.
  return ['--defaults-extra-file=' + defaultsFile, '--protocol=TCP', '--host=' + runtime.host, '--port=3306',
    '--single-transaction', '--routines', '--triggers', '--events', '--hex-blob', runtime.database];
}

async function installGiftOfferInvoiceColumn(connection, expectedDatabase) {
  const [[identity]] = await connection.query('SELECT DATABASE() AS databaseName');
  if (identity?.databaseName !== expectedDatabase) throw Error('Gift offer migration database differs from the POS binding.');
  const sql = `SELECT DATA_TYPE AS dataType, IS_NULLABLE AS isNullable
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoices' AND COLUMN_NAME='gift_offer_json'`;
  let [[column]] = await connection.query(sql);
  if (!column) {
    await connection.query('ALTER TABLE invoices ADD COLUMN gift_offer_json JSON DEFAULT NULL');
    [[column]] = await connection.query(sql);
  }
  if (column?.dataType !== 'json' || column.isNullable !== 'YES') throw Error('Gift offer invoice column could not be verified.');
}

module.exports = { validateUpgradeDatabase, verifyUpgradeDatabaseIdentity, upgradeDumpArguments, installGiftOfferInvoiceColumn };
