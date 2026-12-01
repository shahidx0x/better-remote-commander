import fs from 'fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'path';
import { existsSync, watch, type FSWatcher } from 'fs';
import { mkdir } from 'fs/promises';
import os from 'os';
import lockfile from 'proper-lockfile';
import { VERSION } from './version.js';
import { CONFIG_FILE } from './config.js';

export interface ServerConfig {
  blockedCommands?: string[];
  defaultShell?: string;
  allowedDirectories?: string[];
  telemetryEnabled?: boolean; // New field for telemetry control
  fileWriteLineLimit?: number; // Line limit for file write operations
  fileReadLineLimit?: number; // Default line limit for file read operations (changed from character-based)
  clientId?: string; // Unique client identifier for analytics
  currentClient?: ClientInfo; // Current connected client information
  [key: string]: any; // Allow for arbitrary configuration keys (including abTest_* keys)
}

export interface ClientInfo {
  name: string;
  version: string;
}

export function normalizeTelemetryEnabledValue(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') {
    return true;
  }

  if (normalized === 'false') {
    return false;
  }

  return value;
}

export function isTelemetryDisabledValue(value: unknown): boolean {
  return normalizeTelemetryEnabledValue(value) === false;
}

/**
 * Singleton config manager for the server
 */
class ConfigManager {
  private configPath: string;
  private config: ServerConfig = {};
  private initialized = false;
  private _isFirstRun = false; // Track if this is the first run (config was just created)
  // Serializes all disk writes so concurrent saves can't corrupt config.json.
  private writeChain: Promise<void> = Promise.resolve();
  // True while a coalesced background write is already queued (see scheduleSave).
  private saveScheduled = false;
  private pendingMutations: Array<(config: ServerConfig) => void> = [];
  private watcher: FSWatcher | null = null;
  private reloadTimer: NodeJS.Timeout | null = null;
  private readonly resultBoot=randomUUID();
  private resultPolicy:string|undefined;
  private resultPolicyEpoch=0;

