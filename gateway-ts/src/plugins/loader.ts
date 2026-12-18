import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import AdmZip from "adm-zip";
import { parse as parseYaml } from "yaml";
import { repoRoot } from "../config.js";
import { log } from "../logger.js";
import type { ToolRegistry } from "../registry.js";
import type { ToolDefinition } from "../types.js";

export interface PluginManifest {
  name: string;
  version: string;
  entry: string;
  description?: string;
  enabled?: boolean;
}

export interface PluginModule {
  register(api: PluginApi): void | Promise<void>;
  unregister?(): void | Promise<void>;
}

export interface PluginApi {
  registerTool: (tool: ToolDefinition) => void;
  logger: typeof log;
  repoRoot: string;
}

interface LoadedPlugin {
  manifest: PluginManifest;
  module: PluginModule;
  tools: string[];
}

export interface PluginStatus {
  name: string;
  version: string;
  description?: string;
  enabled: boolean;
  loaded: boolean;
  tools: string[];
  error?: string;
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 200;

/**
 * Loads plugins from disk. Each plugin is a directory with plugin.yaml and an
 * ES module entry that registers tools. Unload drains in-flight calls first.
 */
export class PluginLoader {
  private loaded = new Map<string, LoadedPlugin>();
  private errors = new Map<string, string>();
  private disabled = new Set<string>();
  private watching: ReturnType<typeof setInterval> | null = null;
  private fingerprints = new Map<string, string>();

  constructor(
    private readonly registry: ToolRegistry,
    private readonly dirName: string,
  ) {}

  /**
   * Plugin paths are relative to the gateway package, not the repo root, so the
   * gateway owns its plugins even when it shares a workspace with the agent.
   */
  private dir(): string {
    if (isAbsolute(this.dirName)) return this.dirName;
    return resolve(repoRoot, "gateway-ts", this.dirName);
  }

  async loadAll(): Promise<void> {
    const dir = this.dir();
    if (!existsSync(dir)) {
      log.info("plugin dir not found, skipping", { dir });
      return;
    }
    for (const entry of readdirSync(dir)) {
      const pluginDir = resolve(dir, entry);
      if (!statSync(pluginDir).isDirectory()) continue;
      try {
        await this.loadOne(pluginDir);
      } catch (err) {
        log.error("plugin load failed", { plugin: entry, error: String(err) });
      }
    }
  }

  private statusFor(name: string): PluginStatus {
    const plugin = this.loaded.get(name);
    if (plugin) {
      return {
        name: plugin.manifest.name,
        version: plugin.manifest.version,
        description: plugin.manifest.description,
        enabled: true,
        loaded: true,
        tools: plugin.tools,
      };
    }
    const manifest = this.readManifest(resolve(this.dir(), name));
    return {
      name,
      version: manifest?.version ?? "",
      description: manifest?.description,
      enabled: !this.disabled.has(name),
      loaded: false,
      tools: [],
      error: this.errors.get(name),
    };
  }

  private fingerprint(pluginDir: string): string {
    const manifestPath = resolve(pluginDir, "plugin.yaml");
    const m = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : "";
    const entryPath = resolve(pluginDir, "index.mjs");
    const e = existsSync(entryPath) ? String(statSync(entryPath).mtimeMs) : "";
    return `${m}|${e}`;
  }

  async loadOne(pluginDir: string): Promise<void> {
    const manifestPath = resolve(pluginDir, "plugin.yaml");
    if (!existsSync(manifestPath)) throw new Error("missing plugin.yaml");
    const manifest = parseYaml(readFileSync(manifestPath, "utf8")) as PluginManifest;
    if (!manifest?.name || !manifest?.entry) throw new Error("plugin.yaml needs name and entry");
    if (!ID_RE.test(String(manifest.name))) throw new Error("plugin.yaml name must be lowercase letters, digits, - or _");
    if (!manifest.version) throw new Error("plugin.yaml needs version");
    if (this.loaded.has(manifest.name)) throw new Error(`plugin already loaded: ${manifest.name}`);
    const entryPath = resolve(pluginDir, manifest.entry);
    if (!existsSync(entryPath)) throw new Error(`entry not found: ${manifest.entry}`);
    const mod = (await import(`${pathToFileURL(entryPath).href}?t=${Date.now()}`)) as PluginModule;
    if (typeof mod.register !== "function") throw new Error("plugin must export register(api)");
    const tools: string[] = [];
    const api: PluginApi = {
      registerTool: (tool) => {
        this.registry.register({ ...tool, plugin: manifest.name, source: "plugin" });
        tools.push(tool.name);
      },
      logger: log,
      repoRoot,
    };
    await mod.register(api);
    this.loaded.set(manifest.name, { manifest, module: mod, tools });
    this.disabled.delete(manifest.name);
    this.errors.delete(manifest.name);
    this.fingerprints.set(manifest.name, this.fingerprint(pluginDir));
    log.info("plugin loaded", { plugin: manifest.name, version: manifest.version, tools: tools.length });
  }

