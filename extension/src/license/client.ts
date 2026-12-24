import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { LicenseRecord, LicenseStatus } from "../types";
import { evaluateLicenseStatus } from "./policy";

const SECRET_KEY = "patchtrail.licenseRecord.v1";

export class LicenseClient {
  private record: LicenseRecord | null = null;
  private offline = false;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly secrets: vscode.SecretStorage) {}

  // Recheck expiry and the 72h window even in a long-lived editor session.
  public get status(): LicenseStatus {
    return evaluateLicenseStatus(this.record, Date.now(), this.offline);
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  private getProxyBase(): string {
    const cfg = vscode.workspace.getConfiguration("patchtrail");
    return (cfg.get<string>("licenseProxyUrl") || "").trim().replace(/\/+$/, "");
  }

  public getCheckoutUrl(): string {
    const cfg = vscode.workspace.getConfiguration("patchtrail");
    return (cfg.get<string>("checkoutUrl") || "").trim();
  }

  public async readRecord(): Promise<LicenseRecord | null> {
    const raw = await this.secrets.get(SECRET_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as LicenseRecord;
    } catch {
      return null;
    }
  }

  private async saveRecord(rec: LicenseRecord | null): Promise<void> {
    if (rec) await this.secrets.store(SECRET_KEY, JSON.stringify(rec));
    else await this.secrets.delete(SECRET_KEY);
    this.record = rec;
    this.offline = false;
  }

  public async getStatus(revalidate = false): Promise<LicenseStatus> {
    const rec = await this.serialize(async () => {
      this.record = await this.readRecord();
      this.offline = false;
      return this.record;
    });
    if (!rec || !revalidate) return this.status;

    // A slow validation must never hold up a device change or undo it on arrival.
    const updated = await this.validate(rec);
    return this.serialize(async () => {
      if (this.record !== rec) return this.status;
      const latest = await this.readRecord();
      if (JSON.stringify(latest) !== JSON.stringify(rec)) {
        this.record = latest;
      } else if (updated) {
        await this.saveRecord(updated);
      } else {
        this.offline = true;
      }
      return this.status;
    });
  }

  private async validate(rec: LicenseRecord): Promise<LicenseRecord | null> {
    const proxy = this.getProxyBase();
    if (!proxy) return null;

    try {
      const resp = await fetch(`${proxy}/validate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: rec.key, instance_id: rec.instanceId }),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) {
        if (resp.status === 404 || resp.status === 410 || resp.status === 403) {
          return {
            ...rec,
            status: resp.status === 410 ? "expired" : "inactive",
            lastValidatedAt: Date.now(),
          };
        }
        return null;
      }
      const data = (await resp.json()) as Record<string, unknown>;
      if (typeof data.status !== "string" || !data.status.trim() || data.error) return null;
      const statusStr = data.status.toLowerCase();
      return {
        ...rec,
        status:
          statusStr === "active"
            ? "active"
            : statusStr === "expired"
              ? "expired"
              : "inactive",
        expiresAt: typeof data.expires_at === "string" ? data.expires_at : rec.expiresAt,
        lastValidatedAt: Date.now(),
      };
    } catch {
      return null;
    }
  }

  public activate(licenseKey: string): Promise<LicenseStatus> {
    return this.serialize(() => this.activateDevice(licenseKey));
  }

  private async activateDevice(licenseKey: string): Promise<LicenseStatus> {
    const key = licenseKey.trim();
    if (!key) throw new Error("License key cannot be empty.");

    const saved = await this.readRecord();
    if (saved?.key === key && saved.instanceId && saved.status === "active") {
      // Reuse the device slot. Keep any in-flight validation for the same record.
      if (JSON.stringify(saved) !== JSON.stringify(this.record)) {
        this.record = saved;
        this.offline = false;
      }
      if (this.status.isPro) return this.status;
      throw new Error("This key is already saved. Choose Revalidate License in License Status & Upgrade.");
    }

    const proxy = this.getProxyBase();
    if (!proxy) {
      throw new Error(
        "Configure patchtrail.licenseProxyUrl (your Cloudflare Worker URL) in Settings first."
      );
    }

    const instanceName = `${process.platform}-${randomUUID()}`;
    const resp = await fetch(`${proxy}/activate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, instance_name: instanceName }),
      signal: AbortSignal.timeout(10000),
    });

    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      const msg = String(data.error || data.message || `Activation failed (${resp.status})`);
      throw new Error(msg);
    }

    const instanceId = String(
      data.instance_id || (data.instance as Record<string, unknown> | undefined)?.id || ""
    );
    if (!instanceId) {
      throw new Error("Activation succeeded but no instance_id was returned.");
    }

    const record: LicenseRecord = {
      key,
      instanceId,
      status: "active",
      expiresAt: typeof data.expires_at === "string" ? data.expires_at : undefined,
      lastValidatedAt: Date.now(),
    };
    await this.saveRecord(record);
    return this.status;
  }

  public deactivate(): Promise<boolean> {
    return this.serialize(async () => {
      const rec = await this.readRecord();
      if (!rec) {
        this.record = null;
        return false;
      }
      const proxy = this.getProxyBase();
      if (!proxy) throw new Error("Configure patchtrail.licenseProxyUrl in Settings first.");

      const resp = await fetch(`${proxy}/deactivate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: rec.key, instance_id: rec.instanceId }),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`License service returned HTTP ${resp.status}.`);
      // The proxy reports the key's status, which can stay active after releasing one slot.
      const data = (await resp.json()) as Record<string, unknown>;
      if (typeof data.status !== "string" || !data.status.trim() || data.error) {
        throw new Error("The license service did not confirm device deactivation.");
      }
      const latest = await this.readRecord();
      if (latest?.key !== rec.key || latest.instanceId !== rec.instanceId) {
        this.record = latest;
        throw new Error("The saved device changed during deactivation. Check License Status.");
      }
      await this.saveRecord(null);
      return true;
    });
  }
}
