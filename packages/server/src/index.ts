import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const config = loadConfig();

  // Auto-detect built Web UI dist if WEB_DIST_DIR wasn't explicitly set
  if (!config.webDistDir) {
    const candidate = path.resolve(__dirname, '../../web/dist');
    if (fs.existsSync(candidate)) {
      config.webDistDir = candidate;
    }
  }

  const ctx = await buildApp(config, { logger: true });

  if (ctx.generatedInitialPassword) {
    console.log('\n============================================================');
    console.log('  xiaomusic-listen 首次启动：已生成随机初始管理员密码');
    console.log(`  初始密码: ${ctx.generatedInitialPassword}`);
    console.log('  请在 Web UI 首次登录后立即修改此密码。');
    console.log('============================================================\n');
  }

  await ctx.app.listen({ host: config.host, port: config.port });
  console.log(
    `xiaomusic-listen listening on http://${config.host}:${config.port} (PUBLIC_BASE_URL=${config.publicBaseUrl})`
  );

  const onSignal = () => {
    void ctx.shutdown().finally(() => process.exit(0));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