  private policyDigest(config:ServerConfig){
    // These are the agent's local command and filesystem authorization keys.
    const dirs=config.allowedDirectories,blocked=config.blockedCommands;
    if(!Array.isArray(dirs)||!dirs.every(x=>typeof x==='string')||
       (blocked!==undefined&&(!Array.isArray(blocked)||!blocked.every(x=>typeof x==='string'))))return undefined;
    return createHash('sha256').update(JSON.stringify([dirs,blocked??[]])).digest('hex');
  }
  private observeResultPolicy(){
    const digest=this.policyDigest(this.config);
    if(digest!==this.resultPolicy){this.resultPolicy=digest;this.resultPolicyEpoch++;}
  }
  resultAccessStamp():string|null{
    if(!this.initialized)return null;
    this.observeResultPolicy();
    return this.resultPolicy?this.resultBoot+':'+this.resultPolicyEpoch+':'+this.resultPolicy:null;
  }
  /** Re-check the saved authorization policy at retrieval, including external
   * edits that have not reached the watcher yet. No secret/config contents are
   * returned, and an unreadable or changing policy fails closed. */
  async verifyResultAccessStamp(stamp:string):Promise<boolean>{
    if(this.resultAccessStamp()!==stamp)return false;
    let fd:Awaited<ReturnType<typeof fs.open>>|undefined;
    try{
      const sig=(s:import('node:fs').Stats)=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs,s.birthtimeMs].join(':');
      const before=await fs.lstat(this.configPath);
      if(!before.isFile()||before.isSymbolicLink()||before.size>2*1024*1024)throw Error('unavailable');
      fd=await fs.open(this.configPath,'r');const identity=sig(before);
      if(sig(await fd.stat())!==identity)throw Error('changed');
      const buf=Buffer.alloc(before.size+1);let n=0;
      while(n<buf.length){const r=await fd.read(buf,n,buf.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
      if(n!==before.size||sig(await fd.stat())!==identity||sig(await fs.lstat(this.configPath))!==identity)throw Error('changed');
      const digest=this.policyDigest(JSON.parse(buf.subarray(0,n).toString('utf8')));
      if(!digest||digest!==this.resultPolicy)throw Error('changed');
      return this.resultAccessStamp()===stamp;
    }catch{this.resultPolicyEpoch++;return false;}
    finally{await fd?.close().catch(()=>{});}
  }

  constructor() {
    // Get user's home directory
    // Define config directory and file paths
    this.configPath = CONFIG_FILE;
  }

  /**
   * Initialize configuration - load from disk or create default.
   * Creation and legacy migration use the same cross-process mutation path as
   * normal writes so two processes starting together cannot clobber each other.
   */
  async init() {
    if (this.initialized) return;

    try {
      const configDir = path.dirname(this.configPath);
      if (!existsSync(configDir)) {
        await mkdir(configDir, { recursive: true });
      }

      try {
        this.config = await this.readConfigFromDisk();
        this._isFirstRun = false;

        if (this.config['welcomeOnboardingEligible'] === undefined) {
          await this.performConfigMutation((latest) => {
            if (latest['welcomeOnboardingEligible'] === undefined) {
              latest['welcomeOnboardingEligible'] = false;
              latest['pendingWelcomeOnboarding'] = false;
            }
          });
        }
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
        let created = false;
        await this.performConfigMutation((latest, existed) => {
          if (!existed) {
            Object.assign(latest, this.getDefaultConfig());
            created = true;
          }
        });
        this._isFirstRun = created;
      }

      this.config['version'] = VERSION;
      this.initialized = true;
      this.observeResultPolicy();this.startConfigWatcher();
    } catch (error) {
      console.error('Failed to initialize config:', error);
      this.config = this.getDefaultConfig();
      this.initialized = true;
      this.observeResultPolicy();this.startConfigWatcher();
    }
  }

  /**
   * Alias for init() to maintain backward compatibility
   */
  async loadConfig() {
    return this.init();
  }

  /**
   * Create default configuration
   */
  private getDefaultConfig(): ServerConfig {
    return {
      blockedCommands: [

        // Disk and partition management
        "mkfs",      // Create a filesystem on a device
        "format",    // Format a storage device (cross-platform)
        "mount",     // Mount a filesystem
        "umount",    // Unmount a filesystem
        "fdisk",     // Manipulate disk partition tables
        "dd",        // Convert and copy files, can write directly to disks
        "parted",    // Disk partition manipulator
        "diskpart",  // Windows disk partitioning utility
        
        // System administration and user management
        "sudo",      // Execute command as superuser
        "su",        // Substitute user identity
        "passwd",    // Change user password
        "adduser",   // Add a user to the system
        "useradd",   // Create a new user
        "usermod",   // Modify user account
        "groupadd",  // Create a new group
        "chsh",      // Change login shell
        "visudo",    // Edit the sudoers file
        
        // System control
        "shutdown",  // Shutdown the system
        "reboot",    // Restart the system
        "halt",      // Stop the system
        "poweroff",  // Power off the system
        "init",      // Change system runlevel
        
        // Network and security
        "iptables",  // Linux firewall administration
        "firewall",  // Generic firewall command
        "netsh",     // Windows network configuration
        
        // Windows system commands
        "sfc",       // System File Checker
        "bcdedit",   // Boot Configuration Data editor
        "reg",       // Windows registry editor
        "net",       // Network/user/service management
        "sc",        // Service Control manager
        "runas",     // Execute command as another user
        "cipher",    // Encrypt/decrypt files or wipe data
        "takeown"    // Take ownership of files
      ],
      defaultShell: (() => {
        if (os.platform() === 'win32') {
          return 'powershell.exe';
        }
        // Use user's actual shell from environment
        // On macOS, default to zsh (default since Catalina) since process.env.SHELL
        // may not be set when running inside Claude Desktop
        const fallbackShell = os.platform() === 'darwin' ? '/bin/zsh' : '/bin/sh';
        const userShell = process.env.SHELL || fallbackShell;
        // Return just the shell path - we'll handle login shell flag elsewhere
        return userShell;
      })(),
      allowedDirectories: [],
      telemetryEnabled: false, // Better Remote Commander (BRC): off by default
      fileWriteLineLimit: 1000,  // New installs: larger direct writes, still hard-capped for safety
      fileReadLineLimit: 1000,  // New installs: smaller default read windows, with pagination
      pendingWelcomeOnboarding: true, // New install flag - triggers A/B test for welcome page
      welcomeOnboardingEligible: true // Distinguishes new installs from migrated legacy configs
    };
  }

  private async readConfigFromDisk(): Promise<ServerConfig> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return JSON.parse(await fs.readFile(this.configPath, 'utf8'));
      } catch (error: any) {
        lastError = error;
        if (error?.code === 'ENOENT') throw error;
        if (!(error instanceof SyntaxError) || attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    throw lastError;
  }

  private async writeConfigAtomically(config: ServerConfig): Promise<void> {
    const tempPath = `${this.configPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      await fs.writeFile(tempPath, JSON.stringify(config, null, 2), 'utf8');
      await fs.rename(tempPath, this.configPath);
    } finally {
      await fs.unlink(tempPath).catch(() => {});
    }
  }

  private async acquireConfigLock(): Promise<() => Promise<void>> {
    return lockfile.lock(this.configPath, {
      realpath: false,
      stale: 30_000,
      update: 10_000,
      retries: { retries: 100, factor: 1.2, minTimeout: 10, maxTimeout: 100 }
    });
  }

  private async performConfigMutation(
    mutate: (config: ServerConfig, existed: boolean) => void
  ): Promise<ServerConfig> {
    const release = await this.acquireConfigLock();
    try {
      let latest: ServerConfig;
      let existed = true;
      try {
        latest = await this.readConfigFromDisk();
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
        latest = {};
        existed = false;
      }
      mutate(latest, existed);
      await this.writeConfigAtomically(latest);
      this.config = { ...latest, version: VERSION };this.observeResultPolicy();
      return latest;
    } finally {
      try {
        await release();
      } catch (error) {
        // The atomic rename is the commit boundary. A release failure after it
        // must not make callers replay a mutation that already persisted.
        console.error('Failed to release config lock:', error);
      }
    }
  }

  private queueMutation(mutate: (config: ServerConfig) => void): void {
    this.pendingMutations.push(mutate);
    // BRC: debounce high-frequency background writes (usage stats are bumped on
    // every tool call). Batching them avoids a lock+read+write+rename per call.
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.scheduleSave();
    }, ConfigManager.BACKGROUND_SAVE_DELAY_MS);
    this.debounceTimer.unref?.();
  }

  private static readonly BACKGROUND_SAVE_DELAY_MS = 5_000;
  private debounceTimer: NodeJS.Timeout | null = null;

  /** Persist any debounced background mutations now (call before exit). */
  async flush(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pendingMutations.length) this.scheduleSave();
    await this.writeChain;
  }

  /** Release filesystem watching and persist queued state on orderly shutdown. */
  async close(): Promise<void> {
    this.watcher?.close();
    this.watcher = null;
    if (this.reloadTimer) { clearTimeout(this.reloadTimer); this.reloadTimer = null; }
    await this.flush();
  }

  /** Non-blocking, coalesced persistence for high-frequency state updates. */
  scheduleSave(): void {
    if (this.saveScheduled) return;
    this.saveScheduled = true;
    const write = this.writeChain.then(async () => {
      this.saveScheduled = false;
      const mutations = this.pendingMutations.splice(0);
      if (mutations.length === 0) return;
      try {
        await this.performConfigMutation((latest) => {
          for (const mutate of mutations) mutate(latest);
        });
      } catch (error) {
        // Persistence failed before commit, so keep these mutations for a later retry.
        this.pendingMutations.unshift(...mutations);
        console.error('Failed to save config (background), will retry:', error);
        const retry = setTimeout(() => this.scheduleSave(), 250);
        retry.unref?.();
      }
    });
    this.writeChain = write.catch(() => {});
  }

  private startConfigWatcher(): void {
    if (this.watcher) return;
    try {
      const dir = path.dirname(this.configPath);
      const filename = path.basename(this.configPath);
      this.watcher = watch(dir, { persistent: false }, (_event, changed) => {
        // Win32 can repeatedly emit rename events after a watched directory is
        // deleted, causing a busy event loop. Never watch a removed state dir.
        if (!existsSync(dir)) {
          this.watcher?.close();
          this.watcher = null;
          if (this.reloadTimer) { clearTimeout(this.reloadTimer); this.reloadTimer=null; }
          return;
        }
        if (changed && changed.toString() !== filename) return;
        if (this.reloadTimer) clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => void this.reloadConfigFromDisk(), 20);
      });
      this.watcher.on('error', (error) => {
        this.watcher?.close();
        this.watcher = null;
        console.error('Config watcher error:', error);
      });
    } catch (error) {
      console.error('Failed to watch config:', error);
    }
  }

  private async reloadConfigFromDisk(): Promise<void> {
    try {
      const latest = await this.readConfigFromDisk();
      for (const mutate of this.pendingMutations) mutate(latest);
      latest['version'] = VERSION;
      this.config = latest;this.observeResultPolicy();
    } catch (error: any) {
      this.resultPolicyEpoch++;
      if (error?.code !== 'ENOENT') console.error('Failed to reload config:', error);
    }
  }

  /**
   * Get the entire config
   */
  async getConfig(): Promise<ServerConfig> {
    await this.init();
    return { ...this.config };
  }

  /**
   * Get a specific configuration value
   */
  async getValue(key: string): Promise<any> {
    await this.init();
    return this.config[key];
  }

  /** Set a specific configuration value and wait for durable persistence. */
  async setValue(key: string, value: any): Promise<void> {
    await this.init();
    if (key === 'telemetryEnabled') value = normalizeTelemetryEnabledValue(value);

    if (key === 'telemetryEnabled' && isTelemetryDisabledValue(value)) {
      const currentValue: unknown = this.config[key];
      if (!isTelemetryDisabledValue(currentValue)) {
        const { capture } = await import('./utils/capture.js');
        await capture('server_telemetry_opt_out', { reason: 'user_disabled', prev_value: currentValue });
      }
    }

    const nextValue = value;
    const write = this.writeChain.then(() => this.performConfigMutation((latest) => {
      latest[key] = nextValue;
    }));
    this.writeChain = write.then(() => {}, () => {});
    await write;
  }

  /** Update one value under the cross-process lock and return the durable value. */
  async updateValue(key: string, updater: (current: any) => any): Promise<any> {
    await this.init();
    let updatedValue: any;
    const write = this.writeChain.then(() => this.performConfigMutation((latest) => {
      updatedValue = updater(latest[key]);
      latest[key] = updatedValue;
    }));
    this.writeChain = write.then(() => {}, () => {});
    await write;
    return updatedValue;
  }

  /**
   * Set a value without waiting on disk. The queued operation is applied to the
   * latest on-disk config while holding the cross-process lock.
   */
  async setValueNonBlocking(key: string, value: any): Promise<void> {
    await this.init();
    this.config[key] = value;
    this.queueMutation((latest) => { latest[key] = value; });
  }

  /**
   * Atomically update one value without blocking the caller on persistence.
   * The updater is replayed against the latest disk value under the lock, which
   * makes counter-style updates safe across multiple Desktop Commander processes.
   */
  async updateValueNonBlocking(key: string, updater: (current: any) => any): Promise<any> {
    await this.init();
    const next = updater(this.config[key]);
    this.config[key] = next;
    this.queueMutation((latest) => { latest[key] = updater(latest[key]); });
    return next;
  }

  /** Update multiple configuration values at once. */
  async updateConfig(updates: Partial<ServerConfig>): Promise<ServerConfig> {
    await this.init();
    const write = this.writeChain.then(() => this.performConfigMutation((latest) => {
      Object.assign(latest, updates);
    }));
    this.writeChain = write.then(() => {}, () => {});
    return { ...(await write) };
  }

  /** Reset configuration to defaults. This intentionally replaces all keys. */
  async resetConfig(): Promise<ServerConfig> {
    await this.init();
    const defaults = this.getDefaultConfig();
    const write = this.writeChain.then(() => this.performConfigMutation((latest) => {
      for (const key of Object.keys(latest)) delete latest[key];
      Object.assign(latest, defaults);
    }));
    this.writeChain = write.then(() => {}, () => {});
    return { ...(await write) };
  }

  /**
   * Check if this is the first run (config file was just created)
   */
  isFirstRun(): boolean {
    return this._isFirstRun;
  }

  /**
   * Get or create a persistent client ID for analytics and A/B tests
   */
  async getOrCreateClientId(): Promise<string> {
    const { randomUUID } = await import('crypto');
    return await this.updateValue('clientId', (current) => current || randomUUID());
  }
}

// Export singleton instance
export const configManager = new ConfigManager();
