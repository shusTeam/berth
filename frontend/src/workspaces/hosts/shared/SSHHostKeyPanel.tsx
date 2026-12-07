import { Fragment, useState } from "react";
import type { SSHHostKeyDetail, SSHTestResult } from "../../../api/types";
import { InspectorSection } from "../../../ui/inspector";
import { ActionButton } from "../../../ui/buttons";
import { ConfirmDialog, AuthCard } from "../../../ui/overlays";
import { VerifyCode } from "../../../ui/form";
import { useI18n } from "../../../i18n";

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
  const { t } = useI18n();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const kind = result.failure ?? "host_key_unknown";
  const copy =
    kind === "host_key_changed"
      ? { title: t("common.hostKey.changed.title"), lead: t("common.hostKey.changed.lead") }
      : kind === "host_key_revoked"
        ? { title: t("common.hostKey.revoked.title"), lead: t("common.hostKey.revoked.lead") }
        : { title: t("common.hostKey.unknown.title"), lead: t("common.hostKey.unknown.lead") };
  const hk = result.host_key;
  const recorded = hk.recorded ?? [];
  const canTrust = kind !== "host_key_revoked" && Boolean(hk.plan_id && hk.plan_digest);
  const verifyCmd = `ssh-keygen -lf /etc/ssh/ssh_host_${serverKeyFile(hk.key_type)}_key.pub`;

  return (
    <InspectorSection title={copy.title} meta={`${hostName} · ${hk.address}`}>
      <AuthCard summary={copy.lead} state={kind === "host_key_revoked" ? "unavailable" : "idle"}>

        <div className="hostkey-compare">
          <div className="sunken-groove hostkey-col">
            <span className="hs-form-label">{t("common.hostKey.recordedHeading")}</span>
            {recorded.length > 0 ? (
              recorded.map((r) => (
                <Fragment key={`${r.type}:${r.fingerprint}`}>
                  <span className="collection-note">{r.type}</span>
                  <VerifyCode value={r.fingerprint} label={t("common.hostKey.fingerprintLabel", { type: r.type })} />
                </Fragment>
              ))
            ) : (
              <span className="collection-note">{t("common.hostKey.noRecorded")}</span>
            )}
          </div>
          <div className="sunken-groove hostkey-col">
            <span className="hs-form-label">{t("common.hostKey.currentHeading")}</span>
            <span className="collection-note">{hk.key_type}</span>
            <VerifyCode value={hk.fingerprint} label={t("common.hostKey.currentHeading")} />
          </div>
        </div>

        <div className="sunken-groove hostkey-col">
          <span className="hs-form-label">{t("common.hostKey.verifyHeading")}</span>
          <span className="collection-note">{t("common.hostKey.verifyInstruction")}</span>
          <VerifyCode value={verifyCmd} label={t("common.hostKey.verifyCommand")} />
        </div>

        {kind === "host_key_revoked" ? null : (
          <>
            <div className="hs-form-footer">
              <ActionButton
                size="sm"
                variant="primary"
                disabled={!canTrust || confirmOpen}
                title={canTrust ? undefined : t("common.hostKey.missingToken")}
                onClick={() => setConfirmOpen(true)}
              >
                {t("common.hostKey.trustTrigger")}
              </ActionButton>
            </div>
            <ConfirmDialog
              open={confirmOpen}
              danger
              title={t("common.hostKey.confirmTitle")}
              items={[`${hk.address} · ${hk.key_type}`, hk.fingerprint]}
              consequence={t("common.hostKey.confirmConsequence")}
              confirmLabel={t("common.hostKey.confirmAction")}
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
    </InspectorSection>
  );
}
