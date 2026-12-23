import * as os from "node:os";
import * as vscode from "vscode";
import { LicenseRecord, LicenseStatus } from "../types";
import { evaluateLicenseStatus } from "./policy";

const SECRET_KEY = "patchtrail.licenseRecord.v1";

export class LicenseClient {
  constructor(private readonly secrets: vscode.SecretStorage) {}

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
    if (!rec) {
      await this.secrets.delete(SECRET_KEY);
      return;
    }
    await this.secrets.store(SECRET_KEY, JSON.stringify(rec));
  }

  public async getStatus(revalidate = false): Promise<LicenseStatus> {
    const rec = await this.readRecord();
    if (!rec) return evaluateLicenseStatus(null);
    if (!revalidate) return evaluateLicenseStatus(rec, Date.now(), false);

    const proxy = this.getProxyBase();
    if (!proxy) return evaluateLicenseStatus(rec, Date.now(), true);

    try {
      const resp = await fetch(`${proxy}/validate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: rec.key, instance_id: rec.instanceId }),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) {
        if (resp.status === 404 || resp.status === 410 || resp.status === 403) {
          const updated: LicenseRecord = {
            ...rec,
            status: resp.status === 410 ? "expired" : "inactive",
            lastValidatedAt: Date.now(),
          };
          await this.saveRecord(updated);
          return evaluateLicenseStatus(updated, Date.now(), false);
        }
        return evaluateLicenseStatus(rec, Date.now(), true);
      }
      const data = (await resp.json()) as Record<string, unknown>;
      const statusStr = String(data.status || "active").toLowerCase();
      const updated: LicenseRecord = {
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
      await this.saveRecord(updated);
      return evaluateLicenseStatus(updated, Date.now(), false);
    } catch {
      return evaluateLicenseStatus(rec, Date.now(), true);
    }
  }

  public async activate(licenseKey: string): Promise<LicenseStatus> {
    const key = licenseKey.trim();
    if (!key) throw new Error("License key cannot be empty.");
    const proxy = this.getProxyBase();
    if (!proxy) {
      throw new Error(
        "Configure patchtrail.licenseProxyUrl (your Cloudflare Worker URL) in Settings first."
      );
    }

    const instanceName = `${os.platform()}-${os.hostname()}`.slice(0, 64);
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
    return evaluateLicenseStatus(record, Date.now(), false);
  }

  public async deactivate(): Promise<void> {
    const rec = await this.readRecord();
    if (!rec) return;
    const proxy = this.getProxyBase();
    if (proxy) {
      await fetch(`${proxy}/deactivate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: rec.key, instance_id: rec.instanceId }),
        signal: AbortSignal.timeout(8000),
      }).catch(() => undefined);
    }
    await this.saveRecord(null);
  }
}
