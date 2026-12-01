import { Fragment, useState } from "react";
import type { SSHHostKeyDetail, SSHTestResult } from "../api/types";
import { AuthCard } from "./AuthCard";
import { FoldCard } from "./controls";
import { ActionButton, ConfirmDialog } from "./primitives";
import { VerifyCode } from "./VerifyCode";

/** 主机密钥类失败：测连失败分类里属于 host_key_* 的三种。 */
export function isHostKeyFailure(result: SSHTestResult | undefined): result is SSHTestResult & { host_key: SSHHostKeyDetail } {
  return Boolean(result && !result.reachable && result.failure?.startsWith("host_key_") && result.host_key);
}

function serverKeyFile(keyType: string): string {
  if (keyType.startsWith("ssh-ed25519")) return "ed25519";
  if (keyType.startsWith("ssh-rsa")) return "rsa";
  if (keyType.startsWith("ecdsa-")) return "ecdsa";
  if (keyType.startsWith("ssh-dss")) return "dsa";
  return "ed25519";
}

const COPY: Record<string, { title: string; lead: string }> = {
  host_key_changed: {
    title: "主机密钥与 known_hosts 记录不一致",
    lead: "服务器重装或重新生成主机密钥后，指纹会变化。如果服务器没有被重装过，请不要信任，可能存在中间人。",
  },
  host_key_unknown: {
    title: "这台主机还没有记录在 known_hosts",
    lead: "首次连接需要先核对服务器指纹。指纹和服务器上查到的一致，再选择信任。",
  },
  host_key_revoked: {
    title: "这把主机密钥已被标记为 @revoked",
    lead: "known_hosts 里明确吊销了这把密钥，Berth 不会信任它。需要自行确认来源后，手动处理 known_hosts 中的 @revoked 行。",
  },
};

export function SSHHostKeyPanel({
  hostName,
  result,
  busy,
  onTrust,
}: {
  hostName: string;
  result: SSHTestResult & { host_key: SSHHostKeyDetail };
  busy: boolean;
  onTrust: () => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const kind = result.failure ?? "host_key_unknown";
  const copy = COPY[kind] ?? COPY.host_key_unknown;
  const hk = result.host_key;
  const recorded = hk.recorded ?? [];
  const canTrust = kind !== "host_key_revoked" && Boolean(hk.plan_id && hk.plan_digest);
  const verifyCmd = `ssh-keygen -lf /etc/ssh/ssh_host_${serverKeyFile(hk.key_type)}_key.pub`;

  return (
    <FoldCard
      defaultOpen
      alertTone={kind === "host_key_changed" || kind === "host_key_revoked" ? "warn" : "accent"}
      dotTone={kind === "host_key_unknown" ? "warn" : "danger"}
      title={copy.title}
      subtitle={`${hostName} · ${hk.address}`}
    >
      <AuthCard summary={copy.lead} state={kind === "host_key_revoked" ? "unavailable" : "idle"}>

        <div className="hostkey-compare">
          <div className="sunken-groove hostkey-col">
            <span className="host-form-label">已记录指纹</span>
            {recorded.length > 0 ? (
              recorded.map((r) => (
                <Fragment key={`${r.type}:${r.fingerprint}`}>
                  <span className="collection-note">{r.type}</span>
                  <VerifyCode value={r.fingerprint} label={`${r.type} 指纹`} />
                </Fragment>
              ))
            ) : (
              <span className="collection-note">known_hosts 里没有这台主机的记录</span>
            )}
          </div>
          <div className="sunken-groove hostkey-col">
            <span className="host-form-label">服务器当前指纹</span>
            <span className="collection-note">{hk.key_type}</span>
            <VerifyCode value={hk.fingerprint} label="服务器当前指纹" />
          </div>
        </div>

        <div className="sunken-groove hostkey-col">
          <span className="host-form-label">在服务器上核对</span>
          <span className="collection-note">登录服务器（用控制台或另一条可信通道），运行下面的命令，输出的指纹要和“当前指纹”完全一致。</span>
          <VerifyCode value={verifyCmd} label="核对命令" />
        </div>

        {kind === "host_key_revoked" ? null : (
          <>
            <div className="host-form-footer">
              <ActionButton
                size="sm"
                variant="primary"
                disabled={!canTrust || confirmOpen}
                title={canTrust ? undefined : "缺少信任凭证，请重新测连"}
                onClick={() => setConfirmOpen(true)}
              >
                核对后信任新指纹
              </ActionButton>
            </div>
            <ConfirmDialog
              open={confirmOpen}
              danger
              title="信任新的主机指纹"
              items={[`${hk.address} · ${hk.key_type}`, hk.fingerprint]}
              consequence="将备份 known_hosts，并把这台主机的记录替换为上面的指纹。只有和服务器上核对一致才继续。"
              confirmLabel="信任并写入 known_hosts"
              busy={busy}
              onCancel={() => setConfirmOpen(false)}
              onConfirm={() => {
                onTrust();
                setConfirmOpen(false);
              }}
            />
          </>
        )}
      </AuthCard>
    </FoldCard>
  );
}
