import { createHash } from "node:crypto";

interface NapCatResponse<T> {
  code?: number;
  message?: string;
  data?: T;
}

class NapCatRequestError extends Error {
  constructor(readonly status: number, readonly detail: string | undefined) {
    super(`NapCat WebUI 请求失败（HTTP ${status}）`);
  }

  get unauthorized(): boolean {
    return this.status === 401 || this.status === 403 || this.detail === "Unauthorized";
  }
}

export class NapCatWebui {
  private session?: { base: string; token: string; expiresAt: number; credential: Promise<string> };

  async post<T>(base: string, token: string, path: string): Promise<T | undefined> {
    base = base.replace(/\/+$/, "");
    const session = this.getSession(base, token);
    const credential = await session.credential;
    try {
      return await this.request<T>(base, path, {}, credential);
    } catch (error) {
      if (!(error instanceof NapCatRequestError)) throw error;
      if (error.unauthorized) {
        if (this.session === session) this.session = undefined;
        const renewed = await this.getSession(base, token).credential;
        return this.request<T>(base, path, {}, renewed);
      }
      if (error.detail === "QRCode Get Error" && path === "/QQLogin/GetQQLoginQrcode") return undefined;
      if (error.detail === "QQ Is Logined" && path === "/QQLogin/GetQQLoginQrcode") return undefined;
      if (error.detail === "QQ Is Logined") throw new Error("QQ 已登录，无需刷新二维码，请检查 OneBot 连接状态");
      throw error;
    }
  }

  private getSession(base: string, token: string) {
    if (!token) throw new Error("未配置 NapCat WebUI Token");
    const cached = this.session;
    if (cached?.base === base && cached.token === token && cached.expiresAt > Date.now()) return cached;
    const session = { base, token, expiresAt: Date.now() + 50 * 60_000, credential: this.login(base, token) };
    this.session = session;
    void session.credential.catch(() => {
      session.expiresAt = Date.now() + 30_000;
    });
    return session;
  }

  private async login(base: string, token: string): Promise<string> {
    const hash = createHash("sha256").update(`${token}.napcat`).digest("hex");
    try {
      const data = await this.request<{ Credential?: string; require2FA?: boolean }>(base, "/auth/login", { hash });
      if (data?.require2FA) throw new Error("NapCat WebUI 已启用二次验证，请打开协议端控制台登录");
      if (typeof data?.Credential !== "string" || !data.Credential) throw new Error("NapCat WebUI 未返回登录凭证");
      return data.Credential;
    } catch (error) {
      if (error instanceof NapCatRequestError) {
        if (error.detail === "login rate limit") throw new Error("NapCat WebUI 登录频率受限，请稍后重试");
        if (error.unauthorized || error.detail === "token is invalid") {
          throw new Error("NapCat WebUI Token 不匹配，请检查 webui.json 或 NAPCAT_WEBUI_TOKEN");
        }
      }
      throw error;
    }
  }

  private async request<T>(base: string, path: string, body: object, credential?: string): Promise<T | undefined> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (credential) headers.Authorization = `Bearer ${credential}`;
    let res: Response;
    try {
      res = await fetch(`${base}/api${path}`, {
        method: "POST", headers, body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000), redirect: "error",
      });
    } catch {
      throw new Error("无法连接 NapCat WebUI，请检查 NapCat 是否运行及网关连接地址");
    }
    const response = await res.json().catch(() => null) as NapCatResponse<T> | null;
    if (!res.ok || response?.code !== 0) throw new NapCatRequestError(res.status, response?.message);
    return response.data;
  }
}
