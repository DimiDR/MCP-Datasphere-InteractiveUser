import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { TokenPersistence, TokenSet } from "./oauth.js";
import { resolveSecretRef } from "./tenant-registry.js";

/**
 * AES-256-GCM with a 32-byte master key. Ciphertexts are bound to their purpose and slot via AAD, so a
 * file copied from user A's slot to user B's slot does not decrypt. Previous keys decrypt only (rotation).
 */
export class VaultCipher {
  private readonly keys: Array<{ kid: string; key: Buffer }>;

  constructor(current: Buffer, previous: Buffer[] = []) {
    for (const k of [current, ...previous]) if (k.length !== 32) throw new Error("Vault keys must be exactly 32 bytes.");
    this.keys = [current, ...previous].map((key) => ({ kid: createHash("sha256").update(key).digest("hex").slice(0, 8), key }));
  }

  /** Derived key for a separate purpose (connect tickets, OAuth state) - never the token key itself. */
  derive(purpose: string): VaultCipher {
    const derive = (key: Buffer) => Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), `dsp-mcp:${purpose}`, 32));
    return new VaultCipher(derive(this.keys[0].key), this.keys.slice(1).map((k) => derive(k.key)));
  }

  encrypt(plaintext: string, aad: string): string {
    const { kid, key } = this.keys[0];
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return ["v1", kid, iv.toString("base64url"), data.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
  }

  /** Returns null for tampered, foreign or undecryptable input (never throws on attacker-controlled data). */
  decrypt(token: string, aad: string): string | null {
    const parts = typeof token === "string" ? token.split(".") : [];
    if (parts.length !== 5 || parts[0] !== "v1") return null;
    const entry = this.keys.find((k) => k.kid === parts[1]);
    if (!entry) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", entry.key, Buffer.from(parts[2], "base64url"));
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(Buffer.from(parts[4], "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(parts[3], "base64url")), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }

  /** True if the ciphertext was produced with a previous key and should be re-encrypted. */
  isStale(token: string): boolean {
    return token.split(".")[1] !== this.keys[0].kid;
  }
}

function parseKey(raw: string, source: string): Buffer {
  const value = raw.trim();
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== 32) throw new Error(`${source} must be 32 bytes, base64 or 64 hex characters (generate: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))").`);
  return key;
}

/** DSP_VAULT_KEY, DSP_VAULT_KEY_REF or DSP_VAULT_KEY_FILE (current); DSP_VAULT_KEY_PREVIOUS (comma separated, decrypt only). */
export function cipherFromEnv(env: NodeJS.ProcessEnv = process.env): VaultCipher | null {
  let raw = env.DSP_VAULT_KEY?.trim();
  // CF / Credential Store: DSP_VAULT_KEY_REF=vcap:<service>/<key> (or env:/file:)
  if (!raw && env.DSP_VAULT_KEY_REF?.trim()) raw = resolveSecretRef(env.DSP_VAULT_KEY_REF.trim(), process.cwd(), env);
  if (!raw && env.DSP_VAULT_KEY_FILE?.trim()) {
    try { raw = readFileSync(env.DSP_VAULT_KEY_FILE.trim(), "utf8"); } catch { throw new Error("DSP_VAULT_KEY_FILE is not readable."); }
  }
  if (!raw) return null;
  const previous = (env.DSP_VAULT_KEY_PREVIOUS ?? "").split(",").map((s) => s.trim()).filter(Boolean)
    .map((k) => parseKey(k, "DSP_VAULT_KEY_PREVIOUS"));
  return new VaultCipher(parseKey(raw, "DSP_VAULT_KEY"), previous);
}

const fileName = (slotKey: string) => `${createHash("sha256").update(slotKey).digest("hex")}.tok`;

/** Encrypted file per slot (tenant|principal-hash). File names reveal neither tenant nor user. */
export class FileTokenVault implements TokenPersistence {
  constructor(private readonly dir: string, private readonly cipher: VaultCipher) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* best effort on Windows */ }
  }

  private path(key: string): string {
    return join(this.dir, fileName(key));
  }

  load(key: string): TokenSet | null {
    const path = this.path(key);
    if (!existsSync(path)) return null;
    const sealed = readFileSync(path, "utf8").trim();
    const plain = this.cipher.decrypt(sealed, `token:${key}`);
    if (!plain) return null;
    try {
      const token = JSON.parse(plain) as TokenSet;
      if (this.cipher.isStale(sealed)) this.save(key, token);
      return token;
    } catch {
      return null;
    }
  }

  save(key: string, token: TokenSet): void {
    const path = this.path(key);
    const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, this.cipher.encrypt(JSON.stringify(token), `token:${key}`), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  }

  delete(key: string): void {
    rmSync(this.path(key), { force: true });
  }
}

/** Process memory only: tokens are lost on restart and users reconnect. Nothing is written to disk. */
export class MemoryTokenVault implements TokenPersistence {
  private store = new Map<string, TokenSet>();
  load(key: string): TokenSet | null { return this.store.get(key) ?? null; }
  save(key: string, token: TokenSet): void { this.store.set(key, token); }
  delete(key: string): void { this.store.delete(key); }
}

/** DSP_VAULT = file (default, needs a key) | memory. DSP_VAULT_DIR default <root>/.vault */
export function vaultFromEnv(root: string, env: NodeJS.ProcessEnv = process.env): { vault: TokenPersistence; cipher: VaultCipher | null; kind: "file" | "memory" } {
  const kind = env.DSP_VAULT?.trim() || "file";
  if (kind !== "file" && kind !== "memory") throw new Error("DSP_VAULT must be file or memory.");
  const cipher = cipherFromEnv(env);
  if (kind === "memory") return { vault: new MemoryTokenVault(), cipher, kind };
  if (!cipher) throw new Error("Per-user tenants need an encrypted token vault: set DSP_VAULT_KEY (32 bytes, base64) or DSP_VAULT_KEY_FILE, or DSP_VAULT=memory.");
  const rawDir = env.DSP_VAULT_DIR?.trim();
  const dir = rawDir ? (isAbsolute(rawDir) ? rawDir : resolve(root, rawDir)) : join(root, ".vault");
  return { vault: new FileTokenVault(dir, cipher), cipher, kind };
}
