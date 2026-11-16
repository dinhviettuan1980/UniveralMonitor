import { ConfigError, loadConfig } from './config/env.js';
import { createLogger } from './logger.js';
import { bootstrap } from './app/bootstrap.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      console.error('Xem .env.example để biết ý nghĩa từng biến.');
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }
  const log = createLogger({ level: config.env.LOG_LEVEL, pretty: config.env.LOG_PRETTY });
  try {
    await bootstrap(config, log);
  } catch (err) {
    log.fatal({ err }, 'Khởi động thất bại');
    await new Promise((r) => setTimeout(r, 200));
    process.exit(1);
  }
}

void main();
