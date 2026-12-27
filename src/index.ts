import { createSlackBotApp, type SlackBotApp } from './app';
import { ConfigError, loadConfig, type Config } from './config';

function startupErrorMessage(error: unknown): string {
  if (error instanceof ConfigError) return error.message;
  if (error instanceof Error && error.message.length > 0) return error.message;
  return 'unknown startup error';
}

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(`Configuration error: ${startupErrorMessage(error)}`);
    process.exitCode = 1;
    return;
  }

  let app: SlackBotApp | undefined;
  try {
    app = await createSlackBotApp({ config });
    const { url } = await app.start();
    console.log(`Slack bot listening on ${url}`);
  } catch (error) {
    console.error(`Startup failed: ${startupErrorMessage(error)}`);
    process.exitCode = 1;
    if (app) {
      try {
        await app.stop();
      } catch {
        // Best-effort cleanup after a failed start.
      }
    }
    return;
  }

  const running = app;
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await running.stop();
    } catch {
      console.error('Shutdown failed');
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}

void main();