  async unload(name: string): Promise<void> {
    const plugin = this.loaded.get(name);
    if (!plugin) return;
    await this.registry.drainAndUnregisterPlugin(name);
    try {
      await plugin.module.unregister?.();
    } catch (err) {
      log.error("plugin unregister threw", { plugin: name, error: String(err) });
    }
    this.loaded.delete(name);
    this.fingerprints.delete(name);
    log.info("plugin unloaded", { plugin: name });
  }

  private readManifest(pluginDir: string): PluginManifest | null {
    const manifestPath = resolve(pluginDir, "plugin.yaml");
    if (!existsSync(manifestPath)) return null;
    try {
      const parsed = parseYaml(readFileSync(manifestPath, "utf8")) as PluginManifest;
      return parsed && parsed.name ? parsed : null;
    } catch {
      return null;
    }
  }

  private ensureDir(): string {
    const dir = this.dir();
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private resolvePluginDir(name: string): string {
    if (!ID_RE.test(name)) throw new Error("无效的插件名称");
    const dir = this.dir();
    const target = resolve(dir, name);
    if (relative(dir, target).startsWith("..") || target === dir) {
      throw new Error("无效的插件路径");
    }
    return target;
  }

  async setEnabled(name: string, enabled: boolean): Promise<PluginStatus> {
    const pluginDir = this.resolvePluginDir(name);
    if (!existsSync(pluginDir)) throw new Error("插件不存在");
    if (enabled) {
      this.disabled.delete(name);
      this.errors.delete(name);
      if (!this.loaded.has(name)) {
        try {
          await this.loadOne(pluginDir);
        } catch (err) {
          this.errors.set(name, String(err));
          await this.unload(name);
          log.error("plugin enable failed", { plugin: name, error: String(err) });
          return this.statusFor(name);
        }
      }
    } else {
      await this.unload(name);
      this.disabled.add(name);
    }
    return this.statusFor(name);
  }

  async remove(name: string): Promise<void> {
    const pluginDir = this.resolvePluginDir(name);
    if (!existsSync(pluginDir)) throw new Error("插件不存在");
    await this.unload(name);
    rmSync(pluginDir, { recursive: true, force: true });
    this.disabled.delete(name);
    this.errors.delete(name);
  }

  async installZip(filename: string, dataBase64: string): Promise<string> {
    if (!filename.toLowerCase().endsWith(".zip")) throw new Error("插件包需要是 .zip");
    const raw = Buffer.from(String(dataBase64 || ""), "base64");
    if (!raw.length) throw new Error("插件包为空");
    if (raw.length > MAX_UPLOAD_BYTES) throw new Error("插件包过大");
    const zip = new AdmZip(raw);
    const entries = zip.getEntries();
    if (entries.length > MAX_ARCHIVE_ENTRIES) throw new Error("插件包内文件过多");
    const files = entries.filter((entry) => !entry.isDirectory);
    const total = files.reduce((sum, entry) => sum + entry.header.size, 0);
    if (total > MAX_ARCHIVE_BYTES) throw new Error("插件包解压后过大");
    const manifestEntry = files.find((entry) => basename(entry.entryName) === "plugin.yaml");
    if (!manifestEntry) throw new Error("插件包中没有 plugin.yaml");
    const manifest = parseYaml(manifestEntry.getData().toString("utf8")) as PluginManifest;
    if (!manifest?.name || !ID_RE.test(String(manifest.name))) {
      throw new Error("plugin.yaml 需要有效的 name");
    }
    const name = String(manifest.name);
    const target = this.resolvePluginDir(name);
    const dir = this.ensureDir();
    const temporary = resolve(dir, `.install-${name}-${Date.now()}`);
    rmSync(temporary, { recursive: true, force: true });
    mkdirSync(temporary, { recursive: true });
    const prefix = manifestEntry.entryName.slice(0, -"plugin.yaml".length);
    try {
      for (const entry of files) {
        const rel = prefix && entry.entryName.startsWith(prefix)
          ? entry.entryName.slice(prefix.length)
          : entry.entryName;
        const destination = resolve(temporary, rel);
        if (relative(temporary, destination).startsWith("..") || destination === temporary) {
          throw new Error("插件包包含非法路径");
        }
        mkdirSync(resolve(destination, ".."), { recursive: true });
        writeFileSync(destination, entry.getData());
      }
      if (existsSync(target)) {
        const backup = resolve(dir, `.backup-${name}-${Date.now()}`);
        renameSync(target, backup);
        try {
          renameSync(temporary, target);
          rmSync(backup, { recursive: true, force: true });
        } catch (err) {
          renameSync(backup, target);
          throw err;
        }
      } else {
        renameSync(temporary, target);
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
    await this.unload(name);
    this.disabled.delete(name);
    this.errors.delete(name);
    try {
      await this.loadOne(target);
    } catch (err) {
      this.errors.set(name, String(err));
      log.error("plugin install load failed", { plugin: name, error: String(err) });
    }
    return name;
  }

  /** Polls plugin dirs so editing a plugin picks up without a restart. */
  watch(intervalMs = 5000): void {
    if (this.watching) return;
    this.watching = setInterval(() => {
      void this.scan().catch((err) => log.error("plugin scan failed", { error: String(err) }));
    }, intervalMs);
    this.watching.unref?.();
  }

  stopWatching(): void {
    if (this.watching) clearInterval(this.watching);
    this.watching = null;
  }

  private async scan(): Promise<void> {
    const dir = this.dir();
    if (!existsSync(dir)) {
      // The whole plugin dir vanished: nothing to load, everything to release.
      for (const name of [...this.loaded.keys()]) await this.unload(name);
      return;
    }

    // A plugin whose directory is gone must be released too, otherwise its
    // tools stay registered and callable forever.
    const present = new Set<string>();
    const candidates: Array<{ name: string; pluginDir: string }> = [];
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(".")) continue;
      const pluginDir = resolve(dir, entry);
      if (!statSync(pluginDir).isDirectory()) continue;
      const parsed = this.readManifest(pluginDir);
      if (!parsed?.name) continue;
      present.add(parsed.name);
      candidates.push({ name: parsed.name, pluginDir });
    }
    for (const name of [...this.loaded.keys()]) {
      if (!present.has(name)) {
        log.info("plugin dir removed, unloading", { plugin: name });
        await this.unload(name);
      }
    }

    for (const { name, pluginDir } of candidates) {
      if (this.disabled.has(name)) continue;
      const current = this.loaded.get(name);
      const fp = this.fingerprint(pluginDir);
      if (!current) {
        try {
          await this.loadOne(pluginDir);
        } catch (err) {
          log.error("hot load failed", { plugin: name, error: String(err) });
        }
      } else if (this.fingerprints.get(name) !== fp) {
        log.info("plugin changed, reloading", { plugin: name });
        await this.unload(name);
        try {
          await this.loadOne(pluginDir);
        } catch (err) {
          this.errors.set(name, String(err));
          log.error("hot reload failed", { plugin: name, error: String(err) });
        }
      }
    }
  }

  list(): PluginStatus[] {
    const dir = this.dir();
    const names = new Set<string>([...this.loaded.keys(), ...this.disabled, ...this.errors.keys()]);
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir)) {
        if (entry.startsWith(".")) continue;
        const pluginDir = resolve(dir, entry);
        if (!statSync(pluginDir).isDirectory()) continue;
        const manifest = this.readManifest(pluginDir);
        if (manifest?.name) names.add(manifest.name);
      }
    }
    return [...names].sort().map((name) => this.statusFor(name));
  }
}
