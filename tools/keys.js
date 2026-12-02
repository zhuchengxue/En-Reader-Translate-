/* 生成 Ed25519 密钥对，用于兑换码 token 的签名/验签。
 * 产物：
 * - worker/keys.private.txt  -> 私钥 JWK（gitignore，仅服务端用；配到 Cloudflare 环境变量 REDEEM_PRIVATE_KEY）
 * - 终端打印公钥 JWK，复制到 js/license.js 的 LICENSE_PUBLIC_KEY
 *
 * 运行：node tools/keys.js
 */
const { webcrypto } = require('crypto');
const fs = require('fs');
const path = require('path');

(async () => {
  const { publicKey, privateKey } = await webcrypto.subtle.generateKey(
    { name: 'Ed25519' },
    true,
    ['sign', 'verify']
  );
  const pubJwk = await webcrypto.subtle.exportKey('jwk', publicKey);
  const privJwk = await webcrypto.subtle.exportKey('jwk', privateKey);

  const privPath = path.join(__dirname, '..', 'worker', 'keys.private.txt');
  fs.mkdirSync(path.dirname(privPath), { recursive: true });
  fs.writeFileSync(privPath, JSON.stringify(privJwk), { mode: 0o600 });

  const pubEmbed = JSON.stringify({ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x });
  console.log('\n✅ 私钥已写入:', privPath, '（请将其内容配到 Cloudflare 环境变量 REDEEM_PRIVATE_KEY，切勿提交到仓库）');
  console.log('\n📋 把下面的公钥复制到 js/license.js 的 LICENSE_PUBLIC_KEY：\n');
  console.log(pubEmbed);
  console.log('');
})().catch(e => { console.error(e); process.exit(1); });
