import { useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { FolderScanResult } from "../../../api/types";
import { useFeedback } from "../../../state/feedback";
import { useNav } from "../../../state/nav";
import { useProjects } from "../../../state/projects";
import { useSettingsStore } from "../../../state/settings";
import { ActionButton } from "../../../ui/buttons";
import { InspectorActions, InspectorBody, InspectorSection } from "../../../ui/inspector";
import { EmptyState, FeedbackBanner } from "../../../ui/overlays";
import { DirectoryPicker, SegmentedPicker, TextField } from "../../../ui/form";
import { PathChip, StatusBadge } from "../../../ui/readouts";
import { useI18n } from "../../../i18n";

export function ProjectImportPane({ extra }: { extra?: Record<string, string> }) {
  const navStore = useNav();
  const projectsStore = useProjects();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const { t } = useI18n();
  const [mode, setMode] = useState<"scan" | "clone" | "roots">("scan");
  const [scanDir, setScanDir] = useState("");
  const [scanResult, setScanResult] = useState<FolderScanResult | null>(null);
  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneRoot, setCloneRoot] = useState(() => settingsStore.sync?.github?.default_clone_root ?? "");
  const [newScanRoot, setNewScanRoot] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  useEffect(() => {
    if (extra?.mode === "clone" || extra?.cloneUrl) setMode("clone");
    if (extra?.cloneUrl) setCloneUrl(extra.cloneUrl);
  }, [extra?.mode, extra?.cloneUrl]);

  useEffect(() => {
    if (!cloneRoot && settingsStore.sync?.github?.default_clone_root) setCloneRoot(settingsStore.sync.github.default_clone_root);
  }, [cloneRoot, settingsStore.sync?.github?.default_clone_root]);

  const scanUnregisteredDirs = useMemo(
    () => (scanResult ? scanResult.candidates.filter((candidate) => !candidate.imported).map((candidate) => candidate.directory) : []),
    [scanResult],
  );
  const closePane = () => navStore.closeRightPane();

  return (
    <InspectorBody>
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <InspectorSection title={t("projects.import.modeAria")}>
        <SegmentedPicker
          size="sm"
          ariaLabel={t("projects.import.modeAria")}
          value={mode}
          onChange={setMode}
          options={[
            { value: "scan", label: t("projects.v2.importTabScan") },
            { value: "clone", label: t("projects.v2.importTabClone") },
            { value: "roots", label: t("projects.v2.importTabRoots", { count: projectsStore.fleet?.scan_roots.length ?? 0 }) },
          ]}
        />
      </InspectorSection>

      {mode === "scan" ? (
        <>
          <InspectorSection title={t("projects.import.modeScan")}>
            <DirectoryPicker value={scanDir} onChange={setScanDir} placeholder={t("projects.v2.scanDirPlaceholder")} title={t("projects.import.scanTitle")} />
          </InspectorSection>
          <InspectorActions>
            <ActionButton
              size="sm"
              variant={scanResult ? "secondary" : "primary"}
              busy={busyKey === "scanFolder"}
              disabled={!scanDir.trim()}
              disabledReason={!scanDir.trim() ? t("projects.import.scanEmptyReason") : undefined}
              onClick={() => {
                setBusyKey("scanFolder");
                setLocalError(null);
                void berthApi.scanProjectFolder(scanDir.trim())
                  .then(setScanResult)
                  .catch((error) => setLocalError(classifyError(error as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              {t("projects.import.scanBtn")}
            </ActionButton>
          </InspectorActions>
          <InspectorSection title={t("projects.v2.scanResultTitle")} meta={scanResult ? t("projects.v2.scanCandidateCount", { count: scanResult.candidates.length }) : undefined}>
            {!scanResult ? (
              <EmptyState summary={t("projects.import.scanEmptyState")} />
            ) : scanResult.candidates.length === 0 ? (
              <EmptyState summary={t("projects.v2.scanNoCandidates")} />
            ) : (
              <div className="pj-stack">
                {scanResult.candidates.slice(0, 30).map((candidate) => (
                  <div key={candidate.directory} className="pj-import-row">
                    <span className="pj-cell-main">
                      <strong>{candidate.name}</strong>
                      <PathChip path={candidate.directory} maxChars={42} />
                    </span>
                    <StatusBadge tone={candidate.imported ? "neutral" : "ok"} label={candidate.imported ? t("projects.import.badgeImported") : candidate.kind || t("projects.import.badgePending")} />
                  </div>
                ))}
              </div>
            )}
          </InspectorSection>
          {scanResult ? (
            <InspectorActions>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "importScan"}
                disabled={scanUnregisteredDirs.length === 0}
                disabledReason={scanUnregisteredDirs.length === 0 ? t("projects.import.allImportedReason") : undefined}
                onClick={() => {
                  if (scanUnregisteredDirs.length === 0) return;
                  const targetDirs = [...scanUnregisteredDirs];
                  setBusyKey("importScan");
                  setLocalError(null);
                  void berthApi.importProjectDirs({ dirs: targetDirs, add_scan_root: scanResult.root_dir })
                    .then(() => {
                      setScanResult(null);
                      feedbackStore.showToast(t("projects.import.toastImported", { count: targetDirs.length }));
                      return projectsStore.refreshFleet(true);
                    })
                    .then(closePane)
                    .catch((error) => setLocalError(classifyError(error as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {scanUnregisteredDirs.length === 0 ? t("projects.import.allImportedBtn") : t("projects.import.importUnregisteredBtn", { count: scanUnregisteredDirs.length })}
              </ActionButton>
            </InspectorActions>
          ) : null}
        </>
      ) : null}

      {mode === "clone" ? (
        <>
          <InspectorSection title={t("projects.import.modeClone")}>
            <span className="pj-field-label">{t("projects.import.repoUrlLabel")}</span>
            <TextField aria-label={t("projects.import.repoUrlLabel")} type="text" placeholder={t("projects.import.repoUrlPlaceholder")} value={cloneUrl} onChange={(event) => setCloneUrl(event.target.value)} />
            <span className="pj-field-label">{t("projects.import.cloneParentLabel")}</span>
            <DirectoryPicker value={cloneRoot} onChange={setCloneRoot} placeholder={t("projects.import.cloneParentPlaceholder")} title={t("projects.import.cloneParentTitle")} />
          </InspectorSection>
          <InspectorActions>
            <ActionButton
              size="sm"
              variant="primary"
              busy={busyKey === "cloneRepo"}
              disabled={!cloneUrl.trim() || !cloneRoot.trim()}
              disabledReason={!cloneUrl.trim() ? t("projects.import.cloneNoUrlReason") : !cloneRoot.trim() ? t("projects.import.cloneNoRootReason") : undefined}
              onClick={() => {
                setBusyKey("cloneRepo");
                setLocalError(null);
                void berthApi.cloneRepository(cloneUrl.trim(), cloneRoot.trim())
                  .then(() => {
                    setCloneUrl("");
                    feedbackStore.showToast(t("projects.import.toastCloned"));
                    return projectsStore.refreshFleet(true);
                  })
                  .then(closePane)
                  .catch((error) => setLocalError(classifyError(error as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              {t("projects.import.cloneBtn")}
            </ActionButton>
          </InspectorActions>
        </>
      ) : null}

      {mode === "roots" ? (
        <>
          <InspectorSection title={t("projects.v2.autoScanRootsTitle")}>
            {(projectsStore.fleet?.scan_roots ?? []).length === 0 ? (
              <EmptyState summary={t("projects.import.noRoots")} />
            ) : (
              <div className="pj-stack">
                {(projectsStore.fleet?.scan_roots ?? []).map((rootDir) => (
                  <div key={rootDir} className="pj-import-row">
                    <PathChip path={rootDir} maxChars={46} />
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      busy={busyKey === `rmroot:${rootDir}`}
                      onClick={() => {
                        setBusyKey(`rmroot:${rootDir}`);
                        void berthApi.manageScanRoot("remove", rootDir)
                          .then(() => projectsStore.refreshFleet(true))
                          .then(() => feedbackStore.showToast(t("projects.import.toastRootRemoved")))
                          .catch((error) => setLocalError(classifyError(error as Error)))
                          .finally(() => setBusyKey(null));
                      }}
                    >
                      {t("projects.common.remove")}
                    </ActionButton>
                  </div>
                ))}
              </div>
            )}
          </InspectorSection>
          <InspectorSection title={t("projects.v2.addScanRootTitle")}>
            <DirectoryPicker value={newScanRoot} onChange={setNewScanRoot} placeholder={t("projects.import.addRootPlaceholder")} title={t("projects.import.addRootTitle")} />
          </InspectorSection>
          <InspectorActions>
            <ActionButton
              size="sm"
              variant="primary"
              busy={busyKey === "addScanRoot"}
              disabled={!newScanRoot.trim()}
              disabledReason={!newScanRoot.trim() ? t("projects.import.addRootReason") : undefined}
              onClick={() => {
                const dir = newScanRoot.trim();
                setBusyKey("addScanRoot");
                void berthApi.manageScanRoot("add", dir)
                  .then(() => projectsStore.refreshFleet(true))
                  .then(() => { setNewScanRoot(""); feedbackStore.showToast(t("projects.import.toastRootAdded")); })
                  .catch((error) => setLocalError(classifyError(error as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              {t("projects.import.addRootBtn")}
            </ActionButton>
          </InspectorActions>
        </>
      ) : null}
    </InspectorBody>
  );
}
