import type { Argon2id } from "./encrypt";

export const browserArgon2id: Argon2id = async (options) => {
  const argon2 = await import(
    "argon2-browser/dist/argon2-bundled.min.js" as any
  );
  const result = await argon2.hash({
    ...options,
    type: argon2.ArgonType.Argon2id,
  });
  return result.hash;
};
