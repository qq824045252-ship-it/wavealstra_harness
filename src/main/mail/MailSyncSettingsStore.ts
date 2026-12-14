import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { normalizeMailSyncSettings, type MailSyncSettings } from "../../shared/mail-domain";

/**
 * 自动刷新设置：`<dir>/mail/sync-settings.json`，与邮箱账号库同一个目录。
 *
 * 调度器每轮 tick 都要同步读它，所以首次读盘用同步 IO 并缓存；文件很小、
 * 只在启动与写设置时碰盘，不构成启动负担。写盘失败不静默：抛回给 IPC，
 * 由界面显示「设置没存上」，而不是假装改好了。
 */
export class MailSyncSettingsStore {
  private cached: MailSyncSettings | null = null;
  private readonly file: string;

  constructor(dir: string) {
    this.file = join(dir, "mail", "sync-settings.json");
  }

  read(): MailSyncSettings {
    if (!this.cached) this.cached = this.load();
    return this.cached;
  }

  async save(patch: Partial<MailSyncSettings>): Promise<MailSyncSettings> {
    const next = normalizeMailSyncSettings({ ...this.read(), ...patch });
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    this.cached = next;
    return next;
  }

  private load(): MailSyncSettings {
    try {
      return normalizeMailSyncSettings(JSON.parse(readFileSync(this.file, "utf8")));
    } catch {
      // 没有文件 / 文件坏了：回到默认档，不阻塞启动。
      return normalizeMailSyncSettings(null);
    }
  }
}
