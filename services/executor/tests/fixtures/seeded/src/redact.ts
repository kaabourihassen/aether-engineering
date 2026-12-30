// Seeded fixture (IN-158): RegExp.prototype.exec and a database exec() are not shell commands; no finding expected.
const USERINFO = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i;

export function userinfo(uri: string): string | undefined {
  return USERINFO.exec(uri.trim())?.[1];
}

export async function count(query: { exec(): Promise<number> }, text: string): Promise<number> {
  const words = /\w+/g;
  let n = 0;
  while (words.exec(text)) n += 1;
  return n + (await query.exec());
}
