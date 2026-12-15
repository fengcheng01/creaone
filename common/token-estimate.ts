/**
 * 按字符估算 token 数，供不上报用量的外部引擎（ACP）使用：
 * 中日韩字符约 1 字符 1 token，其余按 4 字符 1 token。
 */
export function estimateTokens(text: string): number {
  return Math.ceil(tokenWeight(text));
}

export function tokenWeight(text: string) {
  let cjk = 0;
  for (const char of text) if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(char)) cjk += 1;
  return cjk + (text.length - cjk) / 4;
}

