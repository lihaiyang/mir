/**
 * 生成 MIR 热更新 Ed25519 公私钥对并打印配置指引。
 *
 * 用法：
 *   node scripts/gen-hot-update-keys.mjs
 */

import * as crypto from 'node:crypto'

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
})

console.log('=== MIR Hot Update Ed25519 Key Pair ===\n')
console.log('1) 将以下 PUBLIC KEY 填入 src/shared/hotUpdate.ts 的 HOT_UPDATE_PUBLIC_KEY_PEM：')
console.log(publicKey)
console.log('2) 将以下 PRIVATE KEY 配置为 GitHub Actions Secret：MIR_HOT_UPDATE_PRIVATE_KEY（切勿提交到仓库）：')
console.log(privateKey)
