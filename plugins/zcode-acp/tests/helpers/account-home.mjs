// Test-only preload (node --import): makes os.userInfo().homedir, the account home the
// bridge always protects, a fixture directory, so no test walks the real ~/.zcode.
import { createRequire, syncBuiltinESMExports } from 'node:module';

const require = createRequire(import.meta.url);
const os = require('node:os');
const fixture = process.env.ZCODE_ACP_TEST_ACCOUNT_HOME;
if (fixture) {
  const userInfo = os.userInfo;
  os.userInfo = (options) => ({ ...userInfo(options), homedir: fixture });
  syncBuiltinESMExports();
}
