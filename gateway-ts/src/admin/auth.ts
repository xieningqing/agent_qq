import {
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const SESSION_DAYS = 30;
const SCRYPT_KEY_BYTES = 64;
const LOGIN_WINDOW_MS = 5 * 60_000;
const MAX_FAILED_LOGINS = 5;

interface StoredAdmin {
  username: string;
  salt: string;
  hash: string;
  created_at: string;
  password_changed_at: string;
}

interface StoredAuth {
  version: 1;
  admin: StoredAdmin;
  session_secret: string;
}

export class AdminAuthStorageError extends Error {
  readonly statusCode = 503;

  constructor(message: string) {
    super(message);
    this.name = "AdminAuthStorageError";
  }
}

export interface AuthState {
  initialized: boolean;
  authenticated: boolean;
  username?: string;
}

export interface AuthSession {
  cookie: string;
  expiresAt: number;
  username: string;
}

function safeEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function hashPassword(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, SCRYPT_KEY_BYTES);
}

function sessionCookie(token: string, expiresAt: number): string {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  return `agent_qq_admin=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function cookieToken(header: string | undefined): string {
  for (const part of String(header || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === "agent_qq_admin") {
      return part.slice(separator + 1).trim();
    }
  }
  return "";
}

export class AdminAuth {
  private data: StoredAuth | null = null;
  private failedLogins = new Map<string, { count: number; firstAt: number }>();
  private readonly storageError: AdminAuthStorageError | null;

  constructor(
    private readonly path: string | null,
    private readonly internalToken: string,
  ) {
    this.storageError = null;
    try {
      this.load();
    } catch (error) {
      this.storageError = error instanceof AdminAuthStorageError
        ? error
        : new AdminAuthStorageError(String(error));
    }
  }

  private assertStorageHealthy(): void {
    if (this.storageError) throw this.storageError;
  }

  private load(): void {
    if (!this.path || !existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as StoredAuth;
      if (
        parsed?.version === 1
        && parsed.admin?.username
        && parsed.admin.salt
        && parsed.admin.hash
        && parsed.session_secret
      ) {
        this.data = parsed;
      } else {
        throw new Error("invalid admin auth record");
      }
    } catch (error) {
      throw new AdminAuthStorageError(
        `管理员账号文件无法读取（${error instanceof Error ? error.message : String(error)}）。请从备份恢复 ${this.path}。`,
      );
    }
  }

  private persist(): void {
    if (!this.path || !this.data) throw new Error("管理员账号存储不可用");
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomBytes(8).toString("hex")}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.data), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, this.path);
  }

  state(requestHeaders: Record<string, unknown>): AuthState {
    this.assertStorageHealthy();
    const session = this.authenticate(requestHeaders);
    return {
      initialized: !!this.data,
      authenticated: session !== null,
      ...(this.data ? { username: this.data.admin.username } : {}),
    };
  }

  authenticate(requestHeaders: Record<string, unknown>): string | null {
    this.assertStorageHealthy();
    const authorization = String(requestHeaders.authorization ?? "");
    if (this.internalToken && authorization.toLowerCase().startsWith("bearer ")) {
      const presented = authorization.slice(7).trim();
      if (safeEqual(Buffer.from(presented), Buffer.from(this.internalToken))) return "internal";
    }
    if (!this.data) return null;
    const token = cookieToken(String(requestHeaders.cookie ?? ""));
    if (!token) return null;
    const [expires, nonce, signature] = token.split(".");
    const expiresAt = Number(expires);
    if (!expiresAt || expiresAt <= Date.now() || !nonce || !signature) return null;
    const expected = createHmac("sha256", this.data.session_secret)
      .update(`${expiresAt}.${nonce}`)
      .digest("hex");
    if (!safeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    return this.data.admin.username;
  }

  setup(usernameInput: string, passwordInput: string): AuthSession {
    this.assertStorageHealthy();
    if (this.data) throw Object.assign(new Error("管理员账号已初始化"), { statusCode: 409 });
    const username = usernameInput.trim();
    const password = passwordInput;
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
      throw Object.assign(new Error("用户名需为 3～32 位字母、数字、点、横线或下划线"), { statusCode: 400 });
    }
    if (password.length < 10 || password.length > 128) {
      throw Object.assign(new Error("密码长度需为 10～128 位"), { statusCode: 400 });
    }
    const salt = randomBytes(16);
    const now = new Date().toISOString();
    this.data = {
      version: 1,
      admin: {
        username,
        salt: salt.toString("base64"),
        hash: hashPassword(password, salt).toString("base64"),
        created_at: now,
        password_changed_at: now,
      },
      session_secret: randomBytes(32).toString("base64"),
    };
    try {
      this.persist();
    } catch (error) {
      this.data = null;
      throw error;
    }
    return this.createSession();
  }

  login(usernameInput: string, passwordInput: string, remoteAddress = ""): AuthSession {
    this.assertStorageHealthy();
    if (!this.data) throw Object.assign(new Error("管理员账号尚未初始化"), { statusCode: 428 });
    const now = Date.now();
    const attempts = this.failedLogins.get(remoteAddress);
    if (attempts && now - attempts.firstAt > LOGIN_WINDOW_MS) {
      this.failedLogins.delete(remoteAddress);
    } else if (attempts && attempts.count >= MAX_FAILED_LOGINS) {
      throw Object.assign(new Error("登录尝试过多，请 5 分钟后再试"), { statusCode: 429 });
    }
    const salt = Buffer.from(this.data.admin.salt, "base64");
    const expected = Buffer.from(this.data.admin.hash, "base64");
    const actual = hashPassword(passwordInput, salt);
    const usernameMatches = safeEqual(
      createHash("sha256").update(usernameInput.trim()).digest(),
      createHash("sha256").update(this.data.admin.username).digest(),
    );
    if (!usernameMatches || !safeEqual(actual, expected)) {
      const current = this.failedLogins.get(remoteAddress);
      if (!current || now - current.firstAt > LOGIN_WINDOW_MS) {
        this.failedLogins.set(remoteAddress, { count: 1, firstAt: now });
      } else {
        current.count += 1;
      }
      throw Object.assign(new Error("用户名或密码不正确"), { statusCode: 401 });
    }
    this.failedLogins.delete(remoteAddress);
    return this.createSession();
  }

  private createSession(): AuthSession {
    if (!this.data) throw new Error("管理员账号尚未初始化");
    const expiresAt = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
    const nonce = randomBytes(18).toString("base64url");
    const signature = createHmac("sha256", this.data.session_secret)
      .update(`${expiresAt}.${nonce}`)
      .digest("hex");
    return {
      cookie: sessionCookie(`${expiresAt}.${nonce}.${signature}`, expiresAt),
      expiresAt,
      username: this.data.admin.username,
    };
  }
}

export function clearSessionCookie(): string {
  return "agent_qq_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0";
}
