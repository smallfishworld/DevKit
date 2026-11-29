/* SFTP + 超大日志分析器单元测试，esbuild 打包后在 node 跑 */
const { execSync } = require('node:child_process')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')

execSync(
  `npx esbuild "${path.join(__dirname, 'sftp-logviewer-entry.js')}" --bundle --platform=node --external:electron --outfile="${path.join(__dirname, '.sftp-logviewer-test.cjs')}" --log-level=error`,
  { cwd: ROOT, stdio: 'inherit' }
)
require('./.sftp-logviewer-test.cjs')
