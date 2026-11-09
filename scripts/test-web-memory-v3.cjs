// 在真实v3副本上重复已有完整K/X浏览器人审验收，不改变默认v1/v2场景。
process.env.WEB_TEST_LEDGER_VERSION='3';
require('./test-web-review.cjs');
